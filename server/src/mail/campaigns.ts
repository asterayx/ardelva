import { prospectingTools, testApolloConnection } from "./prospecting";
import { Schema, argNumber, argString, type AgentToolDef } from "../tool";
import type { MailAccount, MailDeps } from "./index";
import type { ParsedMail } from "./mime";
import type {
  Activity,
  CampaignInput,
  CampaignSetup,
  Delivery,
  Letter,
  OutboundMode,
  Preview,
  PreviewGates,
  Sender,
  SenderStatus,
} from "./campaignTypes";
import {
  deliver,
  LeadSkipped,
  Rejected,
  SmtpBatch,
  RetryLater,
  RecipientRejected,
  testSesConnection,
  testSmtpConnection,
  type Credentials,
} from "./delivery";
import { inspectSmartleadCampaign } from "./smartlead";
import { limitedBody } from "../requestLimit";
import { assertPublicHost } from "../netguard";
import { RateLimiter } from "../limits";
import { verifySmartlead, validSigningSecret, verifySes } from "./events";

const id = () => crypto.randomUUID();
const emailPattern = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i;
// P1-04: catch {{...}}, 【...】, and [placeholder] tokens of any length while ignoring Markdown links like [text](https://...).
const placeholderPattern = /\{\{[^}\r\n]+\}\}|【[^】\r\n]+】|\[[a-zA-Z_\u4e00-\u9fff][^\[\]\r\n]*\](?!\()/;
const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const optOutReplyPattern = /\b(unsubscribe|stop emailing|remove me|do not contact|opt[\s-]*out)\b|退订|不要再发|别再发|取消订阅/i;
const negatedOptOutPattern = /\b(?:do not|don't|didn't|did not|not|never)\s+(?:want to\s+)?(?:unsubscribe|remove me|opt[\s-]*out)\b|不要退订|别退订|不是退订/i;
const meetingReplyPattern = /\b(demo|meeting|call|calendar|zoom|teams|schedule|tuesday|wednesday|thursday|monday|friday|interested)\b|演示|会议|约时间|报价|有兴趣/i;

export function parseOutboundMode(raw?: string): OutboundMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "off") return "off";
  if (v === "live") return "live";
  return "sandbox";
}

export function parseAllowlist(raw?: string): string[] {
  return (raw ?? "")
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// P1-06: explicitly distinguish Gmail API hex thread IDs from IMAP X-GM-THRID decimal IDs
// so all-digit hex IDs like "12345678" are converted accurately when source is "hex".
export function normalizeThreadId(raw?: string | null, format: "auto" | "hex" | "dec" = "auto"): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (format === "dec") return /^\d+$/.test(s) ? s : s;
  if (format === "hex") {
    if (/^[0-9a-f]+$/.test(s)) {
      try {
        return BigInt("0x" + s).toString();
      } catch {
        return s;
      }
    }
    return s;
  }
  if (/^\d+$/.test(s)) return s;
  if (/^[0-9a-f]+$/.test(s)) {
    try {
      return BigInt("0x" + s).toString();
    } catch {
      return s;
    }
  }
  return s;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function stripFrontmatter(md: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(md);
  if (!m) return { meta: {}, body: md.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    if (k && v) meta[k] = v;
  }
  return { meta, body: m[2].trim() };
}

class Invalid extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Invalid(message);
}
function text(value: unknown, max = 200, multiline = false) {
  const v = typeof value === "string" ? value.trim() : "";
  check(v.length <= max && !v.includes("\0") && (multiline || !/[\r\n]/.test(v)), "字段无效或内容过长");
  return v;
}
const address = (value: unknown) => text(value, 254).toLowerCase();
type SenderRow = { config: string; credentials: string };
type FrozenRender = { display: string; tracking: boolean; plainTextOnly: boolean };
type Job = Letter & {
  token: string;
  row_id: string | null;
  campaign_id: string;
  source_table: string;
  retries: number;
  attempt?: number;
  topic: string;
  purpose: CampaignInput["purpose"];
  sender: string;
  revision: string;
  base: string;
  step: number;
  parent_campaign: string | null;
  plain_text_only: number;
  note_id: string | null;
  note_rev: number | null;
  in_reply_to: string | null;
  thread_id: string | null;
  raw_thread_id: string | null;
  render_config: string | null;
  email_col: string | null;
  proof_token: string | null;
};
type Receipt = {
  proof: number;
  revision: string;
  sender: string;
  remote?: string;
  email: string;
  token: string;
  attempt?: number;
  purpose: string;
  topic: string;
  campaign_id?: string;
};
type Review = Preview &
  Omit<CampaignInput, "sender" | "letters"> & {
    letters: Letter[];
    markdown?: boolean;
    contentHash?: string;
    renderConfig?: FrozenRender;
  };

