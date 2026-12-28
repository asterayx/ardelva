// 用户的设备会话（保存在用户自己的 Durable Object 里）：每台登录的设备一条。
// 令牌 = <用户ID>~<会话ID>~<密钥>，这里只存密钥的 SHA-256。
// 设备还会在 WebSocket hello 里报告自己能执行的工具和时区。
import { addMissingColumns } from "./schema";
import { RETIRED_DEVICE_TOOLS, normalizeDeviceTool } from "./devicetools";
import type { ClientToolSpec, DeviceRef } from "./types";
import { randomToken, sha256 } from "./oidc";

export interface SessionInfo {
  id: string;
  platform: "web" | "ios" | "mac" | string;
  name: string;
  created: number;
  lastSeen: number;
  expires?: number;
  timeZone: string | null;
  tools: string[];
  capabilities?: string[];
}

export interface Profile { sub: string; email: string | null; name: string | null; emailVerified?: boolean }

type Row = { id: string; secret_hash: string; platform: string; name: string; created: number; last_seen: number; expires: number | null; tools: string | null; time_zone: string | null; capabilities: string | null };

export const isTestSession = (id: string) => id.startsWith("TEST-");
const TEST_HOURS = new Set([1, 24, 168, 720]);
const SEEN_WRITE_INTERVAL = 5 * 60_000;
const CODE_TTL = 5 * 60_000;
const HANDOFF_TTL = 60_000;

export class Sessions {
  private cache = new Map<string, { hash: string; lastSeen: number; expires: number | null }>();

  /// idleDays：会话多少天没用过就失效（重新登录）；0 表示不过期
  constructor(private sql: SqlStorage, private userId: () => string, private idleDays = 90) {}

  private get idleMs() { return this.idleDays > 0 ? this.idleDays * 86400_000 : Infinity; }

