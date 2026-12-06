// 用户的设备会话（保存在用户自己的 Durable Object 里）：每台登录的设备一条。
// 令牌 = <用户ID>~<会话ID>~<密钥>，这里只存密钥的 SHA-256。
// 设备还会在 WebSocket hello 里报告自己能执行的工具和时区。
import { normalizeDeviceTool } from "./devicetools";
import type { ClientToolSpec, DeviceRef } from "./types";
import { randomToken, sha256 } from "./oidc";

export interface SessionInfo {
  id: string;
  platform: "web" | "ios" | "mac" | string;
  name: string;
  created: number;
  lastSeen: number;
  timeZone: string | null;
  tools: string[];
}

export interface Profile { sub: string; email: string | null; name: string | null }

type Row = { id: string; secret_hash: string; platform: string; name: string; created: number; last_seen: number; tools: string | null; time_zone: string | null };

const SEEN_WRITE_INTERVAL = 5 * 60_000;
const CODE_TTL = 5 * 60_000;

export class Sessions {
  private cache = new Map<string, { hash: string; lastSeen: number }>();

  constructor(private sql: SqlStorage, private userId: () => string) {}

  init() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, platform TEXT NOT NULL, name TEXT NOT NULL,
        created INTEGER NOT NULL, last_seen INTEGER NOT NULL, tools TEXT, time_zone TEXT
      );
      CREATE TABLE IF NOT EXISTS auth_codes (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, challenge TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL
      );
    `);
  }

  async create(platform: string, name: string): Promise<{ token: string; session: SessionInfo }> {
    const id = crypto.randomUUID().toUpperCase();
    const secret = randomToken(32);
    const now = Date.now();
    this.sql.exec("INSERT INTO sessions (id, secret_hash, platform, name, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)",
      id, await sha256(secret), platform, name.slice(0, 80) || platform, now, now);
    return { token: `${this.userId()}~${id}~${secret}`, session: this.get(id)! };
  }

  /// 校验会话；有效时顺便更新最后活跃时间（最多 5 分钟写一次）
  async verify(id: string, secret: string): Promise<boolean> {
    if (!id || !secret) return false;
    let c = this.cache.get(id);
    if (!c) {
      const r = this.sql.exec<{ secret_hash: string; last_seen: number }>("SELECT secret_hash, last_seen FROM sessions WHERE id = ?", id).toArray()[0];
      if (!r) return false;
      c = { hash: r.secret_hash, lastSeen: r.last_seen };
      this.cache.set(id, c);
    }
    const h = await sha256(secret);
    // 两个都是定长的 base64url 哈希，逐字节比较
    let d = h.length ^ c.hash.length;
    for (let i = 0; i < Math.min(h.length, c.hash.length); i++) d |= h.charCodeAt(i) ^ c.hash.charCodeAt(i);
    if (d !== 0) return false;
    const now = Date.now();
    if (now - c.lastSeen > SEEN_WRITE_INTERVAL) {
      c.lastSeen = now;
      this.sql.exec("UPDATE sessions SET last_seen = ? WHERE id = ?", now, id);
    }
    return true;
  }

  get(id: string): SessionInfo | null {
    const r = this.sql.exec<Row>("SELECT * FROM sessions WHERE id = ?", id).toArray()[0];
    return r ? toInfo(r) : null;
  }

  list(): SessionInfo[] {
    return this.sql.exec<Row>("SELECT * FROM sessions ORDER BY last_seen DESC").toArray().map(toInfo);
  }

  revoke(id: string): boolean {
    this.cache.delete(id);
    const n = this.sql.exec("DELETE FROM sessions WHERE id = ?", id).rowsWritten;
    return n > 0;
  }

  /// hello 里设备报告的工具和时区
  setDevice(id: string, tools: ClientToolSpec[] | null, timeZone: string | null) {
    this.sql.exec("UPDATE sessions SET tools = ?, time_zone = ?, last_seen = ? WHERE id = ?",
      tools ? JSON.stringify(tools) : null, timeZone, Date.now(), id);
  }

  /// 所有设备能执行的工具，每个工具带上能执行它的设备（最近活跃的在前）。
  /// 标准设备工具用 devicetools.ts 里的统一定义；其他同名工具取最近活跃那台的定义。90 天没出现的设备不算
  deviceTools(): ClientToolSpec[] {
    const cutoff = Date.now() - 90 * 86400_000;
    const rows = this.sql.exec<{ id: string; name: string; platform: string; tools: string }>(
      "SELECT id, name, platform, tools FROM sessions WHERE tools IS NOT NULL AND last_seen > ? ORDER BY last_seen DESC", cutoff).toArray();
    const out = new Map<string, ClientToolSpec>();
    for (const r of rows) {
      let tools: ClientToolSpec[];
      try { tools = JSON.parse(r.tools) as ClientToolSpec[]; } catch { continue; } // 坏数据
      const device: DeviceRef = { id: r.id, name: r.name, platform: r.platform };
      for (const t of tools) {
        if (!t?.name) continue;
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

  // MARK: App（iOS、Mac 录音助手）一次性兑换码（PKCE）

  async createCode(challenge: string, name: string): Promise<string> {
    this.sql.exec("DELETE FROM auth_codes WHERE expires < ?", Date.now());
    const id = crypto.randomUUID().toUpperCase();
    const secret = randomToken(32);
    this.sql.exec("INSERT INTO auth_codes (id, secret_hash, challenge, name, expires) VALUES (?, ?, ?, ?, ?)",
      id, await sha256(secret), challenge, name, Date.now() + CODE_TTL);
    return `${this.userId()}~${id}~${secret}`;
  }

  /// 兑换：码只能用一次，过期或 verifier 不对都失败
  async redeem(id: string, secret: string, challenge: string, name?: string, platform: "ios" | "mac" = "ios"): Promise<{ token: string } | { error: string }> {
    const r = this.sql.exec<{ secret_hash: string; challenge: string; name: string; expires: number }>(
      "SELECT secret_hash, challenge, name, expires FROM auth_codes WHERE id = ?", id).toArray()[0];
    this.sql.exec("DELETE FROM auth_codes WHERE id = ?", id);
    if (!r || r.expires < Date.now()) return { error: "兑换码已失效，请重新登录" };
    if (r.secret_hash !== await sha256(secret) || r.challenge !== challenge) return { error: "兑换码校验失败" };
    const { token } = await this.create(platform, name || r.name);
    return { token };
  }
}

function toInfo(r: Row): SessionInfo {
  let tools: string[] = [];
  try { tools = r.tools ? (JSON.parse(r.tools) as ClientToolSpec[]).map((t) => t.name) : []; } catch { /* 坏数据 */ }
  return { id: r.id, platform: r.platform, name: r.name, created: r.created, lastSeen: r.last_seen, timeZone: r.time_zone, tools };
}
