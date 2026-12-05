// 邮件待办：定时检查 Gmail / QQ / 163 / 企业邮箱等（IMAP，只读），把需要跟踪的邮件变成笔记里的待办，
// 每条待办链到一篇详情笔记（摘要、建议回复、原邮件链接和原文）。
// 新邮件先经规则筛掉明显的群发，再交给用户配置的模型判断；同一会话的后续邮件补进原来的详情笔记。

import type { NotesService } from "../notes/index";
import { localParts } from "../tasks";
import { ImapClient, ImapError, imapDate, type Connector, type FetchedMessage } from "./imap";
import { parseMail, type ParsedMail } from "./mime";
import { GMAIL_SKIP_LABELS, GmailClient, gmailFetched } from "./gmail";
import { GoogleError, type Fetcher, type GoogleAuth } from "../google/auth";
import {
  TODO_HEADER, defaultDue, detailNote, gmailThreadURL, mailSection, parseVerdicts, prefilter, taskLine,
  triagePrompt, triageUser, type MailNoteInput, type TriageInput, type Verdict,
} from "./triage";
import { safeFileName } from "../notes/paths";

export interface MailDeps {
  sql: SqlStorage;
  notes: NotesService;
  connect: Connector;
  timeZone(): string;
  secret(key: string): Promise<string>;
  setSecret(key: string, value: string | null): Promise<void>;
  /// 让模型判断（system + user → 文字）
  complete(system: string, user: string, signal: AbortSignal): Promise<string>;
  changed(): void;
  /// Google 账号授权（和日历共用）；Gmail 可以用它代替应用专用密码
  google: GoogleAuth;
  fetcher?: Fetcher;
  now?(): number;
}

export const MAIL_PRESETS: Record<string, { name: string; host: string; port: number }> = {
  gmail: { name: "Gmail", host: "imap.gmail.com", port: 993 },
  qq: { name: "QQ 邮箱", host: "imap.qq.com", port: 993 },
  "163": { name: "163 邮箱", host: "imap.163.com", port: 993 },
  "126": { name: "126 邮箱", host: "imap.126.com", port: 993 },
  exmail: { name: "腾讯企业邮", host: "imap.exmail.qq.com", port: 993 },
  aliyun: { name: "阿里企业邮", host: "imap.qiye.aliyun.com", port: 993 },
  feishu: { name: "飞书邮箱", host: "imap.feishu.cn", port: 993 },
};

/// 设置页按这个顺序列出（对象里数字键会被排到最前面）
const PRESET_ORDER = ["gmail", "qq", "163", "126", "exmail", "aliyun", "feishu"];

export interface MailAccount {
  id: string;
  preset: string;
  name: string;
  host: string;
  port: number;
  username: string;
  email: string;
  gmail: boolean;
  /// password：IMAP + 密码 / 授权码；google：Google 账号授权，走 Gmail API
  auth: "password" | "google";
  error: string | null;
  checkedAt: number | null;
}

export interface MailPrefs {
  enabled: boolean;
  /// 补充说明（我是做什么的、哪些不用管）
  instructions: string;
  /// 每天最多交给模型几封
  dailyLimit: number;
  /// 待办和详情笔记放在哪个文件夹
  folder: string;
}

export interface MailLogItem {
  id: string;
  account: string;
  at: number;
  from: string;
  subject: string;
  /// todo 生成了待办 / followup 补进了原来的详情 / ignored 模型认为不用跟踪 / skipped 规则筛掉 / limit 超过每日上限 / failed 判断失败
  verdict: string;
  category: string | null;
  reason: string | null;
  notePath: string | null;
}

const DEFAULT_PREFS: MailPrefs = { enabled: true, instructions: "", dailyLimit: 200, folder: "邮件" };
const CHECK_INTERVAL = 10 * 60_000;
/// 第一次连接看最近几天
const FIRST_DAYS = 3;
/// 每次最多处理几封（多的留到下次）
const PER_CHECK = 40;
const BATCH = 6;
const DAY = 86400_000;
const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

export class MailError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

type AccountRow = {
  id: string; preset: string; name: string; host: string; port: number; tls: number; username: string; email: string;
  gmail: number; error: string | null; checked_at: number | null; uidvalidity: number | null; last_uid: number | null; created: number;
  auth: string | null; cursor: number | null;
};

