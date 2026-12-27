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
const placeholderPattern = /\{\{[^}\n]{1,60}\}\}|【[^】\n]{1,60}】|\[(?:Company|Name|First Name|Last Name|Title)\]/i;
const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const optOutReplyPattern = /\b(unsubscribe|stop emailing|remove me|do not contact|opt[\s-]*out)\b|退订|不要再发|别再发|取消订阅/i;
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

export function normalizeThreadId(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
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
type Job = Letter & {
  token: string;
  campaign_id: string;
  source_table: string;
  retries: number;
  topic: string;
  purpose: CampaignInput["purpose"];
  sender: string;
  revision: string;
  base: string;
  step: number;
  parent_campaign: string | null;
  plain_text_only: number;
  note_id: string | null;
  in_reply_to: string | null;
  thread_id: string | null;
};
type Receipt = {
  proof: number;
  revision: string;
  sender: string;
  email: string;
  token: string;
  purpose: string;
  topic: string;
  campaign_id?: string;
};
type Review = Preview & Omit<CampaignInput, "sender" | "letters"> & { letters: Letter[]; markdown?: boolean };

export class Campaigns {
  private eventRate = new RateLimiter(6000, 6000);
  constructor(
    private d: MailDeps,
    private accounts: () => MailAccount[],
  ) {}
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private mode(): OutboundMode {
    return this.d.outboundMode ? this.d.outboundMode() : "live";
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
      CREATE TABLE IF NOT EXISTS mail_permission_log (
        email TEXT, topic TEXT, allowed INTEGER, evidence TEXT, updated INTEGER);
      CREATE TABLE IF NOT EXISTS mail_events (
        channel TEXT, event_id TEXT, token TEXT, kind TEXT, received INTEGER, PRIMARY KEY(channel,event_id));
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

    const delCols = new Set(this.query<{ name: string }>("PRAGMA table_info(mail_deliveries)").map((c) => c.name));
    const addDelCol = (name: string, def: string) => {
      if (!delCols.has(name)) this.query(`ALTER TABLE mail_deliveries ADD COLUMN ${name} ${def}`);
    };
    if (!delCols.has("retries")) {
      this.query("ALTER TABLE mail_deliveries ADD COLUMN retries INTEGER NOT NULL DEFAULT 0");
      this.query("UPDATE mail_deliveries SET provider_id=lower(provider_id) WHERE provider_id IS NOT NULL");
    }
    addDelCol("step", "INTEGER NOT NULL DEFAULT 1");
    addDelCol("thread_id", "TEXT");
    addDelCol("in_reply_to", "TEXT");
    addDelCol("open_count", "INTEGER NOT NULL DEFAULT 0");
    addDelCol("click_count", "INTEGER NOT NULL DEFAULT 0");
    addDelCol("auto_replied", "INTEGER");
    addDelCol("reply_snippet", "TEXT");
    addDelCol("reply_intent", "TEXT");
    addDelCol("reply_from", "TEXT");
    addDelCol("meta", "TEXT");
    this.d.sql.exec("CREATE INDEX IF NOT EXISTS mail_thread ON mail_deliveries(thread_id)");
    this.d.sql.exec("CREATE INDEX IF NOT EXISTS mail_row ON mail_deliveries(row_id)");
  }
  private apolloKey() {
    return this.query<{ sealed: string }>("SELECT sealed FROM mail_prospecting WHERE id='apollo'")[0]?.sealed;
  }
  private senderStatus(s: Sender): SenderStatus {
    const needWebhook = s.channel === "ses" || s.channel === "smartlead";
    if (s.channel === "smartlead") {
      if (s.verifiedAt && s.webhookAt) return "live_ready";
      if (s.verifiedAt || s.webhookAt) return "proof_only";
      return "unverified";
    }
    if (s.proofAt && (!needWebhook || s.webhookAt)) return "live_ready";
    if (s.verifiedAt || s.proofAt || s.webhookAt) return "proof_only";
    return "unverified";
  }
  private decorateSender(s: Sender): Sender {
    return { ...s, status: this.senderStatus(s) };
  }
  private updateSenderConfig(id: string, patch: Partial<Sender>) {
    const existing = this.sender(id);
    if (!existing) return;
    const next = { ...existing.s, ...patch };
    next.status = this.senderStatus(next);
    this.query("UPDATE mail_senders SET config=? WHERE id=?", JSON.stringify(next), id);
  }
  private isAllowedInSandbox(email: string, senderFrom: string): boolean {
    const target = email.toLowerCase();
    if (senderFrom && target === senderFrom.toLowerCase()) return true;
    for (const acc of this.accounts()) {
      if (acc.email.toLowerCase() === target) return true;
    }
    for (const row of this.query<SenderRow>("SELECT config FROM mail_senders")) {
      const s = JSON.parse(row.config) as Sender;
      if (s.from && s.from.toLowerCase() === target) return true;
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
          COUNT(CASE WHEN blocked='unsubscribe' THEN 1 END) unsubscribed,
          COUNT(CASE WHEN blocked='bounce' THEN 1 END) bounced,
          COUNT(CASE WHEN blocked='complaint' THEN 1 END) complaints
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
        }),
        run: async (args) => {
          const cid = argString(args, "id")?.trim() ?? "";
          const table = argString(args, "table")?.trim() ?? "";
          const filter = argString(args, "filter") ?? "all";
          const limit = Math.max(1, Math.min(200, Math.floor(argNumber(args, "limit") ?? 50)));
          const rows = cid ? this.details(cid) : this.tableTracking(table);
          const matched = rows.filter((d) => {
            if (filter === "opened_no_reply") return !!d.opened && !d.replied && !d.blocked;
            if (filter === "no_open") return !!d.sent && !d.opened && !d.replied && !d.blocked;
            if (filter === "replied") return !!d.replied;
            if (filter === "auto_replied") return !!d.auto_replied && !d.replied;
            if (filter === "blocked") return !!d.blocked;
            return true;
          });
          return {
            text: JSON.stringify({
              total: matched.length,
              filter,
              recipients: matched.slice(0, limit).map((d) => ({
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
      this.query("INSERT OR IGNORE INTO mail_callback_keys VALUES (?,?,?,NULL)", prior.s.revision, prior.s.channel, sealed);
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

    check(Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 && rawPort !== 25, "请检查 SMTP 端口（支持 465 TLS 或 587 STARTTLS）");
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

    const newPassword = text(b.password, 2048);
    const newWebhook = text(b.webhook, 256);
    const priorCreds = existing ? await this.credentials(existing.encrypted).catch(() => null) : null;
    const priorHookRow = existing
      ? this.query<{ sealed: string }>("SELECT sealed FROM mail_callback_keys WHERE revision=?", existing.s.revision)[0]
      : undefined;
    const priorWebhook = priorHookRow
      ? (await this.d.outboundBox?.open(priorHookRow.sealed)) ?? ""
      : priorCreds?.webhook ?? "";

    const credentials: Credentials = {
      password: newPassword || priorCreds?.password || "",
      webhook: newWebhook || priorWebhook || "",
    };

    check(channel === "smartlead" || emailPattern.test(s.from), "请检查发件地址");
    if (channel === "gmail") check(this.d.google.has(s.from, "send"), "请先授权 Gmail 发件");
    else check(credentials.password, "请填写发件密钥");
    if (channel === "smtp") {
      check(/^[a-z0-9.-]+$/i.test(s.host) && s.host.includes(".") && s.username, "请检查 SMTP 主机和用户名");
      try {
        s.host = new URL("https://" + s.host).hostname;
        assertPublicHost(s.host);
      } catch {
        throw new Invalid("请检查 SMTP 主机和用户名");
      }
    }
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
      existing &&
      existing.s.channel === s.channel &&
      existing.s.from === s.from &&
      existing.s.host === s.host &&
      (existing.s.port ?? 465) === (s.port ?? 465) &&
      (existing.s.security ?? "tls") === (s.security ?? "tls") &&
      existing.s.username === s.username &&
      existing.s.region === s.region &&
      existing.s.configurationSet === s.configurationSet &&
      existing.s.campaign === s.campaign &&
      !newPassword &&
      !newWebhook &&
      existing.s.outreach === s.outreach &&
      existing.s.newsletter === s.newsletter;

    if (sameIdentity && existing) {
      s.revision = existing.s.revision;
      s.verifiedAt = existing.s.verifiedAt ?? null;
      s.proofAt = existing.s.proofAt ?? null;
      s.webhookAt = existing.s.webhookAt ?? null;
      s.pausedReason = existing.s.pausedReason ?? null;
      s.status = this.senderStatus(s);
      check(!account || this.accounts().some((a) => a.id === account.id && a.auth === account.auth), "账户已变化");
      this.query("UPDATE mail_senders SET config=? WHERE id=?", JSON.stringify(s), s.id);
      return s;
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
      if (hook) this.query("INSERT INTO mail_callback_keys VALUES(?,?,?,NULL)", s.revision, channel, hook);
      this.query("INSERT INTO mail_senders VALUES (?,?,?)", s.id, JSON.stringify(s), sealed);
    });
    return s;
  }
  private async testSender(senderId: string, base: string) {
    const cfg = this.sender(senderId);
    check(cfg, "发件账户不存在");
    const s = cfg.s;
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
    this.updateSenderConfig(s.id, { verifiedAt: this.now() });
    return { ok: true, detail, status: this.sender(s.id)?.s.status };
  }
  private hasPriorReply(email: string, sourceTable: string, parentCampaign?: string) {
    if (parentCampaign) {
      return (
        this.query(
          "SELECT 1 FROM mail_deliveries WHERE campaign_id=? AND email=? AND replied IS NOT NULL LIMIT 1",
          parentCampaign,
          email,
        ).length > 0
      );
    }
    if (!sourceTable) return false;
    return (
      this.query(
        `SELECT 1 FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
        WHERE c.source_table=? AND c.purpose='outreach' AND d.email=? AND d.replied IS NOT NULL LIMIT 1`,
        sourceTable,
        email,
      ).length > 0
    );
  }
  private priorThread(email: string, sourceTable: string, parentCampaign?: string) {
    const row = parentCampaign
      ? this.query<{ token: string; provider_id: string | null; thread_id: string | null; sender: string }>(
          `SELECT d.token,d.provider_id,d.thread_id,c.sender FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
          WHERE d.campaign_id=? AND d.email=? AND d.claimed IS NOT NULL AND d.state IN ('accepted','imported')
          ORDER BY d.claimed DESC LIMIT 1`,
          parentCampaign,
          email,
        )[0]
      : sourceTable
        ? this.query<{ token: string; provider_id: string | null; thread_id: string | null; sender: string }>(
            `SELECT d.token,d.provider_id,d.thread_id,c.sender FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
            WHERE c.source_table=? AND c.purpose='outreach' AND d.email=? AND d.claimed IS NOT NULL AND d.state IN ('accepted','imported')
            ORDER BY d.claimed DESC LIMIT 1`,
            sourceTable,
            email,
          )[0]
        : undefined;
    if (!row) return null;
    const priorSender = this.sender(row.sender)?.s;
    const domain = priorSender?.from.split("@")[1] || "ardelva.local";
    return {
      inReplyTo: `<${row.token}@${domain}>`,
      threadId: row.thread_id || undefined,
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
    if (mode === "sandbox" && !opts?.proof && !this.isAllowedInSandbox(email, sender.from)) {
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
    if (
      sender.channel === "smartlead" &&
      this.query(
        `SELECT 1 FROM mail_deliveries d
        JOIN mail_campaigns c ON d.campaign_id=c.id WHERE d.email=? AND c.channel='smartlead'
        AND c.remote=? AND d.claimed IS NOT NULL AND d.state!='failed' LIMIT 1`,
        email,
        sender.campaign,
      ).length
    )
      return "已向此 Smartlead 活动提交过该地址";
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
  private preview(b: CampaignInput): Preview {
    const sender = this.sender(text(b.sender))?.s;
    const purpose = b.purpose;
    check(sender && (purpose === "outreach" || purpose === "newsletter") && sender[purpose], "此渠道未启用该用途");
    const proof = b.proof === true;
    check(!proof || sender.channel !== "smartlead", "此渠道未启用该用途");

    const table = text(b.table);
    const step = Math.max(1, Math.min(20, Math.floor(Number(b.step ?? 1) || 1)));
    const parentCampaign = text(b.parentCampaign);
    let topic = purpose === "newsletter" ? text(b.topic, 100) : "outreach";
    let title = text(b.title);
    let noteSubject = text(b.subject, 250);
    let noteBody = text(b.body, 30000, true);
    let markdown = false;
    let noteId: string | undefined;
    let noteRev: number | undefined;

    if (b.noteId) {
      check(this.d.readNote, "当前环境不支持关联知识库笔记");
      const note = this.d.readNote(text(b.noteId, 100), typeof b.noteRev === "number" ? b.noteRev : undefined);
      check(note, "关联的笔记不存在或版本已变化，请刷新后重试");
      const parsed = stripFrontmatter(note.content);
      noteId = note.id;
      noteRev = note.rev;
      if (!noteBody) noteBody = parsed.body;
      if (!noteSubject && parsed.meta.subject) noteSubject = text(parsed.meta.subject, 250);
      if (purpose === "newsletter" && !topic && parsed.meta.topic) topic = text(parsed.meta.topic, 100);
      if (!title) title = text(parsed.meta.subject || note.path.replace(/\.md$/i, "").split("/").pop() || "Newsletter");
      markdown = true;
    }

    check(
      topic && topic !== "*" && (purpose !== "newsletter" || topic !== "outreach") && title,
      "请填写活动名称及订阅主题",
    );

    // SSOT: prefer reading authoritative rows from TablesService when rowIds are supplied.
    let sourceLetters: Letter[] = Array.isArray(b.letters) ? b.letters : [];
    if (Array.isArray(b.rowIds) && b.rowIds.length && this.d.readTableRows && table) {
      check(b.rowIds.length <= 1000, "每次预览 1 至 1000 人");
      const authoritative = this.d.readTableRows(
        table,
        b.rowIds.map((r) => text(r, 100)),
        typeof b.tableSeq === "number" ? b.tableSeq : undefined,
      );
      check(authoritative, "来源表格已变化或尚未同步，请刷新后重试");
      const emailCol = text(b.emailCol, 100);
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
          subject: purpose === "newsletter" || !subjectCol ? noteSubject : val(r.values, subjectCol),
          body: purpose === "newsletter" || !bodyCol ? noteBody : val(r.values, bodyCol),
          emailStatus: val(r.values, statusCol),
          firstName: parts[0] || undefined,
          lastName: parts.length > 1 ? parts.slice(1).join(" ") : undefined,
          company: val(r.values, companyCol) || undefined,
          linkedin: val(r.values, linkedinCol) || undefined,
        };
      });
    }

    check(Array.isArray(sourceLetters) && sourceLetters.length > 0 && sourceLetters.length <= 1000, "每次预览 1 至 1000 人");
    const start = proof ? this.now() : Number(b.start || this.now());
    check(Number.isSafeInteger(start) && start > 0 && start <= this.now() + 365 * 86400000, "请检查排期");

    const mode = this.mode();
    const channelStatus = this.senderStatus(sender);
    const channelReady = !this.d.requireChannelGate || channelStatus === "live_ready";
    const breakerTripped = !!sender.pausedReason;
    const warnings: string[] = [];
    const blockedReasons: string[] = [];
    if (mode === "off") blockedReasons.push("当前环境已关闭邮件外发（MAIL_OUTBOUND_MODE=off）");
    if (mode === "sandbox" && !proof) warnings.push("当前为沙盒模式（MAIL_OUTBOUND_MODE=sandbox），仅内部白名单邮箱可发送");
    if (!proof && !channelReady) blockedReasons.push("发件渠道尚未完成验活，请先试发给自己并确认回调正常");
    if (!proof && breakerTripped) blockedReasons.push(`该发件渠道已熔断暂停：${sender.pausedReason}`);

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
      plainTextOnly: b.plainTextOnly === true || sender.plainTextOnly === true,
      noteId,
      noteRev,
      markdown,
      start,
      letters: [],
      excluded: [],
      warnings,
    };
    const seen = new Set<string>();
    let extrapolated = 0;
    for (const row of proof ? sourceLetters.slice(0, 1) : sourceLetters) {
      const email = proof ? sender.from : address(row?.email);
      const subject = text(row?.subject, 250);
      const content = text(row?.body, 30000, true);
      const hasUnreplaced = placeholderPattern.test(subject) || placeholderPattern.test(content);
      const reason = !emailPattern.test(email)
        ? "邮箱格式无效"
        : seen.has(email)
          ? "邮箱重复"
          : !subject || !content
            ? "缺少主题或正文"
            : hasUnreplaced
              ? "含未替换占位符，请检查正文"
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
      seen.add(email);
      if (!proof && row?.emailStatus?.toLowerCase() === "extrapolated") extrapolated++;
      const thread = !proof && purpose === "outreach" && (step > 1 || parentCampaign)
        ? this.priorThread(email, table, parentCampaign || undefined)
        : null;
      const body = [content, sender.signature].filter(Boolean).join("\n\n");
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
        inReplyTo: row.inReplyTo ?? thread?.inReplyTo,
        threadId: row.threadId ?? thread?.threadId,
      });
    }
    if (extrapolated > 0) warnings.push(`名单中包含 ${extrapolated} 个推测邮箱（extrapolated），退信风险较高`);

    const proofRequired =
      !!this.d.requireChannelGate &&
      !proof &&
      purpose === "newsletter" &&
      review.letters.length > 100 &&
      !this.query(
        "SELECT 1 FROM mail_campaigns WHERE proof=1 AND sender=? AND approved>? LIMIT 1",
        sender.id,
        this.now() - 86400000,
      ).length;
    if (proofRequired) blockedReasons.push("超过 100 人的 Newsletter 请先完成 1 次「试发给自己」校样");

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
    if (!r.proof) {
      check(!currentSender.pausedReason, `该发件渠道已熔断暂停：${currentSender.pausedReason}`);
      check(!this.d.requireChannelGate || this.senderStatus(currentSender) === "live_ready", "发件渠道尚未完成验活，请先试发给自己并确认回调正常");
      check(!r.gates?.proofRequired, "超过 100 人的 Newsletter 请先完成 1 次「试发给自己」校样");
    }
    check(currentSender.channel === "smartlead" || base.startsWith("https://"), "请配置 HTTPS 公网地址");
    const insert = () => {
      this.query(
        `INSERT INTO mail_campaigns(
          id,title,source_table,sender,revision,channel,purpose,topic,start,approved,state,base,remote,proof,
          step,parent_campaign,note_id,note_rev,plain_text_only
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
        this.query(
          `INSERT INTO mail_deliveries(
            token,campaign_id,email,row_id,subject,body,state,due,step,in_reply_to,thread_id,meta
          ) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?)`,
          id(),
          key,
          l.email,
          l.row ?? "",
          l.subject,
          l.body,
          r.start,
          r.step ?? 1,
          l.inReplyTo ?? null,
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
      const campaign = this.query<Job>("SELECT * FROM mail_campaigns WHERE id=? AND state='paused'", key)[0];
      const currentSender = campaign ? this.sender(campaign.sender)?.s : undefined;
      check(
        campaign && currentSender && currentSender.revision === campaign.revision,
        "发件配置已变化，请取消并重新审核",
      );
      check(!currentSender.pausedReason, `该发件渠道已熔断暂停：${currentSender.pausedReason}`);
      check(this.d.sourceAvailable?.(campaign.source_table) !== false, "来源表格已删除或尚未同步，无法发件");
      this.query("UPDATE mail_campaigns SET state='active',pause_reason=NULL WHERE id=?", key);
    }
  }
  activities(table = "") {
    return this.query<Activity>(
      `SELECT c.id,title,purpose,start,c.state,channel,c.step,c.pause_reason,COUNT(*) total,
      SUM(d.state='queued') pending,SUM(d.state IN ('unknown','failed','skipped')) problems,
      COUNT(d.sent) sent,COUNT(d.delivered) delivered,COUNT(d.opened) opened,
      COUNT(d.clicked) clicked,COUNT(d.replied) replied,
      SUM(CASE WHEN d.blocked='bounce' THEN 1 ELSE 0 END) bounced,
      SUM(CASE WHEN d.blocked='unsubscribe' THEN 1 ELSE 0 END) unsubscribed,
      SUM(CASE WHEN d.blocked='complaint' THEN 1 ELSE 0 END) complaints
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
      `SELECT d.email,d.row_id,d.step,d.state,d.sent,d.opened,d.open_count,d.replied,d.auto_replied,
      d.reply_snippet,d.reply_intent,d.clicked,d.click_count,d.delivered,d.blocked,d.reason,
      d.subject,d.campaign_id,c.title AS campaign_title,c.channel
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
      WHERE d.campaign_id=? ORDER BY d.rowid`,
      key,
    );
  }
  tableTracking(table = "") {
    return this.query<Delivery>(
      `SELECT d.email,d.row_id,d.step,d.state,d.sent,d.opened,d.open_count,d.replied,d.auto_replied,
      d.reply_snippet,d.reply_intent,d.clicked,d.click_count,d.delivered,d.blocked,d.reason,
      d.subject,d.campaign_id,c.title AS campaign_title,c.channel
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
      WHERE c.proof=0 AND (?='' OR c.source_table=?)
      ORDER BY COALESCE(d.replied,d.opened,d.sent,c.approved) DESC, d.rowid DESC LIMIT 500`,
      table,
      table,
    );
  }
  async handle(req: Request, base: string) {
    try {
      const url = new URL(req.url);
      if (req.method === "GET") {
        if (url.searchParams.has("id")) return Response.json(this.details(text(url.searchParams.get("id"))));
        if (url.searchParams.get("view") === "tracking") {
          return Response.json(this.tableTracking(text(url.searchParams.get("table"))));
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
          check(this.sender(key), "发件账户不存在");
          this.updateSenderConfig(key, { pausedReason: null });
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
          return Response.json(this.preview(b));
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

  nextDue() {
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
    if (this.mode() === "off") return;
    const batch = new SmtpBatch();
    try {
      for (let n = 0; n < Math.min(limit, 10) && this.now() < deadline && canContinue(); n++) {
        const job = this.query<Job & { proof: number; meta: string | null }>(
          `SELECT d.*,c.sender,c.topic,c.purpose,c.revision,c.base,c.source_table,
          c.parent_campaign,c.plain_text_only,c.note_id,c.proof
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
  private async process(j: Job & { proof: number; meta: string | null }, batch: SmtpBatch) {
    const cfg = this.sender(j.sender);
    if (!cfg || cfg.s.revision !== j.revision || (!j.proof && cfg.s.pausedReason)) {
      this.control(j.campaign_id, "pause", cfg?.s.pausedReason ?? undefined);
      return;
    }
    const s = cfg.s;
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
    if (
      !this.query(
        `UPDATE mail_deliveries SET state='sending',claimed=? WHERE token=? AND state='queued' AND due<=?
      AND campaign_id IN (SELECT id FROM mail_campaigns WHERE state='active') RETURNING token`,
        now,
        j.token,
        now,
      ).length
    )
      return;
    try {
      const meta = j.meta ? (JSON.parse(j.meta) as Record<string, unknown>) : {};
      const result = await deliver(
        s,
        secret,
        {
          ...j,
          purpose: j.purpose,
          plainTextOnly: !!j.plain_text_only,
          markdown: !!meta.markdown,
          firstName: typeof meta.firstName === "string" ? meta.firstName : undefined,
          lastName: typeof meta.lastName === "string" ? meta.lastName : undefined,
          company: typeof meta.company === "string" ? meta.company : undefined,
          linkedin: typeof meta.linkedin === "string" ? meta.linkedin : undefined,
          inReplyTo: j.in_reply_to ?? undefined,
          threadId: j.thread_id ?? undefined,
        },
        this.d.connect,
        this.d.dispatch,
        batch,
      );
      const normThread = normalizeThreadId(result.threadId);
      this.query(
        `UPDATE mail_deliveries SET state=?,provider_id=?,thread_id=COALESCE(?,thread_id),reason=NULL WHERE token=?`,
        s.channel === "smartlead" ? "imported" : "accepted",
        result.providerId.toLowerCase(),
        normThread,
        j.token,
      );
      if (s.channel !== "smartlead") this.record(j.token, "sent");
      if (j.proof) this.updateSenderConfig(s.id, { proofAt: this.now() });
      // Gate 3: Cold-mail / direct-mailbox pacing between messages (when configured).
      if (!j.proof && (s.channel === "gmail" || s.channel === "smtp") && (s.intervalSec ?? 0) > 0) {
        const nextDue = this.now() + (s.intervalSec ?? 0) * 1000;
        this.query(
          `UPDATE mail_deliveries SET due=? WHERE state='queued' AND due<? AND campaign_id IN
          (SELECT id FROM mail_campaigns WHERE sender=?)`,
          nextDue,
          nextDue,
          s.id,
        );
      }
    } catch (e) {
      if (e instanceof LeadSkipped) {
        this.query(
          "UPDATE mail_deliveries SET state='skipped',reason=? WHERE token=?",
          e.reasonText,
          j.token,
        );
        return;
      }
      // Only explicit negative acknowledgements are retryable. A network
      // timeout after submission remains ambiguous and must never auto-replay.
      if (e instanceof RetryLater && j.retries < 3) {
        const at = this.now();
        const due = at + e.delay(at, j.retries);
        this.query(
          `UPDATE mail_deliveries SET state=CASE WHEN EXISTS
          (SELECT 1 FROM mail_campaigns WHERE id=? AND state='cancelled') THEN 'cancelled' ELSE 'queued' END,
          claimed=NULL,retries=retries+1,due=?,reason=? WHERE token=? AND state='sending'`,
          j.campaign_id,
          due,
          "服务商暂时拒绝，稍后重试",
          j.token,
        );
        this.query(
          `UPDATE mail_deliveries SET due=? WHERE state='queued' AND due<? AND campaign_id IN
          (SELECT id FROM mail_campaigns WHERE sender=?)`,
          due,
          due,
          s.id,
        );
        return;
      }
      const rejected = e instanceof Rejected;
      this.query(
        "UPDATE mail_deliveries SET state=?,reason=? WHERE token=?",
        rejected ? "failed" : "unknown",
        rejected ? "服务商拒绝，请检查发件配置及收件人" : "结果不明，请在服务商处核实，避免重复发送",
        j.token,
      );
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
    if (field === "opened") {
      this.query(
        "UPDATE mail_deliveries SET opened=COALESCE(opened,?),open_count=COALESCE(open_count,0)+1 WHERE token=?",
        this.now(),
        token,
      );
      return;
    }
    if (field === "clicked") {
      this.query(
        "UPDATE mail_deliveries SET clicked=COALESCE(clicked,?),click_count=COALESCE(click_count,0)+1 WHERE token=?",
        this.now(),
        token,
      );
      return;
    }
    this.query(`UPDATE mail_deliveries SET ${field}=COALESCE(${field},?) WHERE token=?`, this.now(), token);
  }
  private classifyReply(text: string): { intent: string; optOut: boolean } {
    if (optOutReplyPattern.test(text)) return { intent: "拒绝/退订", optOut: true };
    if (meetingReplyPattern.test(text)) return { intent: "正向·待约", optOut: false };
    return { intent: "已回复·待处理", optOut: false };
  }
  dsnBounce(m: ParsedMail): boolean {
    const from = m.from?.email?.toLowerCase() ?? "";
    const isMailerDaemon =
      /mailer-daemon|postmaster/i.test(from) ||
      /delivery status notification|undeliverable|mail delivery subsystem|退信通知/i.test(m.subject);
    if (!isMailerDaemon) return false;
    const permanent =
      /\b5\.\d+\.\d+\b|\b55[0-4]\b|address not found|user unknown|does not exist|mailbox unavailable|permanent/i.test(
        m.text + " " + m.subject,
      );
    if (!permanent) return false;

    const lookup = `SELECT d.email,d.token,c.topic,c.purpose,c.proof,c.revision,c.sender,c.id AS campaign_id
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id WHERE d.claimed IS NOT NULL AND `;
    let receipt: Receipt | undefined;
    const refs = [m.inReplyTo, ...m.references, ...(m.text.match(uuidPattern) ?? [])];
    for (const ref of refs) {
      if (!ref) continue;
      const part = ref.startsWith("<") ? ref.slice(1).split("@")[0].toLowerCase() : ref.toLowerCase();
      if (!part) continue;
      receipt = this.query<Receipt>(lookup + "(d.token=? OR d.provider_id=?) ORDER BY d.claimed DESC LIMIT 1", part, part)[0];
      if (receipt) break;
    }
    if (!receipt) {
      const recipMatch =
        /(?:Final-Recipient:\s*rfc822;\s*|Original-Recipient:\s*rfc822;\s*|wasn't delivered to\s+|to\s+<)([a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9-]+\.)+[a-z]{2,63})/i.exec(
          m.text,
        );
      const addr = recipMatch?.[1]?.toLowerCase();
      if (addr) {
        receipt = this.query<Receipt>(lookup + "d.email=? ORDER BY d.claimed DESC LIMIT 1", addr)[0];
      }
    }
    if (!receipt) return false;
    this.atomic(() => this.block(receipt!, "bounce"));
    return true;
  }
  reply(m: ParsedMail, thrid?: string | null) {
    if (this.dsnBounce(m)) return;
    if (!m.from) return;
    const lookup = `SELECT d.email,d.token,c.topic,c.purpose,c.proof,c.revision,c.sender,c.id AS campaign_id
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id WHERE d.claimed IS NOT NULL AND `;
    let matched: Receipt | undefined;
    const normThrid = normalizeThreadId(thrid);
    if (normThrid) {
      matched = this.query<Receipt>(lookup + "d.thread_id=? ORDER BY d.claimed DESC LIMIT 1", normThrid)[0];
    }
    if (!matched) {
      for (const ref of [m.inReplyTo, ...m.references.slice(-10).reverse()]) {
        if (!ref) continue;
        const part = ref.slice(1).split("@")[0].toLowerCase();
        if (!part) continue;
        // Exact 128-bit token matches even if the prospect replied via an alias or forwarded to a colleague.
        matched = this.query<Receipt>(
          lookup + "(d.token=? OR (d.email=? AND d.provider_id=?)) ORDER BY d.claimed DESC LIMIT 1",
          part,
          m.from.email.toLowerCase(),
          part,
        )[0];
        if (matched) break;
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
      if (optOut && !matched!.proof) {
        this.block(matched!, "unsubscribe");
      }
    });
  }
  private checkCircuitBreaker(senderId: string) {
    if (!senderId) return;
    const cfg = this.sender(senderId);
    if (!cfg || cfg.s.pausedReason) return;
    const stats = this.query<{ total: number; bounces: number; complaints: number }>(
      `SELECT COUNT(*) total,
      SUM(CASE WHEN d.blocked='bounce' THEN 1 ELSE 0 END) bounces,
      SUM(CASE WHEN d.blocked='complaint' THEN 1 ELSE 0 END) complaints
      FROM mail_deliveries d JOIN mail_campaigns c ON c.id=d.campaign_id
      WHERE c.sender=? AND c.proof=0 AND d.claimed>?`,
      senderId,
      this.now() - 86400000,
    )[0];
    if (!stats) return;
    let reason = "";
    if (stats.complaints >= 1) {
      reason = `收到垃圾邮件投诉（${stats.complaints} 起），已自动熔断暂停`;
    } else if (stats.total >= 20 && stats.bounces / stats.total > 0.03) {
      reason = `24 小时硬退信率达 ${Math.round((stats.bounces / stats.total) * 100)}%（${stats.bounces}/${stats.total}），超过 3% 安全线已自动熔断`;
    }
    if (!reason) return;
    this.updateSenderConfig(senderId, { pausedReason: reason });
    this.query(
      "UPDATE mail_campaigns SET state='paused',pause_reason=? WHERE sender=? AND state='active'",
      reason,
      senderId,
    );
    this.d.notify?.("邮件活动已自动熔断暂停", reason, "");
  }
  private block(r: Receipt, kind: string) {
    const topic = kind === "unsubscribe" && r.purpose === "newsletter" ? r.topic : "*";
    // A link from an older message must work again after explicit re-consent.
    if (kind === "unsubscribe" && r.proof) return;
    const previous = this.query<{ evidence: string }>(
      "SELECT evidence FROM mail_permissions WHERE email=? AND topic=? AND allowed=0",
      r.email,
      topic,
    )[0];
    if (previous?.evidence !== kind) this.permission(r.email, topic, false, kind);
    this.query("UPDATE mail_deliveries SET blocked=COALESCE(blocked,?) WHERE token=?", kind, r.token);
    if ((kind === "bounce" || kind === "complaint") && !r.proof && r.sender) {
      this.checkCircuitBreaker(r.sender);
    }
  }
  async callback(req: Request, action: string, key: string) {
    const missing = () => new Response(null, { status: 404 });
    const lookup = `SELECT d.email,d.token,c.topic,c.purpose,c.proof,c.revision,c.sender,c.id AS campaign_id FROM mail_deliveries d JOIN mail_campaigns c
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
    const raw = await req.text();
    const smart = key === "smartlead";
    // Decode only to find the corresponding revision. No mutations until verified.
    const event = JSON.parse(raw);
    const e = smart ? event : (event.detail ?? event);
    const type = String(smart ? e.event_type : e.eventType);
    const smartEmail = smart
      ? String(e.sl_lead_email ?? e.to_email ?? e.lead_email ?? e.lead_data?.email ?? "").toLowerCase()
      : "";
    const r = smart
      ? this.query<Receipt>(
          lookup +
            "c.channel='smartlead' AND c.remote=? AND d.email=? AND d.state!='failed' ORDER BY claimed DESC LIMIT 1",
          String(e.campaign_id),
          smartEmail,
        )[0]
      : this.query<Receipt>(lookup + "c.channel='ses' AND d.token=?", String(e.mail?.tags?.ardelva?.[0]))[0];
    if (!r) return missing();
    const active = this.sender(r.sender) ?? this.sender(key);
    const revisions = new Set([r.revision, active?.s.revision]);
    let verified = false;
    for (const revision of revisions) {
      if (!revision) continue;
      const hook = this.query<{ sealed: string }>(
        "SELECT sealed FROM mail_callback_keys WHERE revision=? AND channel=? AND (expires IS NULL OR expires>?)",
        revision,
        key,
        this.now(),
      )[0];
      const webhook = hook
        ? await this.d.outboundBox?.open(hook.sealed)
        : active?.s.revision === revision
          ? (await this.credentials(active.encrypted)).webhook
          : "";
      if (
        webhook &&
        (smart
          ? await verifySmartlead(req.headers, raw, webhook, this.now())
          : await verifySes(req.headers.get("x-ardelva-event-key"), webhook))
      ) {
        verified = true;
        break;
      }
    }
    if (!verified) return missing();
    // Gate 1: mark webhook verified on the corresponding live sender.
    if (active && active.s.revision === r.revision && !active.s.webhookAt) {
      this.updateSenderConfig(active.s.id, { webhookAt: this.now() });
    }
    if (
      !["Complaint", "Bounce", "LEAD_UNSUBSCRIBED", "EMAIL_BOUNCE"].includes(type) &&
      !this.eventRate.take(key, this.now())
    )
      return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
    this.atomic(() => {
      const eventId = smart ? req.headers.get("webhook-id") : event.id;
      if (
        typeof eventId === "string" &&
        eventId &&
        !this.query(
          "INSERT OR IGNORE INTO mail_events VALUES(?,?,?,?,?) RETURNING token",
          key,
          eventId,
          r.token,
          type,
          this.now(),
        ).length
      )
        return;
      switch (type) {
        case "FIRST_EMAIL_SENT":
        case "EMAIL_SENT":
        case "Send":
          this.record(r.token, "sent");
          break;
        case "Delivery":
          this.record(r.token, "delivered");
          break;
        case "EMAIL_OPEN":
        case "Open":
          this.record(r.token, "opened");
          break;
        case "EMAIL_LINK_CLICK":
        case "Click":
          this.record(r.token, "clicked");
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
          if (optOut && !r.proof) this.block(r, "unsubscribe");
          break;
        }
        case "LEAD_UNSUBSCRIBED":
          this.block(r, "unsubscribe");
          break;
        case "Complaint":
          this.block(r, "complaint");
          break;
        case "EMAIL_BOUNCE":
          this.block(r, "bounce");
          break;
        case "Bounce":
          if (e.bounce?.bounceType === "Permanent") this.block(r, "bounce");
          break;
      }
    });
    return new Response(null, { status: 204 });
  }
}