  init() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, platform TEXT NOT NULL, name TEXT NOT NULL,
        created INTEGER NOT NULL, last_seen INTEGER NOT NULL, tools TEXT, time_zone TEXT, parent TEXT, expires INTEGER, capabilities TEXT
      );
      CREATE TABLE IF NOT EXISTS auth_codes (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, challenge TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL, platform TEXT NOT NULL DEFAULT 'ios'
      );
      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, parent TEXT NOT NULL, path TEXT NOT NULL, expires INTEGER NOT NULL
      );
    `);
    // 从 App 跳过来的网页会话记下 App 的会话：App 退出登录时一起退出
    addMissingColumns(this.sql, "sessions", ["parent TEXT", "expires INTEGER", "capabilities TEXT"]);
    addMissingColumns(this.sql, "auth_codes", ["platform TEXT NOT NULL DEFAULT 'ios'"]);
  }

  async create(platform: string, name: string, parent: string | null = null) {
    const secret = randomToken(32);
    const digest = await sha256(secret);
    return this.insert(platform,name,parent,secret,digest,null);
  }

  // Test credentials are ordinary sessions with a fixed lifetime, never a new identity.
  async createTest(name: string, hours: number) {
    if (!name.trim() || name.length > 40 || !TEST_HOURS.has(hours))
      return {error:"请检查令牌名称和有效期",status:400} as const;
    const secret = randomToken(32);
    const digest = await sha256(secret);
    const now = Date.now();
    if (this.sql.exec<{n:number}>("SELECT count(*) AS n FROM sessions WHERE expires>?",now).one().n >= 5)
      return {error:"最多保留 5 个有效令牌，请先撤销旧令牌",status:409} as const;
    return this.insert("test",name.trim(),null,secret,digest,now + hours * 3600_000);
  }

  private insert(platform:string, name:string, parent:string|null, secret:string, digest:string, expires:number|null) {
    const id = (expires == null ? "" : "TEST-") + crypto.randomUUID().toUpperCase();
    const now = Date.now();
    this.sql.exec("INSERT INTO sessions (id,secret_hash,platform,name,created,last_seen,parent,expires) VALUES (?,?,?,?,?,?,?,?)",
      id,digest,platform,name.slice(0,80) || platform,now,now,parent,expires);
    return {token:`${this.userId()}~${id}~${secret}`,session:this.get(id)!};
  }

  nextExpiry(): number | null {
    return this.sql.exec<{at:number|null}>("SELECT min(expires) AS at FROM sessions").one().at;
  }

  /** P1-06：返回固定有效期与空闲超时两者中最早的会话到期时间，供 UserAgent 调度 alarm 主动清理僵尸会话与 RTC/WS */
  nextAnyExpiry(): number | null {
    const fixed = this.nextExpiry();
    if (!Number.isFinite(this.idleMs)) return fixed;
    const minLastSeen = this.sql.exec<{ at: number | null }>(
      "SELECT min(last_seen) AS at FROM sessions WHERE expires IS NULL",
    ).one().at;
    const idleAt = minLastSeen != null ? minLastSeen + this.idleMs : null;
    if (fixed == null) return idleAt;
    if (idleAt == null) return fixed;
    return Math.min(fixed, idleAt);
  }

  /** 固定有效期的已过期会话（如 Demo TEST 令牌） */
  expired(): string[] {
    return this.sql.exec<{ id: string }>(
      "SELECT id FROM sessions WHERE expires IS NOT NULL AND expires <= ?",
      Date.now(),
    ).toArray().map(row => row.id);
  }

  /** 空闲超时的普通会话（由 UserAgent 统一经 revokeSession 清理父子会话、设备、WS 4001 与 Hub/RTC） */
  idleExpired(): string[] {
    if (!Number.isFinite(this.idleMs)) return [];
    return this.sql.exec<{ id: string }>(
      "SELECT id FROM sessions WHERE expires IS NULL AND last_seen < ?",
      Date.now() - this.idleMs,
    ).toArray().map(row => row.id);
  }

  /** 检查指定会话记录是否存在且已达固定期限或空闲期限（供 UserAgent 在 verify 失败后触发完整撤权） */
  isExpired(id: string): boolean {
    if (!id) return false;
    const r = this.sql.exec<{ last_seen: number; expires: number | null }>(
      "SELECT last_seen, expires FROM sessions WHERE id = ?",
      id,
    ).toArray()[0];
    if (!r) return false;
    const now = Date.now();
    if (r.expires != null && now >= r.expires) return true;
    if (r.expires == null && Number.isFinite(this.idleMs) && now - r.last_seen > this.idleMs) return true;
    return false;
  }

  /// 校验会话；有效时顺便更新最后活跃时间（最多 5 分钟写一次）；过期时不直接绕过 UserAgent 删行
  async verify(id: string, secret: string): Promise<boolean> {
    if (!id || !secret) return false;
    const h = await sha256(secret);
    let c = this.cache.get(id);
    const first = !c;
    if (!c) {
      const r = this.sql.exec<{ secret_hash: string; last_seen: number; expires: number|null }>("SELECT secret_hash, last_seen, expires FROM sessions WHERE id = ?", id).toArray()[0];
      if (!r) return false;
      c = { hash: r.secret_hash, lastSeen: r.last_seen, expires: r.expires };
      this.cache.set(id, c);
    }
    // 两个都是定长的 base64url 哈希，逐字节比较
    let d = h.length ^ c.hash.length;
    for (let i = 0; i < Math.min(h.length, c.hash.length); i++) d |= h.charCodeAt(i) ^ c.hash.charCodeAt(i);
    if (d !== 0) return false;
    const now = Date.now();
    if (c.expires != null && now >= c.expires) {
      this.cache.delete(id);
      return false;
    }
    if (c.expires == null && Number.isFinite(this.idleMs) && now - c.lastSeen > this.idleMs) {
      this.cache.delete(id);
      return false;
    }
    if (now - c.lastSeen > SEEN_WRITE_INTERVAL || (c.expires != null && first)) {
      c.lastSeen = now;
      this.sql.exec("UPDATE sessions SET last_seen = ? WHERE id = ?", now, id);
    }
    return true;
  }

  get(id: string): SessionInfo | null {
    const r = this.sql.exec<Row>("SELECT * FROM sessions WHERE id = ?", id).toArray()[0];
    return r ? toInfo(r) : null;
  }

  /** P0-06 / R3-P0-04：基于服务端持久化的会话（及父级 App 会话）平台返回可信设备类别，移动端与未知平台会话永不可伪造为桌面端 */
  effectiveClientPlatform(id: string): "mobile" | "desktop" | "web" {
    if (!id) return "mobile";
    const row = this.sql.exec<{ platform: string; parent: string | null }>(
      "SELECT platform, parent FROM sessions WHERE id = ?",
      id,
    ).toArray()[0];
    if (!row) return "mobile";
    const p = row.platform.toLowerCase();
    if (p === "ios" || p === "android" || p === "web_mobile") return "mobile";
    if (p === "mac" || p === "windows") return "desktop";
    if (p === "web") {
      if (row.parent) {
        const parentRow = this.sql.exec<{ platform: string }>(
          "SELECT platform FROM sessions WHERE id = ?",
          row.parent,
        ).toArray()[0];
        const pp = parentRow?.platform?.toLowerCase() ?? "";
        if (pp === "ios" || pp === "android" || pp === "web_mobile") return "mobile";
        if (pp === "mac" || pp === "windows") return "desktop";
        return "mobile";
      }
      return "web";
    }
    // 未知/测试平台默认受限（fail-closed）
    return "mobile";
  }

  /** NEW-P0-02：同一设备原生 App 会话与其派生的 WebView 会话共享同一个 sessionFamilyId，供原生来电一次性接听票据绑定校验 */
  sessionFamilyId(id: string): string {
    if (!id) return "";
    const row = this.sql.exec<{ parent: string | null }>(
      "SELECT parent FROM sessions WHERE id = ?",
      id,
    ).toArray()[0];
    return row?.parent || id;
  }

  list(): SessionInfo[] {
    const now = Date.now();
    if (Number.isFinite(this.idleMs)) {
      return this.sql.exec<Row>(
        "SELECT * FROM sessions WHERE (expires IS NULL AND last_seen >= ?) OR (expires IS NOT NULL AND expires > ?) ORDER BY last_seen DESC",
        now - this.idleMs,
        now,
      ).toArray().map(toInfo);
    }
    return this.sql.exec<Row>("SELECT * FROM sessions WHERE expires IS NULL OR expires>? ORDER BY last_seen DESC", now).toArray().map(toInfo);
  }

  revoke(id: string): boolean {
    this.cache.delete(id);
    const n = this.sql.exec("DELETE FROM sessions WHERE id = ?", id).rowsWritten;
    try { this.sql.exec("DELETE FROM devices WHERE session_id = ?", id); } catch {}
    return n > 0;
  }

  /// 从这个会话（App）跳到网页时建的网页会话
  children(id: string): string[] {
    return this.sql.exec<{ id: string }>("SELECT id FROM sessions WHERE parent = ?", id).toArray().map((r) => r.id);
  }

  /// hello 里设备报告的工具、时区和扩展能力
  setDevice(id: string, tools: ClientToolSpec[] | null, timeZone: string | null, capabilities?: string[] | null) {
    this.sql.exec("UPDATE sessions SET tools = ?, time_zone = ?, capabilities = ?, last_seen = ? WHERE id = ?",
      tools ? JSON.stringify(tools) : null,
      timeZone,
      capabilities?.length ? JSON.stringify(capabilities) : null,
      Date.now(),
      id);
  }

  /// 所有设备能执行的工具，每个工具带上能执行它的设备（最近活跃的在前）。
  /// 标准设备工具用 devicetools.ts 里的统一定义；其他同名工具取最近活跃那台的定义。90 天没出现的设备不算
  deviceTools(): ClientToolSpec[] {
    const cutoff = Date.now() - 90 * 86400_000;
    const rows = this.sql.exec<{ id: string; name: string; platform: string; tools: string }>(
      "SELECT id, name, platform, tools FROM sessions WHERE tools IS NOT NULL AND last_seen > ? AND (expires IS NULL OR expires>?) ORDER BY last_seen DESC", cutoff, Date.now()).toArray();
    const out = new Map<string, ClientToolSpec>();
    for (const r of rows) {
      let tools: ClientToolSpec[];
      try { tools = JSON.parse(r.tools) as ClientToolSpec[]; } catch { continue; } // 坏数据
      const device: DeviceRef = { id: r.id, name: r.name, platform: r.platform };
      for (const t of tools) {
        if (!t?.name || RETIRED_DEVICE_TOOLS.has(t.name)) continue;
        const cur = out.get(t.name) ?? { ...normalizeDeviceTool(t), devices: [] };
        if (!cur.devices!.some((d) => d.id === device.id)) cur.devices!.push(device);
        out.set(t.name, cur);
      }
    }
    return [...out.values()];
  }

  /// 某个会话声明过的工具名
  toolsOf(id: string): Set<string> {
    return new Set(this.get(id)?.tools ?? []);
  }

  // MARK: 从 App 跳到网页（设置等）不用再登录：一次性跳转码

  /// App 已登录的会话要一个跳转码，放进 /auth/handoff?code=… 在浏览器里打开。一分钟内有效、只能用一次
  async createHandoff(parent: string, path: string): Promise<string> {
    this.sql.exec("DELETE FROM handoffs WHERE expires < ?", Date.now());
    const id = crypto.randomUUID().toUpperCase();
    const secret = randomToken(32);
    this.sql.exec("INSERT INTO handoffs (id, secret_hash, parent, path, expires) VALUES (?, ?, ?, ?, ?)",
      id, await sha256(secret), parent, path, Date.now() + HANDOFF_TTL);
    return `${this.userId()}~${id}~${secret}`;
  }

  /// 跳转码是否有效（不消耗），确认页用
  async peekHandoff(id: string, secret: string): Promise<boolean> {
    const r = this.sql.exec<{ secret_hash: string; expires: number }>("SELECT secret_hash, expires FROM handoffs WHERE id = ?", id).toArray()[0];
    return !!r && r.expires >= Date.now() && r.secret_hash === await sha256(secret);
  }

  /// 兑换跳转码。浏览器里已有这个账号的有效会话（current）就沿用，不再新建；
  /// 否则建一个网页会话，挂在 App 的会话下（App 退出时一起退出）
  async redeemHandoff(id: string, secret: string, current: { sessionId: string; secret: string } | null, browser: string):
    Promise<{ path: string; token?: string } | { error: string }> {
    const r = this.sql.exec<{ secret_hash: string; parent: string; path: string; expires: number }>(
      "SELECT secret_hash, parent, path, expires FROM handoffs WHERE id = ?", id).toArray()[0];
    this.sql.exec("DELETE FROM handoffs WHERE id = ?", id);
    if (!r || r.expires < Date.now()) return { error: "链接已失效，请回到 App 重新打开" };
    if (r.secret_hash !== await sha256(secret)) return { error: "链接无效" };
    const parent = r.parent === "legacy" ? null : this.get(r.parent);
    if (r.parent !== "legacy" && (!parent || parent.expires != null)) return { error: "App 已经退出登录" };
    if (current && await this.verify(current.sessionId, current.secret)) return { path: r.path };
    const { token } = await this.create("web", parent ? `${browser}（${parent.name}）` : browser, parent?.id ?? null);
    return { path: r.path, token };
  }

  // MARK: App（iOS、Mac 录音助手、Windows、Android）一次性兑换码（PKCE）

  async createCode(challenge: string, name: string, platform: string = "ios"): Promise<string> {
    this.sql.exec("DELETE FROM auth_codes WHERE expires < ?", Date.now());
    const id = crypto.randomUUID().toUpperCase();
    const secret = randomToken(32);
    const boundPlatform = ["ios", "mac", "windows", "android"].includes(platform) ? platform : "ios";
    this.sql.exec("INSERT INTO auth_codes (id, secret_hash, challenge, name, expires, platform) VALUES (?, ?, ?, ?, ?, ?)",
      id, await sha256(secret), challenge, name, Date.now() + CODE_TTL, boundPlatform);
    return `${this.userId()}~${id}~${secret}`;
  }

  /// 兑换：码只能用一次，过期、verifier 不对或平台声明与登录授权不一致均失败（R3-P0-04）
  async redeem(id: string, secret: string, challenge: string, name?: string, platform?: string): Promise<{ token: string } | { error: string }> {
    const r = this.sql.exec<{ secret_hash: string; challenge: string; name: string; expires: number; platform?: string }>(
      "SELECT secret_hash, challenge, name, expires, platform FROM auth_codes WHERE id = ?", id).toArray()[0];
    this.sql.exec("DELETE FROM auth_codes WHERE id = ?", id);
    if (!r || r.expires < Date.now()) return { error: "兑换码已失效，请重新登录" };
    if (r.secret_hash !== await sha256(secret) || r.challenge !== challenge) return { error: "兑换码校验失败" };
    const boundPlatform = ["ios", "mac", "windows", "android"].includes(r.platform ?? "") ? r.platform! : "ios";
    if (platform && platform !== boundPlatform) {
      return { error: "设备平台与登录请求不一致" };
    }
    const { token } = await this.create(boundPlatform, name || r.name);
    return { token };
  }
}

function toInfo(r: Row): SessionInfo {
  let tools: string[] = [];
  try { tools = r.tools ? (JSON.parse(r.tools) as ClientToolSpec[]).map((t) => t.name) : []; } catch { /* 坏数据 */ }
  let capabilities: string[] | undefined;
  try {
    const parsed = r.capabilities ? JSON.parse(r.capabilities) : null;
    if (Array.isArray(parsed)) {
      const list = parsed.filter((c): c is string => typeof c === "string" && c.length > 0);
      if (list.length) capabilities = list;
    }
  } catch { /* 坏数据 */ }
  return {
    id: r.id, platform: r.platform, name: r.name, created: r.created,
    ...(r.expires == null ? {} : { expires: r.expires }),
    lastSeen: r.last_seen, timeZone: r.time_zone, tools,
    ...(capabilities ? { capabilities } : {}),
  };
}
