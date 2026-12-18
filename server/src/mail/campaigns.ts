import { prospectingTools } from "./prospecting";
import { Schema, argString, type AgentToolDef } from "../tool";
import type { MailAccount, MailDeps } from "./index";
import type { ParsedMail } from "./mime";
import type { Activity, CampaignInput, CampaignSetup, Delivery, Letter, Preview, Sender } from "./campaignTypes";
import { deliver, Rejected, SmtpBatch, RetryLater, RecipientRejected, type Credentials } from "./delivery";
import { limitedBody } from "../requestLimit";
import { assertPublicHost } from "../netguard";
import { RateLimiter } from "../limits";
import { verifySmartlead, validSigningSecret, verifySes } from "./events";

const id = () => crypto.randomUUID();
const emailPattern = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i;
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
};
type Receipt = { proof: number; revision: string; email: string; token: string; purpose: string; topic: string };
type Review = Preview & Omit<CampaignInput, "sender">;

export class Campaigns {
  private eventRate = new RateLimiter(6000, 6000);
  constructor(
    private d: MailDeps,
    private accounts: () => MailAccount[],
  ) {}
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private query<T>(sql: string, ...args: (string | number)[]) {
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
    // These columns were absent from early campaign databases.
    if (!this.query<{ name: string }>("PRAGMA table_info(mail_campaigns)").some((c) => c.name === "proof"))
      this.query("ALTER TABLE mail_campaigns ADD COLUMN proof INTEGER NOT NULL DEFAULT 0");
    if (!this.query<{ name: string }>("PRAGMA table_info(mail_deliveries)").some((c) => c.name === "retries")) {
      this.query("ALTER TABLE mail_deliveries ADD COLUMN retries INTEGER NOT NULL DEFAULT 0");
      this.query("UPDATE mail_deliveries SET provider_id=lower(provider_id) WHERE provider_id IS NOT NULL");
    }
  }
  private apolloKey() {
    return this.query<{ sealed: string }>("SELECT sealed FROM mail_prospecting WHERE id='apollo'")[0]?.sealed;
  }
  tools(): AgentToolDef[] {
    const tools = this.apolloKey()
      ? prospectingTools(async () => (await this.d.outboundBox?.open(this.apolloKey())) ?? "", this.d.dispatch)
      : [];
    if (this.query("SELECT id FROM mail_campaigns LIMIT 1").length)
      tools.push({
        name: "mail_campaign_stats",
        where: "server",
        untrusted: true,
        description:
          "只读查询最近 50 场邮件活动。提供活动 ID 可查询独立收件人统计。打开不代表真人阅读，未记录的事件视为未知。",
        schema: Schema.object({ table: Schema.string("来源表格 ID"), id: Schema.string("活动 ID") }),
        run: async (args) => {
          const key = argString(args, "id");
          if (!key) return { text: JSON.stringify(this.activities(argString(args, "table"))) };
          const counts = this.query(
            `SELECT COUNT(*) total,COUNT(sent) sent,COUNT(delivered) delivered,
          COUNT(opened) opened,COUNT(clicked) clicked,COUNT(replied) replied,
          COUNT(CASE WHEN blocked='unsubscribe' THEN 1 END) unsubscribed,
          COUNT(CASE WHEN blocked='bounce' THEN 1 END) bounced,
          COUNT(CASE WHEN blocked='complaint' THEN 1 END) complaints
          FROM mail_deliveries WHERE campaign_id=?`,
            key,
          )[0];
          return { text: JSON.stringify({ key, counts, asOf: this.now() }) };
        },
      });
    return tools;
  }
  private atomic(fn: () => void) {
    if (this.d.atomic) this.d.atomic(fn);
    else fn();
  }
  private sender(id: string) {
    const row = this.query<SenderRow>("SELECT * FROM mail_senders WHERE id=?", id)[0];
    return row && { s: JSON.parse(row.config) as Sender, encrypted: row.credentials };
  }
  // Migrate senders saved before callback keys were stored separately.
  private async preserveLegacyKey(id: string) {
    if (id !== "ses" && id !== "smartlead") return;
    const prior = this.sender(id);
    if (!prior || this.query("SELECT 1 FROM mail_callback_keys WHERE revision=?", prior.s.revision).length) return;
    const secret = (await this.credentials(prior.encrypted)).webhook;
    if (!secret) return;
    const sealed = await this.d.outboundBox?.seal(secret);
    check(sealed && sealed.startsWith("g:"), "请配置 MASTER_KEY");
    if (this.sender(id)?.s.revision === prior.s.revision)
      this.query("INSERT OR IGNORE INTO mail_callback_keys VALUES (?,?,?,NULL)", prior.s.revision, id, sealed);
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
    const account = this.accounts().find((a) => a.id === b.id);
    const channel = account ? (account.auth === "google" ? "gmail" : "smtp") : b.id;
    check(
      (channel === "gmail" && account) ||
        (channel === "smtp" && account) ||
        channel === "ses" ||
        channel === "smartlead",
      "发件账户不存在",
    );
    const s: Sender = {
      channel,
      id: account?.id ?? channel,
      revision: id(),
      from: address(account?.email ?? b.from),
      display: text(b.display, 50),
      signature: text(b.signature, 1000, true),
      outreach: b.outreach === true && channel !== "ses",
      newsletter: b.newsletter === true && channel !== "smartlead",
      limit: Number(b.limit),
      tracking: b.tracking === true,
      region: text(b.region, 40),
      host: text(b.host, 253),
      username: text(b.username),
      configurationSet: text(b.configurationSet, 64),
      campaign: text(b.campaign, 18),
    };
    check(
      Number.isInteger(s.limit) && s.limit > 0 && s.limit <= 10000 && (s.outreach || s.newsletter),
      "请检查每日上限和发件用途",
    );
    const credentials: Credentials = { password: text(b.password, 2048), webhook: text(b.webhook, 256) };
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
    await this.preserveLegacyKey(s.id);
    const hook =
      channel === "smartlead" || channel === "ses" ? await this.d.outboundBox.seal(credentials.webhook) : null;
    const sealed = await this.d.outboundBox.seal(JSON.stringify({ ...credentials, webhook: "" }));
    check(sealed.startsWith("g:"), "请配置 MASTER_KEY");
    check(!account || this.accounts().some((a) => a.id === account.id && a.auth === account.auth), "账户已变化");
    this.atomic(() => {
      this.remove(s.id);
      if (hook) this.query("INSERT INTO mail_callback_keys VALUES(?,?,?,NULL)", s.revision, channel, hook);
      this.query("INSERT INTO mail_senders VALUES (?,?,?)", s.id, JSON.stringify(s), sealed);
    });
  }
  private reason(email: string, purpose: string, topic: string, sender: Sender) {
    const list = this.query<{ topic: string; allowed: number }>(
      "SELECT topic,allowed FROM mail_permissions WHERE email=? AND topic IN ('*',?)",
      email,
      topic,
    );
    if (list.some((p) => !p.allowed)) return "已退订或禁止发送";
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
    const topic = purpose === "newsletter" ? text(b.topic, 100) : "outreach";
    const proof = b.proof === true;
    check(!proof || sender.channel !== "smartlead", "此渠道未启用该用途");
    const title = text(b.title);
    check(
      topic && topic !== "*" && (purpose !== "newsletter" || topic !== "outreach") && title,
      "请填写活动名称及订阅主题",
    );
    check(Array.isArray(b.letters) && b.letters.length > 0 && b.letters.length <= 1000, "每次预览 1 至 1000 人");
    const start = proof ? this.now() : Number(b.start || this.now());
    check(Number.isSafeInteger(start) && start > 0 && start <= this.now() + 365 * 86400000, "请检查排期");
    const review: Review = {
      id: id(),
      expires: this.now() + 900000,
      sender,
      purpose,
      table: text(b.table),
      topic,
      title: proof ? "[TEST] " + title : title,
      proof,
      start,
      letters: [],
      excluded: [],
    };
    const seen = new Set<string>();
    for (const row of proof ? b.letters.slice(0, 1) : b.letters) {
      const email = proof ? sender.from : address(row?.email);
      const subject = text(row?.subject, 250),
        content = text(row?.body, 30000, true);
      const reason = !emailPattern.test(email)
        ? "邮箱格式无效"
        : seen.has(email)
          ? "邮箱重复"
          : !subject || !content
            ? "缺少主题或正文"
            : this.reason(email, purpose, topic, sender);
      if (reason) {
        review.excluded.push({ email, reason });
        continue;
      }
      seen.add(email);
      const body = [content, sender.signature].filter(Boolean).join("\n\n");
      review.letters.push({
        email,
        subject: proof ? "[TEST] " + subject : subject,
        body,
        row: proof ? "" : text(row.row),
      });
    }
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
    check(this.d.sourceAvailable?.(r.table) !== false, "来源表格已删除或尚未同步，无法发件");
    const s = r.sender;
    check(this.sender(s.id)?.s.revision === s.revision && r.letters.length, "配置有变或没有可发送的邮件，请重新预览");
    check(s.channel === "smartlead" || base.startsWith("https://"), "请配置 HTTPS 公网地址");
    const insert = () => {
      this.query(
        "INSERT INTO mail_campaigns(id,title,source_table,sender,revision,channel,purpose,topic,start,approved,state,base,remote,proof) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        key,
        r.title,
        r.table,
        s.id,
        s.revision,
        s.channel,
        r.purpose,
        r.topic,
        r.start,
        this.now(),
        "active",
        base,
        s.campaign,
        r.proof ? 1 : 0,
      );
      for (const l of r.letters)
        this.query(
          "INSERT INTO mail_deliveries(token,campaign_id,email,row_id,subject,body,state,due) VALUES(?,?,?,?,?,?,'queued',?)",
          id(),
          key,
          l.email,
          l.row ?? "",
          l.subject,
          l.body,
          r.start,
        );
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
  private control(key: string, action: string) {
    if (action === "cancel") {
      this.query("UPDATE mail_campaigns SET state='cancelled' WHERE id=? AND state IN ('active','paused')", key);
      this.query("UPDATE mail_deliveries SET state='cancelled' WHERE campaign_id=? AND state='queued'", key);
    } else if (action === "pause")
      this.query("UPDATE mail_campaigns SET state='paused' WHERE id=? AND state='active'", key);
    else {
      const campaign = this.query<Job>("SELECT * FROM mail_campaigns WHERE id=? AND state='paused'", key)[0];
      check(
        campaign && this.sender(campaign.sender)?.s.revision === campaign.revision,
        "发件配置已变化，请取消并重新审核",
      );
      check(this.d.sourceAvailable?.(campaign.source_table) !== false, "来源表格已删除或尚未同步，无法发件");
      this.query("UPDATE mail_campaigns SET state='active' WHERE id=?", key);
    }
  }
  activities(table = "") {
    return this.query<Activity>(
      `SELECT c.id,title,purpose,start,c.state,channel,COUNT(*) total,
      SUM(d.state='queued') pending,SUM(d.state IN ('unknown','failed','skipped')) problems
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
      `SELECT email,state,sent,opened,replied,clicked,delivered,blocked,reason
      FROM mail_deliveries WHERE campaign_id=? ORDER BY rowid`,
      key,
    );
  }
  async handle(req: Request, base: string) {
    try {
      const url = new URL(req.url);
      if (req.method === "GET") {
        if (url.searchParams.has("id")) return Response.json(this.details(text(url.searchParams.get("id"))));
        const setup: CampaignSetup = {
          senders: this.query<SenderRow>("SELECT config FROM mail_senders").map((r) => JSON.parse(r.config)),
          apollo: !!this.apolloKey(),
          gmail: this.accounts()
            .filter((a) => a.auth === "google" && this.d.google.has(a.email, "send"))
            .map((a) => a.id),
          campaigns: this.activities(text(url.searchParams.get("table"))),
          callback: base,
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
        case "configure":
          await this.save(b);
          break;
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
    const batch = new SmtpBatch();
    try {
      for (let n = 0; n < Math.min(limit, 10) && this.now() < deadline && canContinue(); n++) {
        const job = this.query<Job>(
          `SELECT d.*,c.sender,c.topic,c.purpose,c.revision,c.base,c.source_table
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
  private async process(j: Job, batch: SmtpBatch) {
    const cfg = this.sender(j.sender);
    if (!cfg || cfg.s.revision !== j.revision) {
      this.control(j.campaign_id, "pause");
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
    const reason = this.reason(j.email, j.purpose, j.topic, s);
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
      const remote = await deliver(s, secret, j, this.d.connect, this.d.dispatch, batch);
      this.query(
        `UPDATE mail_deliveries SET state=?,provider_id=?,reason=NULL WHERE token=?`,
        s.channel === "smartlead" ? "imported" : "accepted",
        remote.toLowerCase(),
        j.token,
      );
      if (s.channel !== "smartlead") this.record(j.token, "sent");
    } catch (e) {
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
    this.query(`UPDATE mail_deliveries SET ${field}=COALESCE(${field},?) WHERE token=?`, this.now(), token);
  }
  reply(m: ParsedMail) {
    if (m.auto || !m.from) return;
    for (const ref of [m.inReplyTo, ...m.references.slice(-10).reverse()]) {
      if (!ref) continue;
      const part = ref.slice(1).split("@")[0].toLowerCase();
      if (!part) continue;
      const matched = this.query<{ token: string }>(
        `SELECT token FROM mail_deliveries WHERE email=? AND claimed IS NOT NULL AND
        (token=? OR provider_id=?)`,
        m.from.email.toLowerCase(),
        part,
        part,
      )[0];
      if (matched) {
        this.record(matched.token, "replied");
        return;
      }
    }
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
  }
  async callback(req: Request, action: string, key: string) {
    const missing = () => new Response(null, { status: 404 });
    const lookup = `SELECT d.email,d.token,c.topic,c.purpose,c.proof,c.revision FROM mail_deliveries d JOIN mail_campaigns c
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
    const r = smart
      ? this.query<Receipt>(
          lookup +
            "c.channel='smartlead' AND c.remote=? AND d.email=? AND d.state!='failed' ORDER BY claimed DESC LIMIT 1",
          String(e.campaign_id),
          String(e.to_email ?? e.lead_email).toLowerCase(),
        )[0]
      : this.query<Receipt>(lookup + "c.channel='ses' AND d.token=?", String(e.mail?.tags?.ardelva?.[0]))[0];
    if (!r) return missing();
    const active = this.sender(key);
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
        case "EMAIL_REPLY":
          this.record(r.token, "replied");
          break;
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