/// Gmail API 账户的 host（显示用）
const GMAIL_API_HOST = "gmail.googleapis.com";

export class MailService {
  private checking: Promise<{ todos: number; processed: number }> | null = null;
  constructor(private d: MailDeps) {}

  private now() { return this.d.now?.() ?? Date.now(); }
  private get sql() { return this.d.sql; }
  private rows<T>(q: string, ...a: unknown[]): T[] { return this.sql.exec(q, ...a).toArray() as T[]; }

  init() {
    for (const q of [
      `CREATE TABLE IF NOT EXISTS mail_accounts (
        id TEXT PRIMARY KEY, preset TEXT NOT NULL, name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, tls INTEGER NOT NULL,
        username TEXT NOT NULL, email TEXT NOT NULL, gmail INTEGER NOT NULL DEFAULT 0, error TEXT, checked_at INTEGER,
        uidvalidity INTEGER, last_uid INTEGER, created INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS mail_items (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, uid INTEGER NOT NULL, message_id TEXT, thread_key TEXT,
        from_addr TEXT NOT NULL, subject TEXT NOT NULL, date INTEGER, verdict TEXT NOT NULL, category TEXT, reason TEXT,
        note_path TEXT, at INTEGER NOT NULL, analyzed INTEGER NOT NULL DEFAULT 0
      )`,
      "CREATE INDEX IF NOT EXISTS mail_items_msg ON mail_items (message_id)",
      "CREATE INDEX IF NOT EXISTS mail_items_at ON mail_items (at)",
      `CREATE TABLE IF NOT EXISTS mail_threads (thread_key TEXT PRIMARY KEY, note_id TEXT NOT NULL, updated INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS mail_prefs (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
    ]) this.sql.exec(q);
    for (const col of ["auth TEXT NOT NULL DEFAULT 'password'", "cursor INTEGER"]) {
      try { this.sql.exec(`ALTER TABLE mail_accounts ADD COLUMN ${col}`); } catch { /* 已经有了 */ }
    }
  }

  // MARK: 账户和设置

  accounts(): MailAccount[] {
    return this.rows<AccountRow>("SELECT * FROM mail_accounts ORDER BY created").map((r) => ({
      id: r.id, preset: r.preset, name: r.name, host: r.host, port: r.port, username: r.username, email: r.email,
      gmail: !!r.gmail, auth: r.auth === "google" ? "google" : "password", error: r.error, checkedAt: r.checked_at,
    }));
  }

  private account(id: string): AccountRow | null {
    return this.rows<AccountRow>("SELECT * FROM mail_accounts WHERE id = ?", id)[0] ?? null;
  }

  prefs(): MailPrefs {
    const p: Record<string, unknown> = {};
    for (const r of this.rows<{ k: string; v: string }>("SELECT k, v FROM mail_prefs")) { try { p[r.k] = JSON.parse(r.v); } catch { /* 坏值忽略 */ } }
    return {
      enabled: typeof p.enabled === "boolean" ? p.enabled : DEFAULT_PREFS.enabled,
      instructions: typeof p.instructions === "string" ? p.instructions : DEFAULT_PREFS.instructions,
      dailyLimit: typeof p.dailyLimit === "number" && p.dailyLimit >= 0 ? Math.min(2000, Math.round(p.dailyLimit)) : DEFAULT_PREFS.dailyLimit,
      folder: typeof p.folder === "string" && p.folder.trim() ? p.folder.trim().replace(/^\/+|\/+$/g, "") : DEFAULT_PREFS.folder,
    };
  }

  setPrefs(patch: Partial<MailPrefs>) {
    const cur = this.prefs();
    const next: MailPrefs = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
      instructions: typeof patch.instructions === "string" ? patch.instructions.slice(0, 4000) : cur.instructions,
      dailyLimit: typeof patch.dailyLimit === "number" && patch.dailyLimit >= 0 ? Math.min(2000, Math.round(patch.dailyLimit)) : cur.dailyLimit,
      folder: typeof patch.folder === "string" ? (patch.folder.trim().replace(/^\/+|\/+$/g, "") || DEFAULT_PREFS.folder) : cur.folder,
    };
    for (const [k, v] of Object.entries(next)) this.sql.exec("INSERT OR REPLACE INTO mail_prefs (k, v) VALUES (?, ?)", k, JSON.stringify(v));
    this.d.changed();
  }

  /// 添加账户：先登录一次，能打开收件箱才保存
  async addAccount(b: { preset?: string; host?: string; port?: number; username?: string; password?: string; name?: string }): Promise<MailAccount> {
    const preset = b.preset && MAIL_PRESETS[b.preset] ? b.preset : "other";
    const p = MAIL_PRESETS[preset];
    const host = (p?.host ?? String(b.host ?? "")).trim().toLowerCase();
    const port = p?.port ?? (Number(b.port) || 993);
    const username = String(b.username ?? "").trim();
    const password = String(b.password ?? "").replace(/\s+/g, preset === "gmail" ? "" : " ").trim();
    if (!/^[a-z0-9.-]+$/.test(host)) throw new MailError("请填写 IMAP 服务器地址，例如 imap.example.com");
    if (!username || !password) throw new MailError("请填写邮箱账号和密码（授权码）");
    // 只用 SSL/TLS；本机调试的 localhost 例外
    const local = host === "localhost" || host === "127.0.0.1";
    const tls = !local;
    if (!local && port === 143) throw new MailError("请使用 SSL/TLS 端口（一般是 993），不支持明文的 143 端口");
    if (this.rows("SELECT 1 FROM mail_accounts WHERE host = ? AND lower(username) = ?", host, username.toLowerCase()).length) throw new MailError("这个邮箱已经添加过了");
    if (this.rows("SELECT 1 FROM mail_accounts WHERE auth = 'google' AND email = ?", username.toLowerCase()).length) throw new MailError("这个邮箱已经用 Google 账号连接了");
    let c: ImapClient;
    try {
      c = await ImapClient.open(this.d.connect, { host, port, tls, username, password });
    } catch (e) {
      throw new MailError(hint(preset, (e as Error).message));
    }
    let gmail = false;
    try {
      await c.examine();
      gmail = c.gmail;
    } catch (e) {
      throw new MailError((e as Error).message);
    } finally {
      await c.logout();
    }
    const id = crypto.randomUUID().toUpperCase();
    const email = (username.includes("@") ? username : `${username}@${host.replace(/^imap\./, "")}`).toLowerCase();
    const name = String(b.name ?? "").trim() || email;
    this.sql.exec(
      "INSERT INTO mail_accounts (id, preset, name, host, port, tls, username, email, gmail, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, preset, name, host, port, tls ? 1 : 0, username, email, gmail ? 1 : 0, this.now());
    await this.d.setSecret(`mail.${id}`, password);
    this.d.changed();
    return this.accounts().find((a) => a.id === id)!;
  }

  async removeAccount(id: string) {
    const a = this.account(id);
    this.sql.exec("DELETE FROM mail_accounts WHERE id = ?", id);
    this.sql.exec("DELETE FROM mail_items WHERE account = ?", id);
    await this.d.setSecret(`mail.${id}`, null);
    // 这个 Google 账号别处（日历）也不用了：撤销授权
    if (a?.auth === "google") await this.d.google.release(a.email).catch(() => undefined);
    this.d.changed();
  }

  /// 用 Google 账号连 Gmail（授权回调后调用）。已经用应用专用密码连过同一个邮箱的，改成用 Google 授权，接着原来的进度
  async connectGoogle(email: string): Promise<string> {
    email = email.toLowerCase();
    const existing = this.rows<AccountRow>("SELECT * FROM mail_accounts WHERE email = ? AND (auth = 'google' OR host = 'imap.gmail.com')", email)[0];
    if (existing) {
      const cursor = existing.cursor ?? existing.checked_at ?? this.now();
      this.sql.exec("UPDATE mail_accounts SET auth = 'google', preset = 'gmail', host = ?, port = 443, tls = 1, username = ?, gmail = 1, error = NULL, cursor = ?, checked_at = NULL WHERE id = ?",
        GMAIL_API_HOST, email, cursor, existing.id);
      await this.d.setSecret(`mail.${existing.id}`, null);
    } else {
      this.sql.exec(
        "INSERT INTO mail_accounts (id, preset, name, host, port, tls, username, email, gmail, auth, created) VALUES (?, 'gmail', ?, ?, 443, 1, ?, ?, 1, 'google', ?)",
        crypto.randomUUID().toUpperCase(), email, GMAIL_API_HOST, email, email, this.now());
    }
    this.d.changed();
    return "Gmail";
  }

  usesGoogle(email: string): boolean {
    return this.rows("SELECT 1 FROM mail_accounts WHERE auth = 'google' AND email = ?", email.toLowerCase()).length > 0;
  }

  log(limit = 50): MailLogItem[] {
    return this.rows<{ id: string; account: string; at: number; from_addr: string; subject: string; verdict: string; category: string | null; reason: string | null; note_path: string | null }>(
      "SELECT * FROM mail_items WHERE verdict != 'skipped' ORDER BY at DESC, uid DESC LIMIT ?", limit,
    ).map((r) => ({ id: r.id, account: r.account, at: r.at, from: r.from_addr, subject: r.subject, verdict: r.verdict, category: r.category, reason: r.reason, notePath: r.note_path }));
  }

  /// 今天（用户时区）各种结果的数量，含规则筛掉的
  todayStats(): Record<string, number> {
    const start = this.dayStart();
    const out: Record<string, number> = {};
    for (const r of this.rows<{ verdict: string; n: number }>("SELECT verdict, COUNT(*) AS n FROM mail_items WHERE at >= ? GROUP BY verdict", start)) out[r.verdict] = r.n;
    return out;
  }

  private dayStart(): number {
    const now = this.now(), p = localParts(now, this.d.timeZone());
    return now - ((p.h * 60 + p.min) * 60_000) - (now % 60_000);
  }

  // MARK: 定时检查

  nextCheckAt(): number | null {
    if (!this.prefs().enabled) return null;
    const accs = this.accounts();
    if (!accs.length) return null;
    return Math.min(...accs.map((a) => (a.checkedAt ?? 0) + CHECK_INTERVAL));
  }

  async checkIfDue(): Promise<void> {
    if (!this.prefs().enabled) return;
    const due = this.accounts().filter((a) => !a.checkedAt || this.now() - a.checkedAt >= CHECK_INTERVAL - 30_000);
    if (due.length) await this.checkAll(due.map((a) => a.id));
  }

  /// 检查全部（或指定的）账户；同时只跑一次
  checkAll(ids?: string[], signal: AbortSignal = new AbortController().signal): Promise<{ todos: number; processed: number }> {
    if (this.checking) return this.checking;
    this.checking = (async () => {
      let todos = 0, processed = 0;
      for (const a of this.accounts()) {
        if (ids && !ids.includes(a.id)) continue;
        try {
          const r = await this.checkAccount(a.id, signal);
          todos += r.todos;
          processed += r.processed;
        } catch (e) {
          console.error("mail check", a.host, (e as Error).message);
        }
      }
      this.d.changed();
      return { todos, processed };
    })().finally(() => { this.checking = null; });
    return this.checking;
  }

  private setError(id: string, error: string | null) {
    this.sql.exec("UPDATE mail_accounts SET error = ?, checked_at = ? WHERE id = ?", error, this.now(), id);
  }

  async checkAccount(id: string, signal: AbortSignal): Promise<{ todos: number; processed: number }> {
    const a = this.account(id);
    if (!a) return { todos: 0, processed: 0 };
    if (a.auth === "google") return this.checkGmailAPI(a, signal);
    let c: ImapClient;
    try {
      c = await ImapClient.open(this.d.connect, { host: a.host, port: a.port, tls: !!a.tls, username: a.username, password: await this.d.secret(`mail.${a.id}`) });
    } catch (e) {
      this.setError(id, hint(a.preset, (e as Error).message));
      throw e;
    }
    let todos = 0, processed = 0;
    try {
      const box = await c.examine();
      let uids: number[];
      if (!a.uidvalidity || a.uidvalidity !== box.uidValidity || a.last_uid == null) {
        // 第一次（或服务器重建了收件箱）：只看最近几天
        uids = await c.search(`SINCE ${imapDate(this.now() - FIRST_DAYS * DAY)}`);
        this.sql.exec("UPDATE mail_accounts SET uidvalidity = ?, last_uid = ? WHERE id = ?", box.uidValidity, uids.length ? uids[0] - 1 : (box.uidNext ?? 1) - 1, id);
      } else {
        if (box.uidNext != null && box.uidNext <= a.last_uid + 1) { this.setError(id, null); return { todos, processed }; }
        uids = (await c.search(`UID ${a.last_uid + 1}:*`)).filter((u) => u > a.last_uid!);
      }
      if (!uids.length) { this.setError(id, null); return { todos, processed }; }
      // 一次太多时处理最新的那些，更早的跳过（记一条说明）
      if (uids.length > 200) {
        const skipped = uids.slice(0, uids.length - 200);
        uids = uids.slice(-200);
        this.sql.exec("UPDATE mail_accounts SET last_uid = ? WHERE id = ?", skipped[skipped.length - 1], id);
      }
      const batch = uids.slice(0, PER_CHECK);
      const gmailSkip = new Set<number>();
      if (a.gmail) {
        try {
          for (const u of await c.search(`UID ${batch[0]}:${batch[batch.length - 1]} X-GM-RAW "category:promotions OR category:social OR category:forums"`)) gmailSkip.add(u);
        } catch { /* 不支持就不管 */ }
      }
      const fetched: FetchedMessage[] = [];
      for (let i = 0; i < batch.length; i += 10) fetched.push(...await c.fetch(batch.slice(i, i + 10)));
      await c.logout();
      const r = await this.process(a, fetched, gmailSkip, signal);
      todos = r.todos;
      processed = r.processed;
      // 处理到哪封就记到哪封（模型出错时停在出错的前面，下次接着）
      if (r.lastUid) this.sql.exec("UPDATE mail_accounts SET last_uid = MAX(COALESCE(last_uid, 0), ?) WHERE id = ?", r.lastUid, id);
      this.setError(id, r.error);
      // 还有没处理完的：一分钟后接着检查
      if (r.error == null && uids.length > PER_CHECK) this.sql.exec("UPDATE mail_accounts SET checked_at = ? WHERE id = ?", this.now() - CHECK_INTERVAL + 60_000, id);
      return { todos, processed };
    } catch (e) {
      c.close();
      this.setError(id, e instanceof ImapError ? e.message : `检查出错：${(e as Error).message}`);
      throw e;
    }
  }

  /// 用 Google 授权的 Gmail：按时间查收件箱（从上次查到的时间往前留 1 小时的余量），已经处理过的按 id 跳过
  private async checkGmailAPI(a: AccountRow, signal: AbortSignal): Promise<{ todos: number; processed: number }> {
    const started = this.now();
    const since = a.cursor ?? started - FIRST_DAYS * DAY;
    const g = new GmailClient(() => this.d.google.token(a.email), this.d.fetcher);
    try {
      const ids = await g.list(`in:inbox after:${Math.floor((since - 3600_000) / 1000)}`, 200);
      const done = new Set(this.rows<{ id: string }>("SELECT id FROM mail_items WHERE account = ?", a.id).map((r) => r.id));
      // 列表是新的在前；先处理早的
      const fresh = ids.filter((x) => !done.has(`${a.id}:${x}`)).reverse();
      const batch = fresh.slice(0, PER_CHECK);
      const msgs = [];
      for (const x of batch) msgs.push(await g.message(x));
      msgs.sort((p, q) => Number(p.internalDate ?? 0) - Number(q.internalDate ?? 0));
      const fetched = msgs.map(gmailFetched);
      const skip = new Set(msgs.filter((m) => m.labelIds?.some((l) => GMAIL_SKIP_LABELS.includes(l))).map((m) => Number(m.internalDate) || 0));
      const r = await this.process(a, fetched, skip, signal);
      // 都处理完了：下次从这次开始的时间查
      if (r.error == null && fresh.length <= PER_CHECK) this.sql.exec("UPDATE mail_accounts SET cursor = ? WHERE id = ?", started, a.id);
      this.setError(a.id, r.error);
      if (r.error == null && fresh.length > PER_CHECK) this.sql.exec("UPDATE mail_accounts SET checked_at = ? WHERE id = ?", this.now() - CHECK_INTERVAL + 60_000, a.id);
      return { todos: r.todos, processed: r.processed };
    } catch (e) {
      this.setError(a.id, e instanceof GoogleError ? e.message : `检查出错：${(e as Error).message}`);
      throw e;
    }
  }

  /// 已经抓下来的邮件：筛选、判断、写笔记。返回处理到的最后一个 UID
  async process(a: AccountRow, msgs: (FetchedMessage & { gid?: string })[], gmailSkip: Set<number>, signal: AbortSignal): Promise<{ todos: number; processed: number; lastUid: number | null; error: string | null }> {
    const prefs = this.prefs();
    const self = [a.email, a.username.toLowerCase(), ...this.accounts().map((x) => x.email)];
    const pending: { f: FetchedMessage & { gid?: string }; m: ParsedMail; key: string; itemId: string }[] = [];
    let lastUid: number | null = null, todos = 0, processed = 0;
    const flushPending = (upto: number) => { if (lastUid == null || upto > lastUid) lastUid = upto; };

    for (const f of msgs) {
      const m = parseMail(f.raw);
      const itemId = `${a.id}:${f.gid ?? f.uid}`;
      const at = this.now();
      if (m.messageId && this.rows("SELECT 1 FROM mail_items WHERE message_id = ? AND verdict != 'failed' AND verdict != 'limit'", m.messageId).length) {
        // 别的账户已经处理过同一封（转发 / 同时收）
        if (!pending.length) flushPending(f.uid);
        continue;
      }
      const pf = prefilter(m, self, gmailSkip.has(f.uid));
      const key = threadKey(m, f.thrid);
      if (!pf.send) {
        this.saveItem(itemId, a.id, f.uid, m, key, "skipped", null, pf.reason, null, at, false);
        processed++;
        if (!pending.length) flushPending(f.uid);
        continue;
      }
      pending.push({ f, m, key, itemId });
    }

    // 交给模型（每日上限）
    const used = this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM mail_items WHERE analyzed = 1 AND at >= ?", this.dayStart())[0]?.n ?? 0;
    let budget = Math.max(0, prefs.dailyLimit - used);
    const tz = this.d.timeZone();
    const p = localParts(this.now(), tz);
    const today = `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
    const system = triagePrompt({ today, weekday: WEEKDAY[new Date(today + "T00:00:00Z").getUTCDay()], timeZone: tz, instructions: prefs.instructions, me: [...new Set(self)] });
    const fmt = (ms: number) => fmtDate(ms, tz);

    for (let i = 0; i < pending.length; i += BATCH) {
      const group = pending.slice(i, i + BATCH);
      if (budget <= 0) {
        for (const g of group) { this.saveItem(g.itemId, a.id, g.f.uid, g.m, g.key, "limit", null, "超过每天的分析上限", null, this.now(), false); flushPending(g.f.uid); processed++; }
        continue;
      }
      const take = group.slice(0, budget);
      let verdicts: (Verdict | null)[];
      try {
        const out = await this.d.complete(system, triageUser(take.map((g): TriageInput => ({ m: g.m, account: a.email })), fmt), signal);
        verdicts = parseVerdicts(out, take.length);
      } catch (e) {
        return { todos, processed, lastUid, error: `模型判断失败：${(e as Error).message.slice(0, 200)}（下次检查时重试）` };
      }
      budget -= take.length;
      for (let k = 0; k < group.length; k++) {
        const g = group[k], v = k < take.length ? verdicts[k] : null;
        const at = this.now();
        if (k >= take.length) { this.saveItem(g.itemId, a.id, g.f.uid, g.m, g.key, "limit", null, "超过每天的分析上限", null, at, false); }
        else if (!v) { this.saveItem(g.itemId, a.id, g.f.uid, g.m, g.key, "failed", null, "模型没有给出结果", null, at, true); }
        else if (!v.track) { this.saveItem(g.itemId, a.id, g.f.uid, g.m, g.key, "ignored", v.category, v.reason, null, at, true); }
        else {
          const r = await this.writeNotes(a, g.m, g.f, g.key, v, prefs.folder, today);
          this.saveItem(g.itemId, a.id, g.f.uid, g.m, g.key, r.followup ? "followup" : "todo", v.category, v.reason, r.path, at, true);
          if (!r.followup || r.newTask) todos++;
        }
        processed++;
        flushPending(g.f.uid);
      }
    }
    if (todos) this.d.notes.notify();
    // 全部处理完：最后一封的 UID（含筛掉的）
    if (msgs.length) flushPending(msgs[msgs.length - 1].uid);
    return { todos, processed, lastUid, error: null };
  }

  private saveItem(id: string, account: string, uid: number, m: ParsedMail, key: string, verdict: string, category: string | null, reason: string | null, notePath: string | null, at: number, analyzed: boolean) {
    const from = m.from ? (m.from.name ? `${m.from.name} <${m.from.email}>` : m.from.email) : "";
    this.sql.exec(
      `INSERT OR REPLACE INTO mail_items (id, account, uid, message_id, thread_key, from_addr, subject, date, verdict, category, reason, note_path, at, analyzed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, account, uid, m.messageId, key, from, m.subject, m.date, verdict, category, reason, notePath, at, analyzed ? 1 : 0);
    // 记录只留 90 天
    this.sql.exec("DELETE FROM mail_items WHERE at < ?", this.now() - 90 * DAY);
  }

  // MARK: 写笔记

  private async writeNotes(a: AccountRow, m: ParsedMail, f: FetchedMessage, key: string, v: Verdict, folder: string, today: string): Promise<{ path: string; followup: boolean; newTask: boolean }> {
    const tz = this.d.timeZone();
    const date = fmtDate(m.date ?? f.internalDate ?? this.now(), tz);
    const input: MailNoteInput = {
      m, v, account: a.email, accountName: a.name, gmail: !!a.gmail, date,
      threadURL: a.gmail && f.thrid ? gmailThreadURL(a.email, f.thrid) : null,
    };
    const notes = this.d.notes;
    const todoPath = `${folder}/邮件待办.md`;
    const due = defaultDue(v, today);

    // 同一会话已经有详情笔记：补一节，原来的待办做完了就再加一条
    const th = this.rows<{ note_id: string }>("SELECT note_id FROM mail_threads WHERE thread_key = ?", key)[0];
    const existing = th ? notes.find({ id: th.note_id }) : null;
    if (existing && !existing.deleted) {
      const section = mailSection(input, `后续邮件 · ${date}`);
      await this.save(existing.id, existing.path, (cur) => `${cur.replace(/\s+$/, "")}\n\n${section}\n`);
      const link = existing.path.replace(/\.md$/i, "");
      const todo = notes.find({ path: todoPath });
      const open = todo && !todo.deleted && (todo.content ?? "").split("\n").some((l) => /^\s*- \[ \]/.test(l) && l.includes(`[[${link}|`));
      let newTask = false;
      if (!open) { await this.appendTask(todoPath, taskLine(v, link, due)); newTask = true; }
      this.sql.exec("UPDATE mail_threads SET updated = ? WHERE thread_key = ?", this.now(), key);
      return { path: existing.path, followup: true, newTask };
    }

    const who = m.from?.name || m.from?.email.split("@")[0] || "邮件";
    const base = safeFileName(`${date.slice(0, 10)} ${who} ${m.subject || v.title}`).slice(0, 70).trim();
    let path = `${folder}/${base}.md`;
    for (let n = 2; notes.find({ path }) && !notes.find({ path })!.deleted; n++) path = `${folder}/${base} ${n}.md`;
    const res = await notes.saveMd({ path, baseRev: 0, content: detailNote(input) }, "邮件");
    const saved = res.note;
    this.sql.exec("INSERT OR REPLACE INTO mail_threads (thread_key, note_id, updated) VALUES (?, ?, ?)", key, saved.id, this.now());
    await this.appendTask(todoPath, taskLine(v, saved.path.replace(/\.md$/i, ""), due));
    return { path: saved.path, followup: false, newTask: true };
  }

  private async appendTask(todoPath: string, line: string) {
    const n = this.d.notes.find({ path: todoPath });
    if (!n || n.deleted) { await this.d.notes.saveMd({ path: todoPath, baseRev: 0, content: `${TODO_HEADER}\n${line}\n` }, "邮件"); return; }
    await this.save(n.id, n.path, (cur) => `${cur.replace(/\s+$/, "")}\n${line}\n`);
  }

  /// 改一篇笔记（别处同时改了就重读再改）
  private async save(id: string, path: string, edit: (cur: string) => string) {
    for (let i = 0; i < 3; i++) {
      const n = this.d.notes.find({ id });
      if (!n || n.deleted) return;
      const res = await this.d.notes.saveMd({ id: n.id, path: n.path ?? path, baseRev: n.rev, content: edit(n.content ?? "") }, "邮件");
      if (!res.conflict) return;
    }
  }

  // MARK: 接口

  async handleHTTP(req: Request, sub: string, url: URL, objectId: string): Promise<Response> {
    const m = req.method;
    try {
      if (sub === "" && m === "GET") {
        return json({ accounts: this.accounts(), prefs: this.prefs(), log: this.log(), today: this.todayStats(), presets: PRESET_ORDER.map((id) => ({ id, ...MAIL_PRESETS[id] })), google: this.d.google.configured() });
      }
      if (sub === "accounts" && m === "POST") return json({ account: await this.addAccount(await req.json()) });
      if (sub === "accounts" && m === "DELETE") { await this.removeAccount(url.searchParams.get("id") ?? ""); return json({ ok: true }); }
      if (sub === "prefs" && m === "PUT") { this.setPrefs(await req.json()); return json({ prefs: this.prefs() }); }
      if (sub === "google" && m === "POST") {
        // 用 Google 账号连 Gmail，可以顺便连同一个账号的日历
        const b = await req.json().catch(() => ({})) as { calendar?: boolean; hint?: string };
        return json({ url: this.d.google.start(url.origin, objectId, b.calendar ? ["mail", "calendar"] : ["mail"], "mail", typeof b.hint === "string" ? b.hint : undefined) });
      }
      if (sub === "check" && m === "POST") return json(await this.checkAll(undefined, req.signal));
      return json({ error: "接口不存在" }, 404);
    } catch (e) {
      if (e instanceof MailError || e instanceof GoogleError) return json({ error: e.message }, e.status || 400);
      throw e;
    }
  }
}

/// 同一会话的邮件归到一起：Gmail 用会话 ID，其他用 References 的第一个（会话的第一封），没有就用自己
export function threadKey(m: ParsedMail, thrid: string | null): string {
  if (thrid) return `gm:${thrid}`;
  return m.references[0] ?? m.inReplyTo ?? m.messageId ?? `subj:${(m.from?.email ?? "")}:${m.subject.replace(/^((re|fw|fwd|回复|转发)\s*[:：]\s*)+/i, "")}`;
}

export function fmtDate(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  const z = (n: number) => String(n).padStart(2, "0");
  return `${p.y}-${z(p.m)}-${z(p.d)} ${z(p.h)}:${z(p.min)}`;
}

/// 登录失败时按邮箱给出提示
function hint(preset: string, msg: string): string {
  if (!/登录失败/.test(msg)) return msg;
  const tips: Record<string, string> = {
    gmail: "Gmail 要用「应用专用密码」（Google 账号 → 安全性 → 两步验证 → 应用专用密码），不是 Google 密码",
    qq: "QQ 邮箱要用「授权码」：网页版 设置 → 账户 → 开启 IMAP/SMTP 服务后生成",
    "163": "网易邮箱要用「授权码」：网页版 设置 → POP3/SMTP/IMAP → 开启 IMAP 后生成",
    "126": "网易邮箱要用「授权码」：网页版 设置 → POP3/SMTP/IMAP → 开启 IMAP 后生成",
    exmail: "腾讯企业邮需要在 设置 → 客户端设置 里开启 IMAP；开了安全登录的要用客户端专用密码",
    aliyun: "阿里企业邮需要管理员开启 IMAP；开了二次验证的要用三方客户端安全密码",
    feishu: "飞书邮箱要在 设置 → 第三方客户端 里开启 IMAP 并生成专用密码",
  };
  return tips[preset] ? `${msg}。${tips[preset]}` : msg;
}