export class Campaigns {
  private eventRate = new RateLimiter(6000, 6000);
  // P0-R5-02: serialize concurrent in-flight verifications for the same webhook-id so a redelivery
  // arriving before first HMAC verification finishes cannot re-bind to a newer import/attempt.
  private webhookChains = new Map<string, Promise<unknown>>();
  constructor(
    private d: MailDeps,
    private accounts: () => MailAccount[],
  ) {}
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  // P0-01: fail closed to sandbox whenever outboundMode is omitted.
  private mode(): OutboundMode {
    return this.d.outboundMode ? this.d.outboundMode() : "sandbox";
  }
  private allowlist(): string[] {
    return this.d.allowlist?.() ?? [];
  }
  private query<T>(sql: string, ...args: (string | number | null)[]) {
    return this.d.sql.exec(sql, ...args).toArray() as T[];
  }
  init() {
    this.d.sql.exec(`CREATE TABLE IF NOT EXISTS mail_prospecting (id TEXT PRIMARY KEY, sealed TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mail_senders (
        id TEXT PRIMARY KEY, config TEXT NOT NULL, credentials TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mail_callback_keys (
        revision TEXT PRIMARY KEY, channel TEXT, sealed TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS mail_sender_pace (
        sender TEXT PRIMARY KEY, next_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mail_permission_log (
        email TEXT, topic TEXT, allowed INTEGER, evidence TEXT, updated INTEGER);
      CREATE TABLE IF NOT EXISTS mail_events (
        channel TEXT, event_id TEXT, token TEXT, kind TEXT, received INTEGER, status TEXT NOT NULL DEFAULT 'applied',
        PRIMARY KEY(channel,event_id));
      CREATE TABLE IF NOT EXISTS mail_pending_events (
        event_id TEXT PRIMARY KEY, delivery_token TEXT NOT NULL DEFAULT '', attempt INTEGER NOT NULL DEFAULT 0,
        sender TEXT NOT NULL, revision TEXT NOT NULL, remote TEXT NOT NULL, email TEXT NOT NULL,
        payload TEXT NOT NULL, received INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mail_smartlead_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_token TEXT NOT NULL, attempt INTEGER NOT NULL,
        sender TEXT NOT NULL, revision TEXT NOT NULL, remote TEXT NOT NULL, email TEXT NOT NULL,
        started INTEGER NOT NULL, outcome TEXT NOT NULL DEFAULT 'sending', UNIQUE(delivery_token,attempt));
      CREATE INDEX IF NOT EXISTS mail_sl_att_lookup ON mail_smartlead_attempts(remote,email,started);
      CREATE TABLE IF NOT EXISTS mail_neg_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, token TEXT NOT NULL,
        kind TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(token,kind));
      CREATE INDEX IF NOT EXISTS mail_neg_sender ON mail_neg_events(sender,seq);
      CREATE TABLE IF NOT EXISTS mail_sent_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
        at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS mail_sent_sender ON mail_sent_events(sender,seq);
      CREATE INDEX IF NOT EXISTS mail_permission_audit ON mail_permission_log(email,topic,allowed);
      CREATE TABLE IF NOT EXISTS mail_permissions (
        email TEXT, topic TEXT, allowed INTEGER, evidence TEXT, updated INTEGER, PRIMARY KEY(email,topic));
      CREATE TABLE IF NOT EXISTS mail_previews (id TEXT PRIMARY KEY, expires INTEGER, snapshot TEXT);
      CREATE TABLE IF NOT EXISTS mail_campaigns (
        id TEXT PRIMARY KEY, title TEXT, source_table TEXT, sender TEXT, revision TEXT, channel TEXT, purpose TEXT,
        topic TEXT, start INTEGER, approved INTEGER, state TEXT, base TEXT, remote TEXT);
      CREATE TABLE IF NOT EXISTS mail_deliveries (
        token TEXT PRIMARY KEY, campaign_id TEXT, email TEXT, row_id TEXT, subject TEXT, body TEXT,
        state TEXT, due INTEGER, claimed INTEGER, provider_id TEXT, reason TEXT, sent INTEGER, delivered INTEGER,
        opened INTEGER, clicked INTEGER, replied INTEGER, blocked TEXT, UNIQUE(campaign_id,email));
      CREATE INDEX IF NOT EXISTS mail_due ON mail_deliveries(state,due);
      CREATE INDEX IF NOT EXISTS mail_claimed ON mail_deliveries(claimed);
      CREATE INDEX IF NOT EXISTS mail_by_address ON mail_deliveries(email,claimed);
      CREATE INDEX IF NOT EXISTS mail_replies ON mail_deliveries(provider_id)`);

    const keyCols = new Set(this.query<{ name: string }>("PRAGMA table_info(mail_callback_keys)").map((c) => c.name));
    if (!keyCols.has("campaign_remote")) {
      this.query("ALTER TABLE mail_callback_keys ADD COLUMN campaign_remote TEXT");
    }

    const evtCols = new Set(this.query<{ name: string }>("PRAGMA table_info(mail_events)").map((c) => c.name));
    if (!evtCols.has("status")) {
      this.query("ALTER TABLE mail_events ADD COLUMN status TEXT NOT NULL DEFAULT 'applied'");
    }

    const pendCols = new Set(this.query<{ name: string }>("PRAGMA table_info(mail_pending_events)").map((c) => c.name));
    if (!pendCols.has("delivery_token")) {
      this.query("ALTER TABLE mail_pending_events ADD COLUMN delivery_token TEXT NOT NULL DEFAULT ''");
    }
    if (!pendCols.has("attempt")) {
      this.query("ALTER TABLE mail_pending_events ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0");
    }
    // P1-R4-01: create indexes on migrated columns AFTER ALTER TABLE so upgrading from older schemas succeeds.
    this.query("CREATE INDEX IF NOT EXISTS mail_pending_tok ON mail_pending_events(delivery_token)");
    this.query("CREATE INDEX IF NOT EXISTS mail_pending_tok_att ON mail_pending_events(delivery_token,attempt)");

    const campCols = new Set(this.query<{ name: string }>("PRAGMA table_info(mail_campaigns)").map((c) => c.name));
    const addCampCol = (name: string, def: string) => {
      if (!campCols.has(name)) this.query(`ALTER TABLE mail_campaigns ADD COLUMN ${name} ${def}`);
    };
    addCampCol("proof", "INTEGER NOT NULL DEFAULT 0");
    addCampCol("step", "INTEGER NOT NULL DEFAULT 1");
    addCampCol("parent_campaign", "TEXT");
    addCampCol("note_id", "TEXT");
    addCampCol("note_rev", "INTEGER");
    addCampCol("plain_text_only", "INTEGER NOT NULL DEFAULT 0");
    addCampCol("pause_reason", "TEXT");
    addCampCol("content_hash", "TEXT");
    addCampCol("render_config", "TEXT");
    addCampCol("email_col", "TEXT");
    addCampCol("proof_token", "TEXT");

    const delCols = new Set(this.query<{ name: string }>("PRAGMA table_info(mail_deliveries)").map((c) => c.name));
    const addDelCol = (name: string, def: string) => {
      if (!delCols.has(name)) this.query(`ALTER TABLE mail_deliveries ADD COLUMN ${name} ${def}`);
    };
    if (!delCols.has("retries")) {
      this.query("ALTER TABLE mail_deliveries ADD COLUMN retries INTEGER NOT NULL DEFAULT 0");
      this.query("UPDATE mail_deliveries SET provider_id=lower(provider_id) WHERE provider_id IS NOT NULL");
    }
    const hadOpenCount = delCols.has("open_count");
    const hadClickCount = delCols.has("click_count");
    const hadIndependentBlocks = delCols.has("bounced");
    addDelCol("step", "INTEGER NOT NULL DEFAULT 1");
    addDelCol("thread_id", "TEXT");
    addDelCol("raw_thread_id", "TEXT");
    addDelCol("in_reply_to", "TEXT");
    addDelCol("open_count", "INTEGER NOT NULL DEFAULT 0");
    addDelCol("click_count", "INTEGER NOT NULL DEFAULT 0");
    addDelCol("auto_replied", "INTEGER");
    addDelCol("reply_snippet", "TEXT");
    addDelCol("reply_intent", "TEXT");
    addDelCol("reply_from", "TEXT");
    addDelCol("meta", "TEXT");
    addDelCol("bounced", "INTEGER");
    addDelCol("complained", "INTEGER");
    addDelCol("unsubscribed", "INTEGER");
    addDelCol("attempt", "INTEGER NOT NULL DEFAULT 0");
    // P2-02: backfill counts & independent negative-event columns for historical rows on upgrade.
    if (!hadOpenCount) {
      this.query("UPDATE mail_deliveries SET open_count=1 WHERE opened IS NOT NULL AND open_count=0");
    }
    if (!hadClickCount) {
      this.query("UPDATE mail_deliveries SET click_count=1 WHERE clicked IS NOT NULL AND click_count=0");
    }
    if (!hadIndependentBlocks) {
      this.query("UPDATE mail_deliveries SET bounced=COALESCE(claimed,sent,1) WHERE blocked='bounce' AND bounced IS NULL");
      this.query("UPDATE mail_deliveries SET complained=COALESCE(claimed,sent,1) WHERE blocked='complaint' AND complained IS NULL");
      this.query("UPDATE mail_deliveries SET unsubscribed=COALESCE(claimed,sent,1) WHERE blocked='unsubscribe' AND unsubscribed IS NULL");
    }
    // P0-07: backfill monotonic negative events table for existing bounced/complained formal deliveries.
    this.query(
      `INSERT OR IGNORE INTO mail_neg_events(sender,token,kind,at)
       SELECT c.sender,d.token,'bounce',d.bounced FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
       WHERE c.proof=0 AND d.bounced IS NOT NULL`,
    );
    this.query(
      `INSERT OR IGNORE INTO mail_neg_events(sender,token,kind,at)
       SELECT c.sender,d.token,'complaint',d.complained FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
       WHERE c.proof=0 AND d.complained IS NOT NULL`,
    );
    this.query(
      `INSERT OR IGNORE INTO mail_sent_events(sender,token,at)
       SELECT c.sender,d.token,d.sent FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
       WHERE c.proof=0 AND d.state IN ('accepted','imported') AND d.sent IS NOT NULL`,
    );
    this.d.sql.exec("CREATE INDEX IF NOT EXISTS mail_thread ON mail_deliveries(thread_id)");
    this.d.sql.exec("CREATE INDEX IF NOT EXISTS mail_row ON mail_deliveries(row_id)");
  }
  private apolloKey() {
    return this.query<{ sealed: string }>("SELECT sealed FROM mail_prospecting WHERE id='apollo'")[0]?.sealed;
  }
  // P0-04: explicit readiness preconditions for every channel.
  // Gmail / SMTP require BOTH connection verification (verifiedAt) AND a successful proof send (proofAt).
  // SES requires verifiedAt + proofAt + live webhookAt.
  // Smartlead requires verifiedAt (campaign & webhook inspection) + live signed webhookAt.
  private senderStatus(s: Sender): SenderStatus {
    if (!s.verifiedAt) return "unverified";
    if (s.channel === "smartlead") {
      return s.webhookAt ? "live_ready" : "proof_only";
    }
    if (s.channel === "ses") {
      return s.proofAt && s.webhookAt ? "live_ready" : "proof_only";
    }
    return s.proofAt ? "live_ready" : "proof_only";
  }
  private decorateSender(s: Sender): Sender {
    return { ...s, status: this.senderStatus(s) };
  }
  // P0-04: atomic revision-guarded conditional update so stale async verification/proof/edits cannot clobber live state.
  private updateSenderConfig(id: string, patch: Partial<Sender>, expectedRevision?: string): boolean {
    let ok = false;
    this.atomic(() => {
      const existing = this.sender(id);
      if (!existing) return;
      if (expectedRevision !== undefined && existing.s.revision !== expectedRevision) return;
      const next = { ...existing.s, ...patch };
      next.status = this.senderStatus(next);
      this.query("UPDATE mail_senders SET config=? WHERE id=?", JSON.stringify(next), id);
      ok = true;
    });
    return ok;
  }
  // P0-01: sandbox ONLY trusts verified OAuth inbox identities (e.g. Gmail) and deployment-level MAIL_ALLOWLIST_DOMAINS.
  // Arbitrary custom IMAP usernames (auth !== 'google') and unverified sender `from` addresses are NEVER trusted.
  private isAllowedInSandbox(email: string): boolean {
    const target = email.toLowerCase();
    for (const acc of this.accounts()) {
      if (acc.auth === "google" && acc.email.toLowerCase() === target) return true;
    }
    for (const rule of this.allowlist()) {
      if (rule === "*") return true;
      if (rule.includes("@")) {
        if (rule.startsWith("@") ? target.endsWith(rule) : target === rule) return true;
      } else if (target.endsWith("@" + rule)) {
        return true;
      }
    }
    return false;
  }
  tools(): AgentToolDef[] {
    const tools = this.apolloKey()
      ? prospectingTools(async () => (await this.d.outboundBox?.open(this.apolloKey())) ?? "", this.d.dispatch)
      : [];
    if (this.query("SELECT id FROM mail_campaigns LIMIT 1").length) {
      tools.push({
        name: "mail_campaign_stats",
        where: "server",
        untrusted: true,
        description:
          "只读查询最近 50 场邮件活动。提供活动 ID 可查询独立收件人聚合统计。打开不代表真人阅读，未记录的事件视为未知。",
        schema: Schema.object({ table: Schema.string("来源表格 ID"), id: Schema.string("活动 ID") }),
        run: async (args) => {
          const key = argString(args, "id");
          if (!key) return { text: JSON.stringify(this.activities(argString(args, "table"))) };
          const counts = this.query(
            `SELECT COUNT(*) total,COUNT(sent) sent,COUNT(delivered) delivered,
          COUNT(opened) opened,COUNT(clicked) clicked,COUNT(replied) replied,
          COUNT(auto_replied) auto_replied,
          COUNT(unsubscribed) unsubscribed,
          COUNT(bounced) bounced,
          COUNT(complained) complaints
          FROM mail_deliveries WHERE campaign_id=?`,
            key,
          )[0];
          return { text: JSON.stringify({ key, counts, asOf: this.now() }) };
        },
      });
      tools.push({
        name: "mail_campaign_recipients",
        where: "server",
        untrusted: true,
        description:
          "只读查询指定活动或客户表的逐人投递与互动明细，供助理决定二次跟进对象（如筛选已打开未回复、已回复、自动回复或硬退信）。不含任何发信权限。",
        schema: Schema.object({
          table: Schema.string("来源表格 ID"),
          id: Schema.string("活动 ID（可选，不填则查该表全部活动明细）"),
          filter: Schema.enumString(
            ["all", "opened_no_reply", "no_open", "replied", "auto_replied", "blocked"],
            "筛选状态：opened_no_reply（已打开未回复）、no_open（未打开未回复）、replied（已回复）、auto_replied（自动回复）、blocked（退信/退订/投诉）",
          ),
          limit: Schema.number("最多返回条数，默认 50，最多 200"),
          offset: Schema.number("分页偏移量，默认 0"),
        }),
        run: async (args) => {
          const cid = argString(args, "id")?.trim() ?? "";
          const table = argString(args, "table")?.trim() ?? "";
          const filter = argString(args, "filter") ?? "all";
          const limit = Math.max(1, Math.min(200, Math.floor(argNumber(args, "limit") ?? 50)));
          const offset = Math.max(0, Math.floor(argNumber(args, "offset") ?? 0));
          const page = this.queryTracking({ table, campaignId: cid, filter, limit, offset });
          return {
            text: JSON.stringify({
              total: page.total,
              hasMore: page.hasMore,
              counts: page.counts,
              filter,
              recipients: page.rows.map((d) => ({
                row_id: d.row_id || undefined,
                email: d.email,
                campaign_id: d.campaign_id,
                step: d.step ?? 1,
                state: d.state,
                sent: d.sent,
                opened: d.opened,
                open_count: d.open_count ?? (d.opened ? 1 : 0),
                clicked: d.clicked,
                replied: d.replied,
                auto_replied: d.auto_replied,
                reply_intent: d.reply_intent,
                reply_snippet: d.reply_snippet,
                blocked: d.blocked,
                reason: d.reason,
              })),
              asOf: this.now(),
            }),
          };
        },
      });
    }
    return tools;
  }
  private atomic(fn: () => void) {
    if (this.d.atomic) this.d.atomic(fn);
    else fn();
  }
  private sender(id: string) {
    const row = this.query<SenderRow>("SELECT * FROM mail_senders WHERE id=?", id)[0];
    return row && { s: this.decorateSender(JSON.parse(row.config) as Sender), encrypted: row.credentials };
  }
  // Migrate senders saved before callback keys were stored separately.
  private async preserveLegacyKey(id: string) {
    const prior = this.sender(id);
    if (!prior || (prior.s.channel !== "ses" && prior.s.channel !== "smartlead")) return;
    if (this.query("SELECT 1 FROM mail_callback_keys WHERE revision=?", prior.s.revision).length) return;
    const secret = (await this.credentials(prior.encrypted)).webhook;
    if (!secret) return;
    const sealed = await this.d.outboundBox?.seal(secret);
    check(sealed && sealed.startsWith("g:"), "请配置 MASTER_KEY");
    if (this.sender(id)?.s.revision === prior.s.revision)
      this.query(
        "INSERT OR IGNORE INTO mail_callback_keys(revision,channel,sealed,expires,campaign_remote) VALUES (?,?,?,NULL,?)",
        prior.s.revision,
        prior.s.channel,
        sealed,
        prior.s.channel === "smartlead" ? prior.s.campaign : null,
      );
  }
  // A retired key can only verify receipts from its own sending revision.
  // Retain only the encrypted webhook key, never provider API credentials.
  remove(sender: string) {
    const config = this.sender(sender)?.s;
    if (config)
      this.query(
        "UPDATE mail_callback_keys SET expires=? WHERE revision=?",
        this.now() + 90 * 86400000,
        config.revision,
      );
    this.query("DELETE FROM mail_senders WHERE id=?", sender);
    this.query("UPDATE mail_campaigns SET state='paused' WHERE sender=? AND state='active'", sender);
  }
  private async save(b: Record<string, unknown>) {
    const rawId = text(b.id, 100);
    const reqChannel = typeof b.channel === "string" ? b.channel.trim() : "";
    const account = rawId ? this.accounts().find((a) => a.id === rawId) : undefined;
    const existing = rawId ? this.sender(rawId) : undefined;
    const priorRevision = existing?.s.revision;
    let channel: Sender["channel"];
    let senderId = rawId;
    let standalone = false;
    if (account) {
      channel = account.auth === "google" ? "gmail" : "smtp";
      senderId = account.id;
    } else if (rawId === "ses" || reqChannel === "ses") {
      channel = "ses";
      senderId = "ses";
    } else if (rawId === "smartlead" || rawId.startsWith("smartlead:") || reqChannel === "smartlead") {
      channel = "smartlead";
      senderId = rawId && (rawId === "smartlead" || rawId.startsWith("smartlead:")) ? rawId : "smartlead:" + id().slice(0, 8);
    } else if (rawId.startsWith("smtp:") || (reqChannel === "smtp" && b.standalone === true)) {
      channel = "smtp";
      standalone = true;
      senderId = rawId.startsWith("smtp:") ? rawId : "smtp:" + id().slice(0, 8);
    } else {
      throw new Invalid("发件账户不存在");
    }

    const rawPort = b.port !== undefined && b.port !== "" ? Number(b.port) : existing?.s.port ?? 465;
    const security: Sender["security"] =
      b.security === "starttls" || b.security === "tls"
        ? b.security
        : rawPort === 587
          ? "starttls"
          : existing?.s.security ?? "tls";
    const authMode: Sender["authMode"] =
      b.authMode === "plain" || b.authMode === "login" || b.authMode === "auto"
        ? b.authMode
        : existing?.s.authMode ?? "auto";
    const intervalSec =
      b.intervalSec !== undefined && b.intervalSec !== ""
        ? Number(b.intervalSec)
        : existing?.s.intervalSec ?? 0;

    // P1-10: restrict SMTP to explicitly documented TLS/STARTTLS ports only.
    if (channel === "smtp") {
      check(
        (rawPort === 465 && security === "tls") || (rawPort === 587 && security === "starttls"),
        "请检查 SMTP 端口与加密方式（仅支持 465 隐式 TLS 或 587 STARTTLS）",
      );
    }
    check(Number.isInteger(intervalSec) && intervalSec >= 0 && intervalSec <= 600, "发件间隔需在 0 至 600 秒之间");

    const s: Sender = {
      channel,
      id: senderId,
      revision: id(),
      name: text(b.name, 80) || existing?.s.name || "",
      standalone: standalone || existing?.s.standalone || false,
      from: address(account?.email ?? (b.from || existing?.s.from)),
      display: text(b.display, 50),
      signature: text(b.signature, 1000, true),
      outreach: b.outreach === true && channel !== "ses",
      newsletter: b.newsletter === true && channel !== "smartlead",
      limit: Number(b.limit),
      tracking: b.tracking === true,
      plainTextOnly: b.plainTextOnly === true && channel !== "ses",
      intervalSec,
      region: text(b.region, 40),
      host: text(b.host, 253),
      port: channel === "smtp" ? rawPort : undefined,
      security: channel === "smtp" ? security : undefined,
      authMode: channel === "smtp" ? authMode : undefined,
      username: text(b.username),
      configurationSet: text(b.configurationSet, 64),
      campaign: text(b.campaign, 18),
    };
    check(
      Number.isInteger(s.limit) && s.limit > 0 && s.limit <= 10000 && (s.outreach || s.newsletter),
      "请检查每日上限和发件用途",
    );

    if (channel === "smtp") {
      check(/^[a-z0-9.-]+$/i.test(s.host) && s.host.includes(".") && s.username, "请检查 SMTP 主机和用户名");
      try {
        s.host = new URL("https://" + s.host).hostname;
        assertPublicHost(s.host);
      } catch {
        throw new Invalid("请检查 SMTP 主机和用户名");
      }
    }

    // P0-02 & P1-08: evaluate identity match BEFORE deciding whether saved secrets may be inherited.
    // Changing SMTP host, port, security, authMode, username, or from MUST require re-entering credentials.
    const identityMatches =
      !!existing &&
      existing.s.channel === s.channel &&
      existing.s.from === s.from &&
      existing.s.host === s.host &&
      (existing.s.port ?? 465) === (s.port ?? 465) &&
      (existing.s.security ?? "tls") === (s.security ?? "tls") &&
      (existing.s.authMode ?? "auto") === (s.authMode ?? "auto") &&
      existing.s.username === s.username &&
      existing.s.region === s.region &&
      existing.s.configurationSet === s.configurationSet &&
      existing.s.campaign === s.campaign;

    const newPassword = text(b.password, 2048);
    const newWebhook = text(b.webhook, 256);
    const priorCreds = existing && identityMatches ? await this.credentials(existing.encrypted).catch(() => null) : null;
    const priorHookRow =
      existing && identityMatches
        ? this.query<{ sealed: string }>("SELECT sealed FROM mail_callback_keys WHERE revision=?", existing.s.revision)[0]
        : undefined;
    const priorWebhook = priorHookRow
      ? (await this.d.outboundBox?.open(priorHookRow.sealed)) ?? ""
      : priorCreds?.webhook ?? "";

    const credentials: Credentials = {
      password: newPassword || (identityMatches ? priorCreds?.password || "" : ""),
      webhook: newWebhook || (identityMatches ? priorWebhook || "" : ""),
    };

    check(channel === "smartlead" || emailPattern.test(s.from), "请检查发件地址");
    if (channel === "gmail") check(this.d.google.has(s.from, "send"), "请先授权 Gmail 发件");
    else check(credentials.password, "请填写发件密钥");
    if (channel === "ses")
      check(
        /^[a-z]{2}(-[a-z]+)+-\d$/.test(s.region) &&
          /^[\w-]+$/.test(s.configurationSet) &&
          /^[A-Z0-9]{16,128}$/.test(s.username) &&
          credentials.webhook.length >= 32,
        "请检查 AWS 区域、访问密钥、配置集和回调密钥",
      );
    if (channel === "smartlead")
      check(
        /^[1-9]\d*$/.test(s.campaign) && validSigningSecret(credentials.webhook),
        "请检查 Smartlead 活动 ID 和签名密钥",
      );
    check(this.d.outboundBox, "请配置 MASTER_KEY");

    const sameIdentity =
      identityMatches &&
      !newPassword &&
      !newWebhook &&
      existing!.s.outreach === s.outreach &&
      existing!.s.newsletter === s.newsletter;

    if (sameIdentity && existing) {
      check(!account || this.accounts().some((a) => a.id === account.id && a.auth === account.auth), "账户已变化");
      let merged!: Sender;
      this.atomic(() => {
        const latest = this.sender(s.id);
        check(latest && latest.s.revision === priorRevision, "配置已并发变化，请重试");
        // P0-04 B: merge ONLY editable non-credential fields onto the latest live record
        // so concurrent pausedReason / verifiedAt / proofAt / webhookAt / breakerReset* are never clobbered.
        merged = {
          ...latest.s,
          name: s.name,
          display: s.display,
          signature: s.signature,
          limit: s.limit,
          intervalSec: s.intervalSec,
          tracking: s.tracking,
          plainTextOnly: s.plainTextOnly,
        };
        merged.status = this.senderStatus(merged);
        this.query("UPDATE mail_senders SET config=? WHERE id=?", JSON.stringify(merged), s.id);
      });
      return merged;
    }

    await this.preserveLegacyKey(s.id);
    const hook =
      channel === "smartlead" || channel === "ses" ? await this.d.outboundBox.seal(credentials.webhook) : null;
    const sealed = await this.d.outboundBox.seal(JSON.stringify({ ...credentials, webhook: "" }));
    check(sealed.startsWith("g:"), "请配置 MASTER_KEY");
    check(!account || this.accounts().some((a) => a.id === account.id && a.auth === account.auth), "账户已变化");
    s.status = this.senderStatus(s);
    this.atomic(() => {
      this.remove(s.id);
      if (hook)
        this.query(
          "INSERT INTO mail_callback_keys(revision,channel,sealed,expires,campaign_remote) VALUES(?,?,?,NULL,?)",
          s.revision,
          channel,
          hook,
          channel === "smartlead" ? s.campaign : null,
        );
      this.query("INSERT INTO mail_senders VALUES (?,?,?)", s.id, JSON.stringify(s), sealed);
    });
    return s;
  }
  private async testSender(senderId: string, base: string) {
    const cfg = this.sender(senderId);
    check(cfg, "发件账户不存在");
    const s = cfg.s;
    const expectedRev = s.revision;
    const secret = await this.credentials(cfg.encrypted);
    let detail = "";
    if (s.channel === "gmail") {
      check(this.d.google.has(s.from, "send"), "请先授权 Gmail 发件");
      await this.d.google.token(s.from);
      detail = "Gmail 发件授权与令牌有效";
    } else if (s.channel === "smtp") {
      await testSmtpConnection(this.d.connect, s, secret.password);
      detail = `SMTP ${s.host}:${s.port ?? 465}（${s.security === "starttls" ? "STARTTLS" : "TLS"}）登录成功`;
    } else if (s.channel === "ses") {
      const r = await testSesConnection(s, secret.password, this.d.dispatch);
      detail = r.productionAccess ? "SES 生产发件权限正常" : "SES 已连通（当前为沙盒模式，需申请生产权限）";
    } else if (s.channel === "smartlead") {
      const expected = base + "/events/smartlead";
      const r = await inspectSmartleadCampaign(s.campaign, secret.password, expected, this.d.dispatch);
      if (!r.webhookMatched) throw new Invalid("Smartlead 活动已连通，但未找到匹配的启用回调地址");
      if (r.missingEvents.length) throw new Invalid("Smartlead 回调缺少事件：" + r.missingEvents.join(", "));
      detail = `Smartlead 活动 #${s.campaign}（${r.status || "已读取"}）与回调配置匹配`;
    }
    // P0-04: conditional update bound to expectedRev so stale test never verifies a newer revision.
    const applied = this.updateSenderConfig(s.id, { verifiedAt: this.now() }, expectedRev);
    check(applied, "发件配置已在测试期间变更，请重新测试");
    return { ok: true, detail, status: this.sender(s.id)?.s.status };
  }
  // P1-05: always check both specified parentCampaign AND any prior outreach reply on this table.
  private hasPriorReply(email: string, sourceTable: string, parentCampaign?: string) {
    if (
      parentCampaign &&
      this.query(
        "SELECT 1 FROM mail_deliveries WHERE campaign_id=? AND email=? AND replied IS NOT NULL LIMIT 1",
        parentCampaign,
        email,
      ).length > 0
    ) {
      return true;
    }
    if (!sourceTable) return false;
    return (
      this.query(
        `SELECT 1 FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
        WHERE c.source_table=? AND c.purpose='outreach' AND c.proof=0 AND d.email=? AND d.replied IS NOT NULL LIMIT 1`,
        sourceTable,
        email,
      ).length > 0
    );
  }
  private validateParentCampaign(parentCampaign: string, sourceTable: string, senderId: string) {
    if (!parentCampaign) return "";
    const row = this.query<{ source_table: string; purpose: string; proof: number; sender: string }>(
      "SELECT source_table,purpose,proof,sender FROM mail_campaigns WHERE id=?",
      parentCampaign,
    )[0];
    check(
      row && row.purpose === "outreach" && !row.proof && (!sourceTable || row.source_table === sourceTable),
      "父活动不存在或不属于当前客户开发表格",
    );
    check(!senderId || row.sender === senderId, "Step 2 跟进须与父活动使用同一发件渠道");
    return parentCampaign;
  }
  // P1-05 & P1-06 & P1-R4-02: bind Step 2 thread lookup strictly to matching non-empty row_id when available.
  private priorThread(email: string, sourceTable: string, parentCampaign?: string, senderId?: string, rowId?: string) {
    const rid = rowId ? text(rowId, 100) : "";
    const row = parentCampaign
      ? this.query<{ token: string; raw_thread_id: string | null; sender: string }>(
          `SELECT d.token,d.raw_thread_id,c.sender FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
          WHERE d.campaign_id=? AND d.email=? AND d.claimed IS NOT NULL AND d.state IN ('accepted','imported')
          AND (?='' OR d.row_id=?)
          ORDER BY d.claimed DESC LIMIT 1`,
          parentCampaign,
          email,
          rid,
          rid,
        )[0]
      : sourceTable
        ? this.query<{ token: string; raw_thread_id: string | null; sender: string }>(
            `SELECT d.token,d.raw_thread_id,c.sender FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
            WHERE c.source_table=? AND c.purpose='outreach' AND c.proof=0 AND (?='' OR c.sender=?)
            AND d.email=? AND d.claimed IS NOT NULL AND d.state IN ('accepted','imported')
            AND (?='' OR d.row_id=?)
            ORDER BY d.claimed DESC LIMIT 1`,
            sourceTable,
            senderId ?? "",
            senderId ?? "",
            email,
            rid,
            rid,
          )[0]
        : undefined;
    if (!row) return null;
    const priorSender = this.sender(row.sender)?.s;
    const domain = priorSender?.from.split("@")[1] || "ardelva.local";
    return {
      inReplyTo: `<${row.token}@${domain}>`,
      threadId: row.raw_thread_id || undefined,
    };
  }
  private reason(
    email: string,
    purpose: string,
    topic: string,
    sender: Sender,
    opts?: { step?: number; sourceTable?: string; parentCampaign?: string; proof?: boolean },
  ) {
    const mode = this.mode();
    if (mode === "off") return "当前环境已关闭邮件外发（MAIL_OUTBOUND_MODE=off）";
    // P0-01: enforce sandbox on ALL sends, including proof emails.
    if (mode === "sandbox" && !this.isAllowedInSandbox(email)) {
      return "沙盒模式仅允许内部白名单地址（MAIL_OUTBOUND_MODE=sandbox）";
    }
    const list = this.query<{ topic: string; allowed: number }>(
      "SELECT topic,allowed FROM mail_permissions WHERE email=? AND topic IN ('*',?)",
      email,
      topic,
    );
    if (list.some((p) => !p.allowed)) return "已退订或禁止发送";
    if (
      purpose === "outreach" &&
      !opts?.proof &&
      ((opts?.step ?? 1) > 1 || !!opts?.parentCampaign) &&
      this.hasPriorReply(email, opts?.sourceTable ?? "", opts?.parentCampaign)
    ) {
      return "客户已回复，自动停止后续跟进";
    }
    // Smartlead identifies a lead by remote campaign and address. Avoid
    // attributing a delayed event to a second import of the same lead.
    // P1-11: exclude both failed and skipped (LeadSkipped) rows.
    if (
      sender.channel === "smartlead" &&
      !opts?.proof &&
      this.query(
        `SELECT 1 FROM mail_deliveries d
        JOIN mail_campaigns c ON d.campaign_id=c.id WHERE d.email=? AND c.channel='smartlead'
        AND c.remote=? AND d.claimed IS NOT NULL AND d.state NOT IN ('failed','skipped') LIMIT 1`,
        email,
        sender.campaign,
      ).length
    )
      return "已向此 Smartlead 活动提交过该地址";
    // P0-R5-01: never let a proof import collide with an active/confirmed formal delivery on the same Smartlead campaign + email.
    if (
      sender.channel === "smartlead" &&
      opts?.proof &&
      this.query(
        `SELECT 1 FROM mail_deliveries d
        JOIN mail_campaigns c ON d.campaign_id=c.id WHERE d.email=? AND c.channel='smartlead'
        AND c.remote=? AND c.proof=0 AND d.claimed IS NOT NULL AND d.state NOT IN ('failed','skipped') LIMIT 1`,
        email,
        sender.campaign,
      ).length
    )
      return "该测试地址已存在于此 Smartlead 活动的正式投递记录中，请使用独立测试邮箱试发";
    if (purpose === "newsletter" && !list.some((p) => p.topic === topic && p.allowed)) return "缺少该主题的订阅授权";
    return "";
  }
  private permission(email: string, topic: string, allow: boolean, evidence: string, restore = false) {
    check(
      emailPattern.test(email) && topic && evidence && !(allow && topic === "*" && !restore),
      "请提供有效邮箱、订阅主题和许可来源",
    );
    if (allow) {
      const denied = this.query<{ topic: string }>(
        "SELECT topic FROM mail_permissions WHERE email=? AND topic IN ('*',?) AND allowed=0",
        email,
        topic,
      );
      if (!restore && denied.length) return false;
      if (restore) {
        check(
          denied.some((r) => r.topic === topic) && !denied.some((r) => r.topic !== topic),
          "请核对停发范围和重新授权凭据",
        );
        // Consult immutable history, even if a later manual block changed the current reason.
        check(
          !this.query(
            "SELECT 1 FROM mail_permission_log WHERE email=? AND topic='*' AND allowed=0 AND evidence IN ('bounce','complaint') LIMIT 1",
            email,
          ).length,
          "退信或投诉地址不可解除停发",
        );
      }
    }
    const at = this.now();
    this.query("INSERT INTO mail_permission_log VALUES(?,?,?,?,?)", email, topic, +allow, evidence, at);
    if (allow && topic === "*") this.query("DELETE FROM mail_permissions WHERE email=? AND topic='*'", email);
    else this.query("INSERT OR REPLACE INTO mail_permissions VALUES(?,?,?,?,?)", email, topic, +allow, evidence, at);
    return true;
  }
  // P0-06: require a successfully delivered proof within 24h bound to sender, revision, purpose, topic, and exact contentHash.
  private findValidNewsletterProof(senderId: string, revision: string, topic: string, contentHash: string): string | null {
    if (!contentHash) return null;
    const row = this.query<{ token: string }>(
      `SELECT d.token FROM mail_campaigns c JOIN mail_deliveries d ON d.campaign_id=c.id
      WHERE c.proof=1 AND c.sender=? AND c.revision=? AND c.purpose='newsletter' AND c.topic=?
      AND c.content_hash=? AND c.state='done' AND d.state IN ('accepted','imported')
      AND d.sent IS NOT NULL AND d.sent>?
      AND d.bounced IS NULL AND d.complained IS NULL AND d.blocked IS NULL
      ORDER BY d.sent DESC LIMIT 1`,
      senderId,
      revision,
      topic,
      contentHash,
      this.now() - 86400000,
    )[0];
    return row?.token ?? null;
  }
  private hasValidNewsletterProof(senderId: string, revision: string, topic: string, contentHash: string): boolean {
    return this.findValidNewsletterProof(senderId, revision, topic, contentHash) !== null;
  }
  private isProofTokenStillValid(proofToken: string): boolean {
    return (
      this.query(
        `SELECT 1 FROM mail_campaigns c JOIN mail_deliveries d ON d.campaign_id=c.id
        WHERE d.token=? AND c.proof=1 AND c.state='done' AND d.state IN ('accepted','imported')
        AND d.sent IS NOT NULL AND d.bounced IS NULL AND d.complained IS NULL AND d.blocked IS NULL LIMIT 1`,
        proofToken,
      ).length > 0
    );
  }
  private proofPauseReason(j: { campaign_id: string; proof: number; purpose: string; proof_token: string | null }): string | null {
    if (j.proof || j.purpose !== "newsletter") return null;
    if (j.proof_token) {
      return this.isProofTokenStillValid(j.proof_token)
        ? null
        : "关联的试发校样已失效（退信/投诉/失败），请重新试发后再发送";
    }
    if (this.d.requireChannelGate !== false) {
      const total = this.query<{ n: number }>("SELECT COUNT(*) n FROM mail_deliveries WHERE campaign_id=?", j.campaign_id)[0]?.n ?? 0;
      if (total > 100) {
        return "历史大批量 Newsletter 队列缺少有效试发校样记录，请重新试发并审批";
      }
    }
    return null;
  }
  private async preview(b: CampaignInput): Promise<Preview> {
    const sender = this.sender(text(b.sender))?.s;
    const purpose = b.purpose;
    check(sender && (purpose === "outreach" || purpose === "newsletter") && sender[purpose], "此渠道未启用该用途");
    const proof = b.proof === true;
    // P1-02: Smartlead allows proof ONLY when an explicit internal/allowlisted proofEmail is provided,
    // breaking the Gate 1 webhook verification deadlock without allowing arbitrary proof sends.
    const proofEmail = address(b.proofEmail);
    if (proof && sender.channel === "smartlead") {
      check(
        proofEmail && emailPattern.test(proofEmail) && this.isAllowedInSandbox(proofEmail),
        "Smartlead 试发验活须提供已验证归属或内部白名单测试邮箱",
      );
    }

    const table = text(b.table);
    const step = Math.max(1, Math.min(20, Math.floor(Number(b.step ?? 1) || 1)));
    const rawParent = text(b.parentCampaign);
    if (step > 1 && purpose === "outreach" && !proof) {
      check(rawParent, "Step 2+ 跟进必须绑定有效的父活动");
    }
    const parentCampaign = this.validateParentCampaign(rawParent, table, sender.id);
    let topic = purpose === "newsletter" ? text(b.topic, 100) : "outreach";
    let title = text(b.title);
    let noteSubject = text(b.subject, 250);
    let noteBody = text(b.body, 30000, true);
    let markdown = false;
    let noteId: string | undefined;
    let noteRev: number | undefined;

    if (b.noteId) {
      check(this.d.readNote, "当前环境不支持关联知识库笔记");
      // P0-05: require explicit noteRev and always use authoritative server note body.
      check(typeof b.noteRev === "number" && Number.isInteger(b.noteRev), "关联知识库笔记缺少版本号，请刷新后重试");
      const note = this.d.readNote(text(b.noteId, 100), b.noteRev);
      check(note, "关联的笔记不存在或版本已变化，请刷新后重试");
      const parsed = stripFrontmatter(note.content);
      noteId = note.id;
      noteRev = note.rev;
      noteBody = parsed.body;
      const fallbackTitle = note.path.replace(/\.md$/i, "").split("/").pop() || "Newsletter";
      if (!noteSubject) noteSubject = text(parsed.meta.subject || fallbackTitle, 250);
      if (purpose === "newsletter" && !topic && parsed.meta.topic) topic = text(parsed.meta.topic, 100);
      if (!title) title = text(parsed.meta.subject || fallbackTitle);
      markdown = true;
    }

    check(
      topic && topic !== "*" && (purpose !== "newsletter" || topic !== "outreach") && title,
      "请填写活动名称及订阅主题",
    );

    const emailCol = text(b.emailCol, 100);
    // P0-05: when authoritative readTableRows is wired, formal table campaigns MUST supply rowIds + tableSeq + emailCol.
    let sourceLetters: Letter[] = Array.isArray(b.letters) ? b.letters : [];
    const hasRowIds = Array.isArray(b.rowIds) && b.rowIds.length > 0;
    if (this.d.readTableRows && table && !proof) {
      check(
        hasRowIds && typeof b.tableSeq === "number" && Number.isSafeInteger(b.tableSeq) && emailCol,
        "请刷新表格后重新预览（正式活动须提供权威行 ID、表版本和邮箱列）",
      );
    }
    if (hasRowIds && this.d.readTableRows && table) {
      check(b.rowIds!.length <= 1000, "每次预览 1 至 1000 人");
      check(typeof b.tableSeq === "number" && Number.isSafeInteger(b.tableSeq), "缺少表格版本号，请刷新后重试");
      const authoritative = this.d.readTableRows(
        table,
        b.rowIds!.map((r) => text(r, 100)),
        b.tableSeq,
      );
      check(authoritative, "来源表格已变化或尚未同步，请刷新后重试");
      const subjectCol = text(b.subjectCol, 100);
      const bodyCol = text(b.bodyCol, 100);
      const statusCol = text(b.statusCol, 100);
      const nameCol = text(b.nameCol, 100);
      const companyCol = text(b.companyCol, 100);
      const linkedinCol = text(b.linkedinCol, 100);
      const val = (r: Record<string, unknown>, col: string) => (col ? String(r[col] ?? "").trim() : "");
      sourceLetters = authoritative.rows.map((r) => {
        const fullName = val(r.values, nameCol);
        const parts = fullName.split(/\s+/).filter(Boolean);
        return {
          row: r.id,
          email: val(r.values, emailCol),
          subject: noteId ? noteSubject || val(r.values, subjectCol) : subjectCol ? val(r.values, subjectCol) || noteSubject : noteSubject,
          body: noteId ? noteBody : bodyCol ? val(r.values, bodyCol) || noteBody : noteBody,
          emailStatus: val(r.values, statusCol),
          firstName: parts[0] || undefined,
          lastName: parts.length > 1 ? parts.slice(1).join(" ") : undefined,
          company: val(r.values, companyCol) || undefined,
          linkedin: val(r.values, linkedinCol) || undefined,
        };
      });
    } else if (proof) {
      // P1-03: unify proof content resolution with formal sends (including bound Markdown notes without rowIds).
      const target = sender.channel === "smartlead" ? proofEmail : sender.from;
      const first = sourceLetters[0];
      sourceLetters = [
        {
          email: target,
          subject: noteId ? noteSubject : text(first?.subject, 250) || noteSubject,
          body: noteId ? noteBody : text(first?.body, 30000, true) || noteBody,
          firstName: first?.firstName,
          lastName: first?.lastName,
          company: first?.company,
          linkedin: first?.linkedin,
        },
      ];
    }

    check(Array.isArray(sourceLetters) && sourceLetters.length > 0 && sourceLetters.length <= 1000, "每次预览 1 至 1000 人");
    const start = proof ? this.now() : Number(b.start || this.now());
    check(Number.isSafeInteger(start) && start > 0 && start <= this.now() + 365 * 86400000, "请检查排期");

    const mode = this.mode();
    const gateOn = this.d.requireChannelGate !== false;
    const channelStatus = this.senderStatus(sender);
    const channelReady = !gateOn || channelStatus === "live_ready";
    const breakerTripped = !!sender.pausedReason;
    const warnings: string[] = [];
    const blockedReasons: string[] = [];
    if (mode === "off") blockedReasons.push("当前环境已关闭邮件外发（MAIL_OUTBOUND_MODE=off）");
    if (mode === "sandbox") warnings.push("当前为沙盒模式（MAIL_OUTBOUND_MODE=sandbox），仅内部白名单邮箱可发送");
    if (!proof && !channelReady) blockedReasons.push("发件渠道尚未完成验活，请先测试连接、试发给自己并确认回调正常");
    if (!proof && breakerTripped) blockedReasons.push(`该发件渠道已熔断暂停：${sender.pausedReason}`);

    const plainTextOnly = b.plainTextOnly === true || sender.plainTextOnly === true;
    const renderConfig: FrozenRender = {
      display: sender.display,
      tracking: plainTextOnly ? false : sender.tracking,
      plainTextOnly,
    };

    const review: Review = {
      id: id(),
      expires: this.now() + 900000,
      sender,
      purpose,
      table,
      topic,
      title: proof ? "[TEST] " + title : title,
      proof,
      step,
      parentCampaign: parentCampaign || undefined,
      plainTextOnly,
      tableSeq: typeof b.tableSeq === "number" ? b.tableSeq : undefined,
      emailCol: emailCol || undefined,
      noteId,
      noteRev,
      markdown,
      renderConfig,
      start,
      letters: [],
      excluded: [],
      warnings,
    };
    const seen = new Set<string>();
    let extrapolated = 0;
    for (const row of proof ? sourceLetters.slice(0, 1) : sourceLetters) {
      const email = proof ? (sender.channel === "smartlead" ? proofEmail : sender.from) : address(row?.email);
      const subject = text(row?.subject, 250);
      const content = text(row?.body, 30000, true);
      const body = [content, sender.signature].filter(Boolean).join("\n\n");
      // P1-04: scan final subject AND final body (including appended signature) for unreplaced placeholders.
      const hasUnreplaced = placeholderPattern.test(subject) || placeholderPattern.test(body);
      const reason = !emailPattern.test(email)
        ? "邮箱格式无效"
        : seen.has(email)
          ? "邮箱重复"
          : !subject || !content
            ? "缺少主题或正文"
            : hasUnreplaced
              ? "含未替换占位符，请检查正文或签名"
              : this.reason(email, purpose, topic, sender, {
                  step,
                  sourceTable: table,
                  parentCampaign: parentCampaign || undefined,
                  proof,
                });
      if (reason) {
        review.excluded.push({ email, reason });
        continue;
      }
      // P0-03 & P1-05 & P1-R4-02: thread linkage comes EXCLUSIVELY from server-side prior deliveries — never from client input.
      // Validate Step 2 parent match BEFORE adding email to `seen`, so an unmatched duplicate row cannot block a later matching row.
      const thread =
        !proof && purpose === "outreach" && (step > 1 || parentCampaign)
          ? this.priorThread(email, table, parentCampaign || undefined, sender.id, row.row)
          : null;
      if (!proof && purpose === "outreach" && step > 1 && !thread) {
        review.excluded.push({ email, reason: "未在父活动中找到成功投递记录，无法发起跟进" });
        continue;
      }
      seen.add(email);
      if (!proof && row?.emailStatus?.toLowerCase() === "extrapolated") extrapolated++;
      review.letters.push({
        email,
        subject: proof ? "[TEST] " + subject : subject,
        body,
        row: proof ? "" : text(row.row),
        emailStatus: row.emailStatus,
        firstName: row.firstName,
        lastName: row.lastName,
        company: row.company,
        linkedin: row.linkedin,
        inReplyTo: thread?.inReplyTo,
        threadId: thread?.threadId,
      });
    }
    if (extrapolated > 0) warnings.push(`名单中包含 ${extrapolated} 个推测邮箱（extrapolated），退信风险较高`);

    // P0-06 A: compute deterministic content hash over ALL unique (subject, body) pairs + renderConfig,
    // so a single-letter proof can never unlock a >100 newsletter with mixed/different bodies or changed render mode.
    if (review.letters.length && purpose === "newsletter") {
      const uniqueContents = [
        ...new Set(
          review.letters.map((l) => {
            const baseSubject = proof ? l.subject.replace(/^\[TEST\]\s*/, "") : l.subject;
            return `${baseSubject}\x1f${l.body}`;
          }),
        ),
      ].sort();
      review.contentHash = await sha256Hex(
        `${purpose}\0${topic}\0${noteId ?? ""}\0${noteRev ?? ""}\0${renderConfig.plainTextOnly ? 1 : 0}\0${renderConfig.tracking ? 1 : 0}\0${uniqueContents.join("\x1e")}`,
      );
    }

    const proofRequired =
      gateOn &&
      !proof &&
      purpose === "newsletter" &&
      review.letters.length > 100 &&
      !this.hasValidNewsletterProof(sender.id, sender.revision, topic, review.contentHash ?? "");
    if (proofRequired) blockedReasons.push("超过 100 人的 Newsletter 请先完成 1 次同内容「试发给自己」并成功投递");

    const gates: PreviewGates = {
      mode,
      channelReady,
      channelStatus,
      proofRequired,
      breakerTripped,
      blockedReasons,
    };
    review.gates = gates;

    const snapshot = JSON.stringify(review);
    check(new TextEncoder().encode(snapshot).length <= 1500000, "邮件内容过多，请分批预览");
    this.query("DELETE FROM mail_previews WHERE expires<=?", this.now());
    this.query("INSERT INTO mail_previews VALUES(?,?,?)", review.id, review.expires, snapshot);
    return review;
  }
  private approve(key: string, base: string) {
    if (this.query("SELECT id FROM mail_campaigns WHERE id=?", key).length) return;
    const preview = this.query<{ snapshot: string }>(
      "SELECT snapshot FROM mail_previews WHERE id=? AND expires>?",
      key,
      this.now(),
    )[0];
    check(preview, "预览已过期，请重新预览");
    const r: Review = JSON.parse(preview.snapshot);
    const mode = this.mode();
    check(mode !== "off", "当前环境已关闭邮件外发（MAIL_OUTBOUND_MODE=off）");
    check(this.d.sourceAvailable?.(r.table) !== false, "来源表格已删除或尚未同步，无法发件");
    const currentSender = this.sender(r.sender.id)?.s;
    check(currentSender && currentSender.revision === r.sender.revision && r.letters.length, "配置有变或没有可发送的邮件，请重新预览");

    // P0-01: re-verify sandbox eligibility for every letter at approve() time (including proof sends).
    if (mode === "sandbox") {
      for (const l of r.letters) {
        check(this.isAllowedInSandbox(l.email), "沙盒模式仅允许内部白名单地址（MAIL_OUTBOUND_MODE=sandbox）");
      }
    }

    // P0-05: re-verify authoritative note version and table rows at approve() time.
    if (r.noteId && this.d.readNote) {
      const note = this.d.readNote(r.noteId, r.noteRev);
      check(note, "关联的笔记已变化，请重新预览");
    }
    if (!r.proof && this.d.readTableRows && r.table) {
      const rowIds = r.letters.map((l) => l.row).filter((x): x is string => !!x);
      check(rowIds.length === r.letters.length && r.emailCol, "缺少权威行 ID，请重新预览");
      const current = this.d.readTableRows(r.table, rowIds);
      check(current && current.rows.length === rowIds.length, "来源表格行已删除或变化，请重新预览");
      const byId = new Map(current.rows.map((row) => [row.id, row.values]));
      for (const l of r.letters) {
        const vals = byId.get(l.row!);
        const curEmail = vals ? String(vals[r.emailCol!] ?? "").trim().toLowerCase() : "";
        check(curEmail === l.email.toLowerCase(), "收件人邮箱已在表格中变更，请重新预览");
      }
    }

    const gateOn = this.d.requireChannelGate !== false;
    let proofToken: string | null = null;
    if (!r.proof) {
      check(!currentSender.pausedReason, `该发件渠道已熔断暂停：${currentSender.pausedReason}`);
      check(
        !gateOn || this.senderStatus(currentSender) === "live_ready",
        "发件渠道尚未完成验活，请先测试连接、试发给自己并确认回调正常",
      );
      // P0-06: re-evaluate 24h proof validity fresh at approve time and bind exact proof_token for execution-time re-check.
      if (gateOn && r.purpose === "newsletter" && r.letters.length > 100) {
        proofToken = this.findValidNewsletterProof(currentSender.id, currentSender.revision, r.topic, r.contentHash ?? "");
        check(proofToken, "超过 100 人的 Newsletter 请先完成 1 次同内容「试发给自己」并成功投递");
      }
    }
    check(currentSender.channel === "smartlead" || base.startsWith("https://"), "请配置 HTTPS 公网地址");
    const renderConfigJson = JSON.stringify(
      r.renderConfig ?? {
        display: currentSender.display,
        tracking: r.plainTextOnly ? false : currentSender.tracking,
        plainTextOnly: !!r.plainTextOnly,
      },
    );
    const insert = () => {
      this.query(
        `INSERT INTO mail_campaigns(
          id,title,source_table,sender,revision,channel,purpose,topic,start,approved,state,base,remote,proof,
          step,parent_campaign,note_id,note_rev,plain_text_only,content_hash,render_config,email_col,proof_token
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        key,
        r.title,
        r.table,
        currentSender.id,
        currentSender.revision,
        currentSender.channel,
        r.purpose,
        r.topic,
        r.start,
        this.now(),
        "active",
        base,
        currentSender.campaign,
        r.proof ? 1 : 0,
        r.step ?? 1,
        r.parentCampaign ?? null,
        r.noteId ?? null,
        r.noteRev ?? null,
        r.plainTextOnly ? 1 : 0,
        r.contentHash ?? null,
        renderConfigJson,
        r.emailCol ?? null,
        proofToken,
      );
      for (const l of r.letters) {
        const meta =
          l.firstName || l.lastName || l.company || l.linkedin || r.markdown
            ? JSON.stringify({
                firstName: l.firstName,
                lastName: l.lastName,
                company: l.company,
                linkedin: l.linkedin,
                markdown: r.markdown,
              })
            : null;
        const normThread = l.threadId ? normalizeThreadId(l.threadId, currentSender.channel === "gmail" ? "hex" : "auto") : null;
        this.query(
          `INSERT INTO mail_deliveries(
            token,campaign_id,email,row_id,subject,body,state,due,step,in_reply_to,thread_id,raw_thread_id,meta
          ) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?,?)`,
          id(),
          key,
          l.email,
          l.row ?? "",
          l.subject,
          l.body,
          r.start,
          r.step ?? 1,
          l.inReplyTo ?? null,
          normThread,
          l.threadId ?? null,
          meta,
        );
      }
      this.query("DELETE FROM mail_previews WHERE id=?", key);
    };
    this.atomic(insert);
  }
  reconcileSources() {
    if (!this.d.sourceAvailable) return;
    const sources = this.query<{ source_table: string }>(
      "SELECT DISTINCT source_table FROM mail_campaigns WHERE state='active'",
    );
    for (const { source_table } of sources) if (!this.d.sourceAvailable(source_table)) this.pauseTable(source_table);
  }
  pauseTable(table: string) {
    this.query("UPDATE mail_campaigns SET state='paused' WHERE source_table=? AND state='active'", table);
  }
  private control(key: string, action: string, pauseReason?: string) {
    if (action === "cancel") {
      this.query("UPDATE mail_campaigns SET state='cancelled' WHERE id=? AND state IN ('active','paused')", key);
      this.query("UPDATE mail_deliveries SET state='cancelled' WHERE campaign_id=? AND state='queued'", key);
    } else if (action === "pause") {
      if (pauseReason) {
        this.query(
          "UPDATE mail_campaigns SET state='paused',pause_reason=? WHERE id=? AND state='active'",
          pauseReason,
          key,
        );
      } else {
        this.query("UPDATE mail_campaigns SET state='paused' WHERE id=? AND state='active'", key);
      }
    } else {
      const campaign = this.query<Job & { proof: number }>("SELECT * FROM mail_campaigns WHERE id=? AND state='paused'", key)[0];
      const currentSender = campaign ? this.sender(campaign.sender)?.s : undefined;
      check(
        campaign && currentSender && currentSender.revision === campaign.revision,
        "发件配置已变化，请取消并重新审核",
      );
      check(!currentSender.pausedReason, `该发件渠道已熔断暂停：${currentSender.pausedReason}`);
      if (!campaign.proof && this.d.requireChannelGate !== false) {
        check(
          this.senderStatus(currentSender) === "live_ready",
          "发件渠道尚未完成验活，请先测试连接、试发给自己并确认回调正常",
        );
      }
      check(this.d.sourceAvailable?.(campaign.source_table) !== false, "来源表格已删除或尚未同步，无法发件");
      this.query("UPDATE mail_campaigns SET state='active',pause_reason=NULL WHERE id=?", key);
    }
  }
  activities(table = "") {
    return this.query<Activity>(
      `SELECT c.id,title,purpose,c.proof,c.sender,start,c.state,channel,c.step,c.pause_reason,COUNT(*) total,
      SUM(d.state='queued') pending,SUM(d.state IN ('unknown','failed','skipped')) problems,
      COUNT(d.sent) sent,COUNT(d.delivered) delivered,COUNT(d.opened) opened,
      COUNT(d.clicked) clicked,COUNT(d.replied) replied,
      COUNT(d.bounced) bounced,
      COUNT(d.unsubscribed) unsubscribed,
      COUNT(d.complained) complaints
      FROM mail_campaigns c JOIN mail_deliveries d ON c.id=d.campaign_id
      WHERE (?='' OR c.source_table=?) AND (c.state IN ('active','paused') OR c.id IN
        (SELECT id FROM mail_campaigns WHERE (?='' OR source_table=?) ORDER BY approved DESC LIMIT 50))
      GROUP BY c.id ORDER BY c.approved DESC`,
      table,
      table,
      table,
      table,
    );
  }
  details(key: string) {
    return this.query<Delivery>(
      `SELECT d.email,d.row_id,d.step,c.purpose,d.state,d.sent,d.opened,d.open_count,d.replied,d.auto_replied,
      d.reply_snippet,d.reply_intent,d.clicked,d.click_count,d.delivered,d.blocked,d.bounced,d.complained,d.unsubscribed,
      d.reason,d.subject,d.campaign_id,c.title AS campaign_title,c.channel
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
      WHERE d.campaign_id=? ORDER BY d.rowid`,
      key,
    );
  }
  // P2-01: server-side filtered, counted, and paginated tracking view (no silent 500-row pre-truncation).
  queryTracking(opts: { table?: string; campaignId?: string; filter?: string; limit?: number; offset?: number }) {
    const table = opts.table ?? "";
    const cid = opts.campaignId ?? "";
    const filter = opts.filter ?? "all";
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 200)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const scopeWhere = cid ? "d.campaign_id=?" : "c.proof=0 AND (?='' OR c.source_table=?)";
    const scopeArgs: (string | number | null)[] = cid ? [cid] : [table, table];

    const agg = this.query<{
      all_n: number;
      opened_no_reply: number;
      replied_n: number;
      auto_replied_n: number;
      blocked_n: number;
    }>(
      `SELECT COUNT(*) all_n,
        SUM(CASE WHEN d.opened IS NOT NULL AND d.replied IS NULL AND d.blocked IS NULL THEN 1 ELSE 0 END) opened_no_reply,
        SUM(CASE WHEN d.replied IS NOT NULL THEN 1 ELSE 0 END) replied_n,
        SUM(CASE WHEN d.auto_replied IS NOT NULL AND d.replied IS NULL THEN 1 ELSE 0 END) auto_replied_n,
        SUM(CASE WHEN d.blocked IS NOT NULL OR d.bounced IS NOT NULL OR d.complained IS NOT NULL OR d.unsubscribed IS NOT NULL THEN 1 ELSE 0 END) blocked_n
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
      WHERE ${scopeWhere}`,
      ...scopeArgs,
    )[0];

    let filterClause = "";
    if (filter === "opened_no_reply") filterClause = " AND d.opened IS NOT NULL AND d.replied IS NULL AND d.blocked IS NULL";
    else if (filter === "no_open") filterClause = " AND d.sent IS NOT NULL AND d.opened IS NULL AND d.replied IS NULL AND d.blocked IS NULL";
    else if (filter === "replied") filterClause = " AND d.replied IS NOT NULL";
    else if (filter === "auto_replied") filterClause = " AND d.auto_replied IS NOT NULL AND d.replied IS NULL";
    else if (filter === "blocked") filterClause = " AND (d.blocked IS NOT NULL OR d.bounced IS NOT NULL OR d.complained IS NOT NULL OR d.unsubscribed IS NOT NULL)";

    const total = this.query<{ n: number }>(
      `SELECT COUNT(*) n FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id WHERE ${scopeWhere}${filterClause}`,
      ...scopeArgs,
    )[0]?.n ?? 0;

    const rows = this.query<Delivery>(
      `SELECT d.email,d.row_id,d.step,c.purpose,d.state,d.sent,d.opened,d.open_count,d.replied,d.auto_replied,
      d.reply_snippet,d.reply_intent,d.clicked,d.click_count,d.delivered,d.blocked,d.bounced,d.complained,d.unsubscribed,
      d.reason,d.subject,d.campaign_id,c.title AS campaign_title,c.channel
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
      WHERE ${scopeWhere}${filterClause}
      ORDER BY COALESCE(d.replied,d.opened,d.sent,c.approved) DESC, d.rowid DESC LIMIT ? OFFSET ?`,
      ...scopeArgs,
      limit,
      offset,
    );

    return {
      rows,
      total,
      hasMore: offset + rows.length < total,
      counts: {
        all: agg?.all_n ?? 0,
        openedNoReply: agg?.opened_no_reply ?? 0,
        replied: agg?.replied_n ?? 0,
        autoReplied: agg?.auto_replied_n ?? 0,
        blocked: agg?.blocked_n ?? 0,
      },
    };
  }
  tableTracking(table = "") {
    return this.queryTracking({ table, limit: 500, offset: 0 }).rows;
  }
  async handle(req: Request, base: string) {
    try {
      const url = new URL(req.url);
      if (req.method === "GET") {
        if (url.searchParams.has("id")) return Response.json(this.details(text(url.searchParams.get("id"))));
        if (url.searchParams.get("view") === "tracking") {
          return Response.json(
            this.queryTracking({
              table: text(url.searchParams.get("table")),
              filter: text(url.searchParams.get("filter")) || "all",
              limit: Number(url.searchParams.get("limit")) || 200,
              offset: Number(url.searchParams.get("offset")) || 0,
            }),
          );
        }
        const setup: CampaignSetup = {
          senders: this.query<SenderRow>("SELECT config FROM mail_senders").map((r) =>
            this.decorateSender(JSON.parse(r.config)),
          ),
          apollo: !!this.apolloKey(),
          gmail: this.accounts()
            .filter((a) => a.auth === "google" && this.d.google.has(a.email, "send"))
            .map((a) => a.id),
          campaigns: this.activities(text(url.searchParams.get("table"))),
          callback: base,
          mode: this.mode(),
          allowlist: this.allowlist(),
        };
        return Response.json(setup);
      }
      check(req.method === "POST", "请求无效");
      const bytes = await limitedBody(req, 2000000);
      check(bytes, "请分批操作");
      const b = await new Response(bytes).json<any>().catch(() => null);
      const key = text(b?.id);
      switch (b?.action) {
        case "apollo": {
          if (b.remove === true) this.query("DELETE FROM mail_prospecting WHERE id='apollo'");
          else {
            const password = text(b.password, 2048);
            check(password, "请填写发件密钥");
            const sealed = await this.d.outboundBox?.seal(password);
            check(sealed?.startsWith("g:") && sealed, "请配置 MASTER_KEY");
            this.query("INSERT OR REPLACE INTO mail_prospecting VALUES ('apollo',?)", sealed);
          }
          break;
        }
        case "test_apollo": {
          const secret = (await this.d.outboundBox?.open(this.apolloKey())) ?? "";
          const res = await testApolloConnection(secret, this.d.dispatch);
          return Response.json(res);
        }
        case "configure": {
          const saved = await this.save(b);
          this.d.changed();
          return Response.json({ ok: true, id: saved.id, status: saved.status });
        }
        case "test_sender": {
          const res = await this.testSender(key, base);
          this.d.changed();
          return Response.json(res);
        }
        case "reset_breaker": {
          // P0-07: record monotonic event cursors for BOTH negative events & sent deliveries so same-ms events after reset are always counted.
          const cfg = this.sender(key);
          check(cfg, "发件账户不存在");
          const maxNegSeq =
            this.query<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM mail_neg_events WHERE sender=?", key)[0]
              ?.seq ?? 0;
          const maxSentSeq =
            this.query<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM mail_sent_events WHERE sender=?", key)[0]
              ?.seq ?? 0;
          this.updateSenderConfig(
            key,
            {
              pausedReason: null,
              breakerResetAt: this.now(),
              breakerResetSeq: maxNegSeq,
              breakerResetSentSeq: maxSentSeq,
              breakerResetReason: text(b.reason, 200) || "人工排查后解除熔断",
            },
            cfg.s.revision,
          );
          break;
        }
        case "remove":
          await this.preserveLegacyKey(key);
          this.atomic(() => this.remove(key));
          break;
        case "restore": {
          check(b.confirm === true && !b.emails && text(b.topic, 100) !== "outreach", "请核对停发范围和重新授权凭据");
          this.atomic(() => this.permission(address(b.email), text(b.topic, 100), true, text(b.evidence, 500), true));
          break;
        }
        case "permission": {
          check(
            Array.isArray(b.emails) &&
              b.emails.length <= 1000 &&
              b.emails.length &&
              b.emails.every((e: unknown) => emailPattern.test(address(e))),
            "请检查邮箱列表",
          );
          const topic = text(b.topic, 100);
          check(typeof b.allow === "boolean" && topic !== "outreach", "请提供有效邮箱、订阅主题和许可来源");
          let skipped = 0;
          this.atomic(() => {
            for (const email of new Set(b.emails.map(address)))
              if (!this.permission(String(email), topic, b.allow, text(b.evidence, 500))) skipped++;
          });
          this.d.changed();
          return Response.json({ ok: true, skipped });
        }
        case "preview":
          return Response.json(await this.preview(b));
        case "approve":
          check(b.confirm === true, "请确认发件");
          this.approve(key, base);
          break;
        case "cancel":
        case "pause":
        case "resume":
          this.control(key, b.action);
          break;
        default:
          throw new Invalid("请求无效");
      }
      this.d.changed();
      return Response.json({ ok: true });
    } catch (e) {
      return Response.json(
        { error: e instanceof Invalid ? e.message : "无法处理邮件活动，请检查配置" },
        { status: e instanceof Invalid ? 400 : 500 },
      );
    }
  }

  // P1-12: when outbound mode is 'off', exclude queued deliveries so the DO alarm does not spin every second.
  nextDue() {
    if (this.mode() === "off") {
      return this.query<{ at: number | null }>(`SELECT MIN(at) at FROM (
        SELECT MIN(claimed)+120000 at FROM mail_deliveries WHERE state='sending'
        UNION ALL SELECT MIN(expires) FROM mail_callback_keys
        UNION ALL SELECT MIN(expires) FROM mail_previews)`)[0].at;
    }
    return this.query<{ at: number | null }>(`SELECT MIN(at) at FROM (
      SELECT MIN(due) at FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id WHERE c.state='active' AND d.state='queued'
      UNION ALL SELECT MIN(claimed)+120000 FROM mail_deliveries WHERE state='sending'
      UNION ALL SELECT MIN(expires) FROM mail_callback_keys
      UNION ALL SELECT MIN(expires) FROM mail_previews)`)[0].at;
  }
  private async credentials(value: string) {
    const decoded = await this.d.outboundBox?.open(value);
    if (!decoded) throw new Invalid("密钥不可用");
    return JSON.parse(decoded) as Credentials;
  }
  // Claim immediately before the external side effect. An interrupted or
  // ambiguous send is never automatically retried.
  async tick(limit = 1, canContinue = () => true) {
    const deadline = this.now() + 5000;
    this.query("DELETE FROM mail_callback_keys WHERE expires<=?", this.now());
    this.query("DELETE FROM mail_previews WHERE expires<=?", this.now());
    this.query("DELETE FROM mail_events WHERE received<=?", this.now() - 90 * 86400000);
    this.query("DELETE FROM mail_pending_events WHERE received<=?", this.now() - 3600000);
    this.query("DELETE FROM mail_smartlead_attempts WHERE started<=?", this.now() - 86400000);
    const timedOut = this.query<{ token: string; attempt: number }>(
      "SELECT token,attempt FROM mail_deliveries WHERE state='sending' AND claimed<=?",
      this.now() - 120000,
    );
    if (timedOut.length) {
      this.atomic(() => {
        for (const t of timedOut) {
          this.discardPendingSmartleadEvents(t.token, t.attempt);
          this.query(
            "UPDATE mail_smartlead_attempts SET outcome='unknown' WHERE delivery_token=? AND attempt=?",
            t.token,
            t.attempt,
          );
        }
        this.query(
          `UPDATE mail_campaigns SET state='paused' WHERE state='active' AND id IN
          (SELECT campaign_id FROM mail_deliveries WHERE state='sending' AND claimed<=?)`,
          this.now() - 120000,
        );
        this.query(
          "UPDATE mail_deliveries SET state='unknown',reason=? WHERE state='sending' AND claimed<=?",
          "结果不明，请在服务商处核实，避免重复发送",
          this.now() - 120000,
        );
      });
    }
    if (this.mode() === "off") return;
    const batch = new SmtpBatch();
    try {
      for (let n = 0; n < Math.min(limit, 10) && this.now() < deadline && canContinue(); n++) {
        const job = this.query<Job & { proof: number; meta: string | null; remote?: string }>(
          `SELECT d.*,c.sender,c.topic,c.purpose,c.revision,c.base,c.source_table,c.remote,
          c.parent_campaign,c.plain_text_only,c.note_id,c.note_rev,c.proof,c.render_config,c.email_col,c.proof_token
      FROM mail_deliveries d JOIN mail_campaigns c ON d.campaign_id=c.id
      WHERE d.state='queued' AND c.state='active' AND due<=? ORDER BY due,d.rowid LIMIT 1`,
          this.now(),
        )[0];
        if (!job) break;
        await this.process(job, batch);
      }
    } finally {
      await batch.close();
    }
    this.query(`UPDATE mail_campaigns SET state='done' WHERE state='active' AND NOT EXISTS
      (SELECT 1 FROM mail_deliveries d WHERE d.campaign_id=mail_campaigns.id AND d.state IN ('queued','sending'))`);
  }
  private async process(j: Job & { proof: number; meta: string | null; remote?: string }, batch: SmtpBatch) {
    const cfg = this.sender(j.sender);
    if (!cfg || cfg.s.revision !== j.revision || (!j.proof && cfg.s.pausedReason)) {
      this.control(j.campaign_id, "pause", cfg?.s.pausedReason ?? undefined);
      return;
    }
    const s = cfg.s;
    // P0-04: re-verify Gate 1 live_ready before claiming any formal send (protects legacy/upgraded queues).
    if (!j.proof && this.d.requireChannelGate !== false && this.senderStatus(s) !== "live_ready") {
      this.control(j.campaign_id, "pause", "发件渠道尚未完成验活，请先测试连接、试发给自己并确认回调正常");
      return;
    }
    // P0-06 & P0-R4-02: pause formal Newsletter if bound proof failed/bounced or legacy >100 queue lacks proof_token.
    const earlyProofErr = this.proofPauseReason(j);
    if (earlyProofErr) {
      this.control(j.campaign_id, "pause", earlyProofErr);
      return;
    }
    // P0-07: re-evaluate circuit breaker before claiming the next formal send.
    if (!j.proof) {
      this.checkCircuitBreaker(s.id);
      if (this.sender(s.id)?.s.pausedReason) return;
    }
    let secret: Credentials;
    try {
      secret = await this.credentials(cfg.encrypted);
      if (s.channel === "gmail") secret.password = await this.d.google.token(s.from);
    } catch {
      this.control(j.campaign_id, "pause");
      return;
    }
    if (this.sender(s.id)?.s.revision !== j.revision) return;
    if (this.d.sourceAvailable?.(j.source_table) === false) {
      this.pauseTable(j.source_table);
      return;
    }
    // P0-05: verify authoritative note version and source row still match before claiming (never silently substitute).
    // Legacy queued formal jobs missing required authoritative fields MUST pause for re-preview instead of bypassing checks.
    if (!j.proof && j.note_id && this.d.readNote) {
      if (j.note_rev == null || !this.d.readNote(j.note_id, j.note_rev)) {
        this.control(j.campaign_id, "pause", "关联的知识库笔记已变更或缺少版本号，已暂停队列");
        return;
      }
    }
    if (!j.proof && this.d.readTableRows && j.source_table) {
      if (!j.row_id || !j.email_col) {
        this.control(j.campaign_id, "pause", "历史队列缺少权威来源字段，请重新预览并审批");
        return;
      }
      const current = this.d.readTableRows(j.source_table, [j.row_id]);
      const curRow = current?.rows[0];
      const curEmail = curRow ? String(curRow.values[j.email_col] ?? "").trim().toLowerCase() : "";
      if (!curRow || curEmail !== j.email.toLowerCase()) {
        this.query(
          "UPDATE mail_deliveries SET state='skipped',reason=? WHERE token=? AND state='queued'",
          "来源行已删除或邮箱变更，已跳过发送",
          j.token,
        );
        return;
      }
    }
    const reason = this.reason(j.email, j.purpose, j.topic, s, {
      step: j.step,
      sourceTable: j.source_table,
      parentCampaign: j.parent_campaign ?? undefined,
      proof: !!j.proof,
    });
    if (reason) {
      this.query(
        "UPDATE mail_deliveries SET state='skipped',reason=? WHERE token=? AND state='queued'",
        reason,
        j.token,
      );
      return;
    }
    const now = this.now();
    const recent = this.query<{ n: number; oldest: number }>(
      `SELECT COUNT(*) n,MIN(claimed) oldest FROM mail_deliveries d
      JOIN mail_campaigns c ON c.id=d.campaign_id WHERE c.sender=? AND claimed>?`,
      s.id,
      now - 86400000,
    )[0];
    if (recent.n >= Math.min(s.limit, 10000)) {
      this.query(
        `UPDATE mail_deliveries SET due=? WHERE state='queued' AND due<? AND campaign_id IN
        (SELECT id FROM mail_campaigns WHERE sender=?)`,
        recent.oldest + 86400000,
        recent.oldest + 86400000,
        s.id,
      );
      return;
    }
    // P1-07, P0-R4-01 & P0-R4-02: re-check all safety gates (revision, Gate 1, breaker, proof validity)
    // synchronously inside the SAME atomic transaction that claims the delivery and increments `attempt`.
    const paced = !j.proof && (s.channel === "gmail" || s.channel === "smtp") && (s.intervalSec ?? 0) > 0;
    let claimedAttempt = 0;
    this.atomic(() => {
      const liveCfg = this.sender(s.id);
      if (!liveCfg || liveCfg.s.revision !== j.revision || (!j.proof && liveCfg.s.pausedReason)) {
        this.control(j.campaign_id, "pause", liveCfg?.s.pausedReason ?? undefined);
        return;
      }
      if (!j.proof && this.d.requireChannelGate !== false && this.senderStatus(liveCfg.s) !== "live_ready") {
        this.control(j.campaign_id, "pause", "发件渠道尚未完成验活，请先测试连接、试发给自己并确认回调正常");
        return;
      }
      const liveProofErr = this.proofPauseReason(j);
      if (liveProofErr) {
        this.control(j.campaign_id, "pause", liveProofErr);
        return;
      }
      if (paced) {
        const pace = this.query<{ next_at: number }>("SELECT next_at FROM mail_sender_pace WHERE sender=?", s.id)[0];
        if (pace && pace.next_at > now) {
          this.query(
            `UPDATE mail_deliveries SET due=? WHERE state='queued' AND due<? AND campaign_id IN
            (SELECT id FROM mail_campaigns WHERE sender=?)`,
            pace.next_at,
            pace.next_at,
            s.id,
          );
          return;
        }
      }
      const rows = this.query<{ token: string; attempt: number }>(
        `UPDATE mail_deliveries SET state='sending',claimed=?,attempt=attempt+1 WHERE token=? AND state='queued' AND due<=?
        AND campaign_id IN (SELECT id FROM mail_campaigns WHERE state='active') RETURNING token,attempt`,
        now,
        j.token,
        now,
      );
      if (!rows.length) return;
      claimedAttempt = rows[0].attempt;
      if (s.channel === "smartlead") {
        this.query(
          `INSERT OR REPLACE INTO mail_smartlead_attempts(delivery_token,attempt,sender,revision,remote,email,started,outcome)
           VALUES(?,?,?,?,?,?,?,'sending')`,
          j.token,
          claimedAttempt,
          j.sender,
          j.revision,
          j.remote || s.campaign || "",
          j.email.toLowerCase(),
          now,
        );
      }
      if (paced) {
        const nextAllowed = now + (s.intervalSec ?? 0) * 1000;
        this.query("INSERT OR REPLACE INTO mail_sender_pace(sender,next_at) VALUES(?,?)", s.id, nextAllowed);
        this.query(
          `UPDATE mail_deliveries SET due=? WHERE state='queued' AND due<? AND campaign_id IN
          (SELECT id FROM mail_campaigns WHERE sender=?)`,
          nextAllowed,
          nextAllowed,
          s.id,
        );
      }
    });
    if (!claimedAttempt) return;
    try {
      const meta = j.meta ? (JSON.parse(j.meta) as Record<string, unknown>) : {};
      // P1-08: apply frozen rendering config captured at preview/approval time.
      const frozen = j.render_config ? (JSON.parse(j.render_config) as FrozenRender) : null;
      const renderSender: Sender = frozen
        ? { ...s, display: frozen.display, tracking: frozen.tracking, plainTextOnly: frozen.plainTextOnly }
        : s;
      const result = await deliver(
        renderSender,
        secret,
        {
          ...j,
          purpose: j.purpose,
          plainTextOnly: frozen ? frozen.plainTextOnly : !!j.plain_text_only,
          markdown: !!meta.markdown,
          firstName: typeof meta.firstName === "string" ? meta.firstName : undefined,
          lastName: typeof meta.lastName === "string" ? meta.lastName : undefined,
          company: typeof meta.company === "string" ? meta.company : undefined,
          linkedin: typeof meta.linkedin === "string" ? meta.linkedin : undefined,
          inReplyTo: j.in_reply_to ?? undefined,
          // P1-06: send exact raw Gmail API hex threadId, never decimal-normalized lookup ID.
          threadId: j.raw_thread_id ?? undefined,
        },
        this.d.connect,
        this.d.dispatch,
        batch,
      );
      const normThread = result.threadId
        ? normalizeThreadId(result.threadId, s.channel === "gmail" ? "hex" : "auto")
        : null;
      this.atomic(() => {
        this.query(
          `UPDATE mail_deliveries SET state=?,provider_id=?,thread_id=COALESCE(?,thread_id),
          raw_thread_id=COALESCE(?,raw_thread_id),reason=NULL WHERE token=? AND attempt=?`,
          s.channel === "smartlead" ? "imported" : "accepted",
          result.providerId.toLowerCase(),
          normThread,
          result.threadId ?? null,
          j.token,
          claimedAttempt,
        );
        if (s.channel === "smartlead") {
          this.query(
            "UPDATE mail_smartlead_attempts SET outcome='imported' WHERE delivery_token=? AND attempt=?",
            j.token,
            claimedAttempt,
          );
          this.replayPendingSmartleadEvents(j.token, claimedAttempt);
        } else {
          this.record(j.token, "sent");
        }
      });
      // P0-04: revision-bound proofAt update so a stale proof from an old revision never unlocks a new revision.
      if (j.proof) this.updateSenderConfig(s.id, { proofAt: this.now() }, j.revision);
      // P0-07: re-evaluate circuit breaker after each successful formal submission (handles 19 -> 20 threshold crossing).
      if (!j.proof) this.checkCircuitBreaker(s.id);
    } catch (e) {
      if (e instanceof LeadSkipped) {
        // P0-04 A, P1-11 & P0-R4-01: atomically mark skipped and tombstone stashed webhooks so redelivery cannot leak.
        this.atomic(() => {
          this.query(
            "UPDATE mail_deliveries SET state='skipped',claimed=NULL,reason=? WHERE token=? AND attempt=?",
            e.reasonText,
            j.token,
            claimedAttempt,
          );
          if (s.channel === "smartlead") {
            this.query(
              "UPDATE mail_smartlead_attempts SET outcome='skipped' WHERE delivery_token=? AND attempt=?",
              j.token,
              claimedAttempt,
            );
            this.discardPendingSmartleadEvents(j.token, claimedAttempt);
          }
        });
        return;
      }
      // Only explicit negative acknowledgements are retryable. A network
      // timeout after submission remains ambiguous and must never auto-replay.
      if (e instanceof RetryLater && j.retries < 3) {
        const at = this.now();
        const due = at + e.delay(at, j.retries);
        this.atomic(() => {
          this.query(
            `UPDATE mail_deliveries SET state=CASE WHEN EXISTS
            (SELECT 1 FROM mail_campaigns WHERE id=? AND state='cancelled') THEN 'cancelled' ELSE 'queued' END,
            claimed=NULL,retries=retries+1,due=?,reason=? WHERE token=? AND state='sending' AND attempt=?`,
            j.campaign_id,
            due,
            "服务商暂时拒绝，稍后重试",
            j.token,
            claimedAttempt,
          );
          if (s.channel === "smartlead") {
            this.query(
              "UPDATE mail_smartlead_attempts SET outcome='retry' WHERE delivery_token=? AND attempt=?",
              j.token,
              claimedAttempt,
            );
            this.discardPendingSmartleadEvents(j.token, claimedAttempt);
          }
          this.query(
            `UPDATE mail_deliveries SET due=? WHERE state='queued' AND due<? AND campaign_id IN
            (SELECT id FROM mail_campaigns WHERE sender=?)`,
            due,
            due,
            s.id,
          );
        });
        return;
      }
      const rejected = e instanceof Rejected;
      this.atomic(() => {
        this.query(
          "UPDATE mail_deliveries SET state=?,reason=? WHERE token=? AND attempt=?",
          rejected ? "failed" : "unknown",
          rejected ? "服务商拒绝，请检查发件配置及收件人" : "结果不明，请在服务商处核实，避免重复发送",
          j.token,
          claimedAttempt,
        );
        if (s.channel === "smartlead") {
          this.query(
            "UPDATE mail_smartlead_attempts SET outcome=? WHERE delivery_token=? AND attempt=?",
            rejected ? "failed" : "unknown",
            j.token,
            claimedAttempt,
          );
          this.discardPendingSmartleadEvents(j.token, claimedAttempt);
        }
      });
      if (e instanceof RecipientRejected) {
        const recent = this.query<{ state: string }>(
          `SELECT state FROM mail_deliveries WHERE campaign_id=?
          AND claimed IS NOT NULL ORDER BY claimed DESC,rowid DESC LIMIT 3`,
          j.campaign_id,
        );
        if (recent.length < 3 || recent.some((r) => r.state !== "failed")) return;
      }
      this.control(j.campaign_id, "pause");
    }
  }

  private record(token: string, field: "sent" | "opened" | "clicked" | "delivered" | "replied") {
    const at = this.now();
    if (field === "opened") {
      this.query(
        "UPDATE mail_deliveries SET opened=COALESCE(opened,?),open_count=COALESCE(open_count,0)+1 WHERE token=?",
        at,
        token,
      );
      return;
    }
    if (field === "clicked") {
      this.query(
        "UPDATE mail_deliveries SET clicked=COALESCE(clicked,?),click_count=COALESCE(click_count,0)+1 WHERE token=?",
        at,
        token,
      );
      return;
    }
    this.query(`UPDATE mail_deliveries SET ${field}=COALESCE(${field},?) WHERE token=?`, at, token);
    if (field === "sent") {
      // P0-07: record monotonic sent sequence for formal deliveries so same-ms sends after reset_breaker are never missed.
      const info = this.query<{ sender: string; proof: number }>(
        "SELECT c.sender,c.proof FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id WHERE d.token=? LIMIT 1",
        token,
      )[0];
      if (info && !info.proof && info.sender) {
        this.query("INSERT OR IGNORE INTO mail_sent_events(sender,token,at) VALUES(?,?,?)", info.sender, token, at);
      }
    }
  }
  private classifyReply(text: string): { intent: string; optOut: boolean } {
    // P0-09: guard against negated opt-out phrases like "don't unsubscribe me".
    if (optOutReplyPattern.test(text) && !negatedOptOutPattern.test(text)) {
      return { intent: "拒绝/退订", optOut: true };
    }
    if (meetingReplyPattern.test(text)) return { intent: "正向·待约", optOut: false };
    return { intent: "已回复·待处理", optOut: false };
  }
  // P0-09: strict 3-way DSN classification (permanent_bounce | non_permanent_dsn | not_dsn).
  // Recipient-only RFC 3463 permanent failure codes (5.1.1/2/3/6/10, 5.2.1, 5.4.4) — explicitly excluding sender errors (5.1.7/5.1.8) & policy rejects (5.7.x).
  dsnBounce(m: ParsedMail, accountId?: string): "permanent_bounce" | "non_permanent_dsn" | "not_dsn" {
    const from = m.from?.email?.toLowerCase() ?? "";
    const isMailerDaemon =
      /mailer-daemon|postmaster/i.test(from) ||
      /delivery status notification|undeliverable|mail delivery subsystem|退信通知/i.test(m.subject);
    const hasStructuredDsn = !!(m.dsn && (m.dsn.action || m.dsn.status || m.dsn.finalRecipient || m.dsn.recipients?.length));
    if (!hasStructuredDsn && !isMailerDaemon) return "not_dsn";

    const recipientPermanentStatus = /^5\.(?:1\.(?:1|2|3|6|10)|2\.1|4\.4)\b/;
    const statusStr = m.dsn?.status ?? "";
    const diagStr = `${statusStr} ${m.dsn?.diagnosticCode ?? ""} ${m.text}`;
    let hardRecipients: Set<string> | null = null;
    if (m.dsn?.recipients?.length) {
      const matchedRecips = new Set<string>();
      for (const rec of m.dsn.recipients) {
        const rs = rec.status ?? "";
        const rd = `${rs} ${rec.diagnosticCode ?? ""}`;
        if (/\b5\.7\.\d+\b/.test(rs || rd)) continue;
        if ((rec.action === "failed" || !rec.action) && recipientPermanentStatus.test(rs)) {
          if (rec.finalRecipient) matchedRecips.add(rec.finalRecipient.toLowerCase());
          else matchedRecips.add("*");
        }
      }
      if (!matchedRecips.size) return "non_permanent_dsn";
      hardRecipients = matchedRecips;
    } else {
      // Reject policy/auth (5.7.x) and sender-side (5.1.7/5.1.8) errors from being misclassified as permanent invalid recipient addresses.
      if (/\b5\.(?:7\.\d+|1\.[78])\b/.test(statusStr || diagStr)) return "non_permanent_dsn";
      const isHardRecipientFailure = hasStructuredDsn
        ? (m.dsn!.action === "failed" || !m.dsn!.action) && recipientPermanentStatus.test(statusStr)
        : /\b5\.1\.(?:1|2|3|6|10)\b|\b550[\s-]5\.1\.(?:1|2|3|6|10)\b/i.test(diagStr) ||
          (/mailer-daemon|postmaster/i.test(from) &&
            /\b550\b.*(?:user unknown|does not exist|no such user|address not found|unknown user|mailbox unavailable)/i.test(
              diagStr,
            ));
      if (!isHardRecipientFailure) return "non_permanent_dsn";
    }

    // P0-09 A: exact 128-bit token / Message-ID correlates across SES and standalone SMTP channels whose replies/DSNs land in connected mailboxes.
    const accountClause = accountId ? "(c.sender=? OR c.channel IN ('ses','smtp')) AND " : "";
    const accountArgs = accountId ? [accountId] : [];
    const lookup = `SELECT d.email,d.token,c.topic,c.purpose,c.proof,c.revision,c.sender,c.remote,c.id AS campaign_id
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id WHERE ${accountClause}d.claimed IS NOT NULL AND `;

    let receipt: Receipt | undefined;
    const headerMsgIds = [
      m.dsn?.originalMessageId,
      m.inReplyTo,
      ...m.references,
      ...((m.text.match(/(?:Original-Message-ID|Message-ID):\s*<[^>]+>/gi) ?? []).map((x) =>
        x.replace(/^[^<]+/, "").trim(),
      )),
    ];
    for (const ref of headerMsgIds) {
      if (!ref) continue;
      const part = ref.startsWith("<") ? ref.slice(1).split("@")[0].toLowerCase() : ref.toLowerCase();
      if (!part) continue;
      receipt = this.query<Receipt>(
        lookup + "(d.token=? OR d.provider_id=?) ORDER BY d.claimed DESC LIMIT 1",
        ...accountArgs,
        part,
        part,
      )[0];
      if (receipt) break;
    }
    if (!receipt && hasStructuredDsn) {
      for (const u of m.text.match(uuidPattern) ?? []) {
        const part = u.toLowerCase();
        receipt = this.query<Receipt>(lookup + "d.token=? ORDER BY d.claimed DESC LIMIT 1", ...accountArgs, part)[0];
        if (receipt) break;
      }
    }
    if (!receipt) return "non_permanent_dsn";
    // Cross-check Final-Recipient when present so a forwarded/multi-recipient DSN can never block an unrelated contact.
    const targetEmail = receipt.email.toLowerCase();
    if (hardRecipients) {
      if (!hardRecipients.has("*") && !hardRecipients.has(targetEmail)) return "non_permanent_dsn";
    } else if (m.dsn?.finalRecipient && m.dsn.finalRecipient.toLowerCase() !== targetEmail) {
      return "non_permanent_dsn";
    }
    this.atomic(() => this.block(receipt!, "bounce"));
    return "permanent_bounce";
  }
  reply(m: ParsedMail, thrid?: string | null, accountId?: string) {
    if (this.dsnBounce(m, accountId) !== "not_dsn") return;
    if (!m.from) return;
    // P0-09 A: exact 128-bit token match supports SES & standalone SMTP replies arriving at the user's connected mailbox,
    // while keeping Gmail-to-Gmail accounts isolated.
    const tokenAccountClause = accountId ? "(c.sender=? OR c.channel IN ('ses','smtp')) AND " : "";
    const tokenAccountArgs = accountId ? [accountId] : [];
    const tokenLookup = `SELECT d.email,d.token,c.topic,c.purpose,c.proof,c.revision,c.sender,c.remote,c.id AS campaign_id
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id WHERE ${tokenAccountClause}d.claimed IS NOT NULL AND `;
    let matched: Receipt | undefined;
    for (const ref of [m.inReplyTo, ...m.references.slice(-10).reverse()]) {
      if (!ref) continue;
      const part = ref.slice(1).split("@")[0].toLowerCase();
      if (!part) continue;
      // Exact 128-bit token matches even if the prospect replied via an alias or forwarded to a colleague.
      matched = this.query<Receipt>(
        tokenLookup + "(d.token=? OR (d.email=? AND d.provider_id=?)) ORDER BY d.claimed DESC LIMIT 1",
        ...tokenAccountArgs,
        part,
        m.from.email.toLowerCase(),
        part,
      )[0];
      if (matched) break;
    }
    if (!matched && thrid) {
      // P1-06: normalize inbound thread ID once, verify email uniqueness across the ENTIRE account+thread (DISTINCT ... LIMIT 2),
      // and only attribute when exactly one unique recipient email ever participated in that thread.
      const rawT = thrid.trim().toLowerCase();
      const normThread = /[a-f]/.test(rawT) ? normalizeThreadId(rawT, "hex") : normalizeThreadId(rawT, "dec");
      if (normThread) {
        const threadAccountClause = accountId ? "c.sender=? AND " : "";
        const threadAccountArgs = accountId ? [accountId] : [];
        const distinctEmails = this.query<{ email: string }>(
          `SELECT DISTINCT lower(d.email) AS email
          FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
          WHERE ${threadAccountClause}d.claimed IS NOT NULL AND d.thread_id=? LIMIT 2`,
          ...threadAccountArgs,
          normThread,
        );
        if (distinctEmails.length === 1) {
          matched = this.query<Receipt>(
            `SELECT d.email,d.token,c.topic,c.purpose,c.proof,c.revision,c.sender,c.remote,c.id AS campaign_id
            FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
            WHERE ${threadAccountClause}d.claimed IS NOT NULL AND d.thread_id=? ORDER BY d.claimed DESC LIMIT 1`,
            ...threadAccountArgs,
            normThread,
          )[0];
        }
      }
    }
    if (!matched) return;
    const snippet = m.text.replace(/\s+/g, " ").trim().slice(0, 240) || null;
    if (m.auto) {
      this.query(
        "UPDATE mail_deliveries SET auto_replied=COALESCE(auto_replied,?),reply_snippet=COALESCE(reply_snippet,?) WHERE token=?",
        this.now(),
        snippet,
        matched.token,
      );
      return;
    }
    const { intent, optOut } = this.classifyReply(m.text);
    this.atomic(() => {
      this.record(matched!.token, "replied");
      this.query(
        "UPDATE mail_deliveries SET reply_from=COALESCE(reply_from,?),reply_snippet=COALESCE(reply_snippet,?),reply_intent=COALESCE(reply_intent,?) WHERE token=?",
        m.from!.email.toLowerCase(),
        snippet,
        intent,
        matched!.token,
      );
      // P0-09: explicit human opt-out reply enforces global suppression (topic='*') across outreach AND newsletter.
      if (optOut && !matched!.proof) {
        this.block(matched!, "unsubscribe", true);
      }
    });
  }
  // P0-07: use monotonic cursors for BOTH sent deliveries (`mail_sent_events.seq`) and negative events (`mail_neg_events.seq`)
  // so even same-millisecond sends or complaints immediately after `reset_breaker` are counted accurately.
  private checkCircuitBreaker(senderId: string) {
    if (!senderId) return;
    const cfg = this.sender(senderId);
    if (!cfg || cfg.s.pausedReason) return;
    const since24h = this.now() - 86400000;
    const resetNegSeq = cfg.s.breakerResetSeq ?? 0;
    const resetSentSeq = cfg.s.breakerResetSentSeq ?? 0;
    const sentStats = this.query<{ total: number }>(
      "SELECT COUNT(*) total FROM mail_sent_events WHERE sender=? AND at>? AND seq>?",
      senderId,
      since24h,
      resetSentSeq,
    )[0];
    const negStats = this.query<{ bounces: number; complaints: number }>(
      `SELECT
        SUM(CASE WHEN kind='bounce' THEN 1 ELSE 0 END) bounces,
        SUM(CASE WHEN kind='complaint' THEN 1 ELSE 0 END) complaints
      FROM mail_neg_events WHERE sender=? AND at>? AND seq>?`,
      senderId,
      since24h,
      resetNegSeq,
    )[0];
    const total = sentStats?.total ?? 0;
    const bounces = negStats?.bounces ?? 0;
    const complaints = negStats?.complaints ?? 0;
    let reason = "";
    if (complaints >= 1) {
      reason = `收到垃圾邮件投诉（${complaints} 起），已自动熔断暂停`;
    } else if (total >= 20 && bounces / total > 0.03) {
      reason = `24 小时硬退信率达 ${Math.round((bounces / total) * 100)}%（${bounces}/${total}），超过 3% 安全线已自动熔断`;
    }
    if (!reason) return;
    this.updateSenderConfig(senderId, { pausedReason: reason }, cfg.s.revision);
    this.query(
      "UPDATE mail_campaigns SET state='paused',pause_reason=? WHERE sender=? AND state='active'",
      reason,
      senderId,
    );
    this.d.notify?.("邮件活动已自动熔断暂停", reason, "");
  }
  private block(r: Receipt, kind: "bounce" | "complaint" | "unsubscribe", globalOptOut = false) {
    const topic = kind === "unsubscribe" && !globalOptOut && r.purpose === "newsletter" ? r.topic : "*";
    // A link from an older message must work again after explicit re-consent.
    if (kind === "unsubscribe" && r.proof) return;
    const previous = this.query<{ evidence: string }>(
      "SELECT evidence FROM mail_permissions WHERE email=? AND topic=? AND allowed=0",
      r.email,
      topic,
    )[0];
    if (previous?.evidence !== kind) this.permission(r.email, topic, false, kind);
    const at = this.now();
    // P0-07: store bounce, complaint, and unsubscribe as independent idempotent facts;
    // keep `blocked` aligned to highest severity (complaint > bounce > unsubscribe).
    if (kind === "complaint") {
      this.query(
        "UPDATE mail_deliveries SET complained=COALESCE(complained,?),blocked='complaint' WHERE token=?",
        at,
        r.token,
      );
      if (!r.proof && r.sender) {
        this.query(
          "INSERT OR IGNORE INTO mail_neg_events(sender,token,kind,at) VALUES(?,?,?,?)",
          r.sender,
          r.token,
          "complaint",
          at,
        );
      }
    } else if (kind === "bounce") {
      this.query(
        "UPDATE mail_deliveries SET bounced=COALESCE(bounced,?),blocked=CASE WHEN blocked='complaint' THEN 'complaint' ELSE 'bounce' END WHERE token=?",
        at,
        r.token,
      );
      if (!r.proof && r.sender) {
        this.query(
          "INSERT OR IGNORE INTO mail_neg_events(sender,token,kind,at) VALUES(?,?,?,?)",
          r.sender,
          r.token,
          "bounce",
          at,
        );
      }
    } else {
      this.query(
        "UPDATE mail_deliveries SET unsubscribed=COALESCE(unsubscribed,?),blocked=COALESCE(blocked,'unsubscribe') WHERE token=?",
        at,
        r.token,
      );
    }
    if ((kind === "bounce" || kind === "complaint") && !r.proof && r.sender) {
      this.checkCircuitBreaker(r.sender);
    }
  }
  private applyProviderEvent(r: Receipt, key: string, event: any, e: any, type: string, eventId: string | null): boolean {
    const smart = key === "smartlead";
    // P1-R5-01: only supported events that actually execute a business action may be marked 'applied' and unlock webhookAt.
    // Unsupported types (e.g. CAMPAIGN_COMPLETED) or explicitly skipped branches (proof unsubscribe, transient SES bounce)
    // are recorded as 'ignored' so they never unlock Gate 1.
    const actionable = smart
      ? type === "FIRST_EMAIL_SENT" ||
        type === "EMAIL_SENT" ||
        type === "EMAIL_OPEN" ||
        type === "EMAIL_LINK_CLICK" ||
        type === "EMAIL_REPLY" ||
        type === "EMAIL_BOUNCE" ||
        (type === "LEAD_UNSUBSCRIBED" && !r.proof)
      : type === "Send" ||
        type === "Delivery" ||
        type === "Open" ||
        type === "Click" ||
        type === "Complaint" ||
        (type === "Bounce" && e.bounce?.bounceType === "Permanent");
    let applied = false;
    this.atomic(() => {
      if (typeof eventId === "string" && eventId) {
        const inserted = this.query(
          "INSERT OR IGNORE INTO mail_events(channel,event_id,token,kind,received,status) VALUES(?,?,?,?,?,?) RETURNING token",
          key,
          eventId,
          r.token,
          type,
          this.now(),
          actionable ? "applied" : "ignored",
        );
        if (!inserted.length) return;
      }
      if (!actionable) return;
      switch (type) {
        case "FIRST_EMAIL_SENT":
        case "EMAIL_SENT":
        case "Send":
          this.record(r.token, "sent");
          if (smart && !r.proof && r.sender) this.checkCircuitBreaker(r.sender);
          applied = true;
          break;
        case "Delivery":
          this.record(r.token, "delivered");
          applied = true;
          break;
        case "EMAIL_OPEN":
        case "Open":
          this.record(r.token, "opened");
          applied = true;
          break;
        case "EMAIL_LINK_CLICK":
        case "Click":
          this.record(r.token, "clicked");
          applied = true;
          break;
        case "EMAIL_REPLY": {
          this.record(r.token, "replied");
          const snippetRaw = String(e.reply_message?.text ?? e.preview_text ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
          const { intent, optOut } = this.classifyReply(snippetRaw);
          this.query(
            "UPDATE mail_deliveries SET reply_snippet=COALESCE(reply_snippet,?),reply_intent=COALESCE(reply_intent,?) WHERE token=?",
            snippetRaw || null,
            intent,
            r.token,
          );
          if (optOut && !r.proof) this.block(r, "unsubscribe", true);
          applied = true;
          break;
        }
        case "LEAD_UNSUBSCRIBED":
          this.block(r, "unsubscribe");
          applied = true;
          break;
        case "Complaint":
          this.block(r, "complaint");
          applied = true;
          break;
        case "EMAIL_BOUNCE":
          this.block(r, "bounce");
          applied = true;
          break;
        case "Bounce":
          this.block(r, "bounce");
          applied = true;
          break;
      }
    });
    return applied;
  }
  // P0-R4-01: tombstone discarded early Smartlead events in mail_events so redelivery cannot bind to a later import/retry.
  private discardPendingSmartleadEvents(deliveryToken: string, attempt: number) {
    const pending = this.query<{ event_id: string; payload: string }>(
      "SELECT event_id,payload FROM mail_pending_events WHERE delivery_token=? AND attempt=?",
      deliveryToken,
      attempt,
    );
    const now = this.now();
    for (const item of pending) {
      let eventId: string | null = item.event_id.startsWith("early:") ? null : item.event_id;
      let type = "DISCARDED";
      try {
        const parsed = JSON.parse(item.payload) as { event?: any; eventId?: string | null };
        if (typeof parsed.eventId === "string" && parsed.eventId) eventId = parsed.eventId;
        if (parsed.event?.event_type) type = String(parsed.event.event_type);
      } catch {
        /* ignore malformed payload */
      }
      if (eventId) {
        this.query(
          "INSERT OR IGNORE INTO mail_events(channel,event_id,token,kind,received,status) VALUES('smartlead',?,?,?,?,'discarded')",
          eventId,
          deliveryToken,
          type,
          now,
        );
      }
    }
    this.query("DELETE FROM mail_pending_events WHERE delivery_token=? AND attempt=?", deliveryToken, attempt);
  }
  // P0-04 A, P1-11 & P0-R4-01: replay verified early Smartlead callbacks bound strictly to (delivery_token, attempt).
  private replayPendingSmartleadEvents(deliveryToken: string, attempt: number) {
    const pending = this.query<{ event_id: string; payload: string }>(
      "SELECT event_id,payload FROM mail_pending_events WHERE delivery_token=? AND attempt=? ORDER BY received,rowid",
      deliveryToken,
      attempt,
    );
    if (!pending.length) return;
    const r = this.query<Receipt>(
      `SELECT d.email,d.token,d.attempt,c.topic,c.purpose,c.proof,c.revision,c.sender,c.remote,c.id AS campaign_id
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id WHERE d.token=? AND d.attempt=? AND d.state='imported' LIMIT 1`,
      deliveryToken,
      attempt,
    )[0];
    if (!r) return;
    let anyApplied = false;
    for (const item of pending) {
      try {
        const parsed = JSON.parse(item.payload) as { event: any; eventId: string | null };
        const type = String(parsed.event?.event_type ?? "");
        if (this.applyProviderEvent(r, "smartlead", parsed.event, parsed.event, type, parsed.eventId)) {
          anyApplied = true;
        }
      } catch {
        /* ignore malformed stashed event */
      }
    }
    if (anyApplied) {
      const active = this.sender(r.sender);
      if (active && active.s.revision === r.revision && !active.s.webhookAt) {
        this.updateSenderConfig(active.s.id, { webhookAt: this.now() }, r.revision);
      }
    }
    this.query("DELETE FROM mail_pending_events WHERE delivery_token=? AND attempt=?", deliveryToken, attempt);
  }
  async callback(req: Request, action: string, key: string) {
    const missing = () => new Response(null, { status: 404 });
    const lookup = `SELECT d.email,d.token,d.attempt,c.topic,c.purpose,c.proof,c.revision,c.sender,c.remote,c.id AS campaign_id FROM mail_deliveries d JOIN mail_campaigns c
      ON c.id=d.campaign_id WHERE claimed IS NOT NULL AND `;
    if (action === "open" || action === "unsubscribe") {
      const r = this.query<Receipt>(lookup + "token=?", key)[0];
      if (!r) return missing();
      const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
      if (action === "open") {
        this.record(key, "opened");
        return new Response(
          Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="), (x) => x.charCodeAt(0)),
          { headers: { ...headers, "Content-Type": "image/gif" } },
        );
      }
      if (req.method === "GET")
        return new Response(
          '<meta charset="utf-8"><form method="post"><button>确认退订 / Unsubscribe</button></form>',
          {
            headers: {
              ...headers,
              "Content-Type": "text/html; charset=utf-8",
              "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
            },
          },
        );
      if (r.proof) return new Response("试发邮件，未变更订阅 / Test message. Subscriptions unchanged.", { headers });
      this.atomic(() => this.block(r, "unsubscribe"));
      return new Response("已退订 / Unsubscribed", { headers });
    }
    if (req.method !== "POST" || !["ses", "smartlead"].includes(key)) return missing();
    const smart = key === "smartlead";
    // P1-R7-01: snapshot the highest monotonic attempt ID synchronously BEFORE `await req.text()`,
    // so a delayed request body can never re-bind to a newer attempt started while the body was being read
    // (even within the same millisecond/second).
    const maxAttemptIdAtArrival = smart
      ? (this.query<{ m: number | null }>("SELECT MAX(id) m FROM mail_smartlead_attempts")[0]?.m ?? 0)
      : 0;
    const raw = await req.text();
    // Decode only to locate candidate identity before verification. No mutations until verified.
    const event = JSON.parse(raw);
    const e = smart ? event : (event.detail ?? event);
    const type = String(smart ? e.event_type : e.eventType);
    const smartEmail = smart
      ? String(e.sl_lead_email ?? e.to_email ?? e.lead_email ?? e.lead_data?.email ?? "").toLowerCase()
      : "";
    // P0-R6-01, P0-R7-01 & P1-R7-01: capture candidate identity at arrival BEFORE awaiting any earlier
    // same-webhook-id request, bounded to attempts that already existed when the request entered callback().
    const candidate = smart
      ? this.lookupSmartleadCandidate(String(e.campaign_id), smartEmail, lookup, maxAttemptIdAtArrival)
      : this.query<Receipt>(lookup + "c.channel='ses' AND d.token=?", String(e.mail?.tags?.ardelva?.[0]))[0];
    if (!candidate) return missing();
    const headerEventId = smart ? req.headers.get("webhook-id") : null;
    if (headerEventId) {
      const chainKey = `${key}:${headerEventId}`;
      const prev = this.webhookChains.get(chainKey);
      const task = prev
        ? prev.catch(() => undefined).then(() => this.handleEventCallback(req, key, raw, event, e, type, smartEmail, candidate))
        : this.handleEventCallback(req, key, raw, event, e, type, smartEmail, candidate);
      this.webhookChains.set(chainKey, task);
      try {
        return await task;
      } finally {
        if (this.webhookChains.get(chainKey) === task) this.webhookChains.delete(chainKey);
      }
    }
    return this.handleEventCallback(req, key, raw, event, e, type, smartEmail, candidate);
  }
  // P0-R5-01, P0-R6-01, P0-R7-01 & P1-R7-01:
  // Tier 1: formal deliveries (c.proof=0) ALWAYS take priority over proofs so real opt-outs/bounces are never hijacked.
  // Tier 2: for proofs, pick the MOST RECENT attempt (whether imported, sending, skipped, retry, failed, or unknown)
  //         that already existed at `maxAttemptIdAtArrival`, so an older imported proof (same or prior revision)
  //         can never shadow a newer skipped/failed attempt.
  private lookupSmartleadCandidate(
    remote: string,
    smartEmail: string,
    lookup: string,
    maxAttemptIdAtArrival: number,
  ): Receipt | undefined {
    const formal = this.query<Receipt>(
      lookup +
        `c.channel='smartlead' AND c.remote=? AND d.email=? AND c.proof=0 AND d.state IN ('imported','sending')
        AND NOT EXISTS (
          SELECT 1 FROM mail_smartlead_attempts a
          WHERE a.delivery_token=d.token AND a.attempt=d.attempt AND a.id>?
        )
        ORDER BY CASE WHEN d.state='imported' THEN 0 ELSE 1 END, claimed DESC, d.rowid DESC LIMIT 1`,
      remote,
      smartEmail,
      maxAttemptIdAtArrival,
    )[0];
    if (formal) return formal;

    const latestAttempt = this.query<Receipt & { started: number }>(
      `SELECT d.email,a.delivery_token AS token,a.attempt,c.topic,c.purpose,c.proof,a.revision,a.sender,a.remote,c.id AS campaign_id,a.started
       FROM mail_smartlead_attempts a
       JOIN mail_deliveries d ON d.token=a.delivery_token
       JOIN mail_campaigns c ON c.id=d.campaign_id
       WHERE a.remote=? AND a.email=? AND a.id<=?
       ORDER BY a.started DESC, a.id DESC LIMIT 1`,
      remote,
      smartEmail,
      maxAttemptIdAtArrival,
    )[0];

    const activeProof = this.query<Receipt & { claimed: number }>(
      `SELECT d.email,d.token,d.attempt,c.topic,c.purpose,c.proof,c.revision,c.sender,c.remote,c.id AS campaign_id,d.claimed
       FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
       WHERE d.claimed IS NOT NULL AND c.channel='smartlead' AND c.remote=? AND d.email=?
       AND c.proof=1 AND d.state IN ('imported','sending')
       AND NOT EXISTS (
         SELECT 1 FROM mail_smartlead_attempts a
         WHERE a.delivery_token=d.token AND a.attempt=d.attempt AND a.id>?
       )
       ORDER BY d.claimed DESC, d.rowid DESC LIMIT 1`,
      remote,
      smartEmail,
      maxAttemptIdAtArrival,
    )[0];

    if (latestAttempt && activeProof) {
      return latestAttempt.started >= activeProof.claimed ? latestAttempt : activeProof;
    }
    return latestAttempt ?? activeProof;
  }
  private async handleEventCallback(
    req: Request,
    key: string,
    raw: string,
    event: any,
    e: any,
    type: string,
    smartEmail: string,
    r: Receipt,
  ) {
    const missing = () => new Response(null, { status: 404 });
    const smart = key === "smartlead";
    // P0-08: strictly verify against the receipt's OWN revision key ONLY.
    // Never accept a different campaign/revision's key and never fall back to a default sender ID.
    const active = this.sender(r.sender);
    const hook = this.query<{ sealed: string; campaign_remote: string | null }>(
      "SELECT sealed,campaign_remote FROM mail_callback_keys WHERE revision=? AND channel=? AND (expires IS NULL OR expires>?)",
      r.revision,
      key,
      this.now(),
    )[0];
    if (smart && hook?.campaign_remote && r.remote && hook.campaign_remote !== r.remote) return missing();
    const webhook = hook
      ? await this.d.outboundBox?.open(hook.sealed)
      : active && active.s.revision === r.revision
        ? (await this.credentials(active.encrypted)).webhook
        : "";
    const verified =
      !!webhook &&
      (smart
        ? await verifySmartlead(req.headers, raw, webhook, this.now())
        : await verifySes(req.headers.get("x-ardelva-event-key"), webhook));
    if (!verified) return missing();
    if (
      !["Complaint", "Bounce", "LEAD_UNSUBSCRIBED", "EMAIL_BOUNCE"].includes(type) &&
      !this.eventRate.take(key, this.now())
    )
      return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
    const eventId = smart ? req.headers.get("webhook-id") : typeof event.id === "string" ? event.id : null;
    if (smart) {
      const eventTsSec = Number(req.headers.get("webhook-timestamp") ?? "");
      // P0-04 A, P1-11, P0-R4-01 & P0-R6-01: atomically check tombstones, re-read live (state, attempt)
      // and attempt start causality, then apply/stash/tombstone.
      let statusCode = 204;
      this.atomic(() => {
        if (eventId) {
          const prior = this.query<{ status: string }>(
            "SELECT status FROM mail_events WHERE channel=? AND event_id=? LIMIT 1",
            key,
            eventId,
          )[0];
          if (prior) {
            statusCode = prior.status === "discarded" ? 404 : 204;
            return;
          }
          const stashed = this.query<{ delivery_token: string; attempt: number }>(
            "SELECT delivery_token,attempt FROM mail_pending_events WHERE event_id=? LIMIT 1",
            eventId,
          )[0];
          if (stashed && (stashed.delivery_token !== r.token || stashed.attempt !== (r.attempt ?? 0))) {
            statusCode = 404;
            return;
          }
        }
        const live = this.query<{ state: string; attempt: number }>(
          "SELECT state,attempt FROM mail_deliveries WHERE token=? LIMIT 1",
          r.token,
        )[0];
        const expectedAttempt = r.attempt ?? 0;
        let staleBeforeAttempt = false;
        if (live && live.attempt === expectedAttempt && (live.state === "sending" || live.state === "imported") && Number.isFinite(eventTsSec)) {
          const curAttempt = this.query<{ started: number }>(
            "SELECT started FROM mail_smartlead_attempts WHERE delivery_token=? AND attempt=? LIMIT 1",
            r.token,
            expectedAttempt,
          )[0];
          if (curAttempt && eventTsSec < Math.floor(curAttempt.started / 1000)) {
            const earlierEnded = this.query<{ id: number }>(
              `SELECT id FROM mail_smartlead_attempts
               WHERE remote=? AND email=? AND outcome IN ('skipped','retry','failed','unknown') AND started<? LIMIT 1`,
              r.remote ?? String(e.campaign_id),
              smartEmail,
              curAttempt.started,
            )[0];
            if (earlierEnded) staleBeforeAttempt = true;
          }
        }
        if (
          !live ||
          staleBeforeAttempt ||
          live.attempt !== expectedAttempt ||
          (live.state !== "sending" && live.state !== "imported")
        ) {
          if (eventId) {
            this.query(
              "INSERT OR IGNORE INTO mail_events(channel,event_id,token,kind,received,status) VALUES(?,?,?,?,?,'discarded')",
              key,
              eventId,
              r.token,
              type,
              this.now(),
            );
          }
          statusCode = 404;
          return;
        }
        if (live.state === "sending") {
          const stashKey = eventId || `early:${id()}`;
          this.query(
            "INSERT OR IGNORE INTO mail_pending_events(event_id,delivery_token,attempt,sender,revision,remote,email,payload,received) VALUES(?,?,?,?,?,?,?,?,?)",
            stashKey,
            r.token,
            expectedAttempt,
            r.sender,
            r.revision,
            r.remote ?? String(e.campaign_id),
            smartEmail,
            JSON.stringify({ event, eventId }),
            this.now(),
          );
          return;
        }
        // live.state === "imported" && live.attempt === expectedAttempt
        const applied = this.applyProviderEvent(r, key, event, e, type, eventId);
        if (applied) {
          const latestActive = this.sender(r.sender);
          if (latestActive && latestActive.s.revision === r.revision && !latestActive.s.webhookAt) {
            this.updateSenderConfig(latestActive.s.id, { webhookAt: this.now() }, r.revision);
          }
        }
      });
      return statusCode === 404 ? missing() : new Response(null, { status: 204 });
    }
    // Gate 1 (P0-04, P0-R4-01 & P1-R5-01): update webhookAt ONLY after event passes dedup and is actually applied.
    const applied = this.applyProviderEvent(r, key, event, e, type, eventId);
    if (applied) {
      const latestActive = this.sender(r.sender);
      if (latestActive && latestActive.s.revision === r.revision && !latestActive.s.webhookAt) {
        this.updateSenderConfig(latestActive.s.id, { webhookAt: this.now() }, r.revision);
      }
    }
    return new Response(null, { status: 204 });
  }
}
