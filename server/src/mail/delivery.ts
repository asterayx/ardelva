import { smartleadCampaign } from "./smartlead";
import { AwsClient } from "aws4fetch";
import { bytesToBase64 } from "../secure";
import type { Sender, Letter, Purpose } from "./campaignTypes";
import type { Connector, ImapSocket } from "./imap";

export interface Credentials {
  password: string;
  webhook: string;
}
export interface Envelope extends Letter {
  token: string;
  base: string;
  purpose?: Purpose;
  plainTextOnly?: boolean;
  markdown?: boolean;
}
export interface DeliveryResult {
  providerId: string;
  threadId?: string;
}
export class Rejected extends Error {}
export class RecipientRejected extends Rejected {}
export class LeadSkipped extends Error {
  constructor(readonly reasonText: string) {
    super(reasonText);
  }
}
export class RetryLater extends Rejected {
  constructor(readonly after: string | null = null) {
    super("Temporary rejection");
  }
  delay(now: number, retries: number) {
    const value = this.after?.trim();
    const minimum = 1000;
    const fallback = 30000 * 2 ** retries;
    if (!value) return fallback;
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    return Number.isSafeInteger(delay) && delay < 86400000 * 365 ? Math.max(minimum, delay) : fallback;
  }
}
const encode = (s: string) => bytesToBase64(new TextEncoder().encode(s));
const utf8 = (s: string) => "=?UTF-8?B?" + encode(s) + "?=";
const wrap = (s: string) =>
  encode(s)
    .match(/.{1,76}/g)
    ?.join("\r\n") ?? "";
const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function linkifyLine(text: string) {
  return text
    .split(/(https?:\/\/[a-z0-9._~:/?#\[\]@!$&()*+,;=%-]+)/gi)
    .map((part, index) => {
      const label = escape(part);
      if (index % 2) {
        try {
          let end = part.length;
          let excess = (part.match(/\)/g)?.length ?? 0) - (part.match(/\(/g)?.length ?? 0);
          while (end && (/[.,;:!?]/.test(part[end - 1]) || (part[end - 1] === ")" && excess-- > 0))) end--;
          const link = part.slice(0, end);
          const url = new URL(link);
          if (!url.username && !url.password)
            return '<a href="' + escape(url.href) + '">' + escape(link) + "</a>" + escape(part.slice(end));
        } catch {
          /* Keep malformed URLs as plain text. */
        }
      }
      return label;
    })
    .join("");
}

// Only literal HTTP(S) URLs become links. Treat all pasted markup as text.
export function htmlBody(body: string) {
  // Stop before adjacent prose in CJK text. Non-ASCII URL components must be percent-encoded.
  return linkifyLine(body).replace(/\r?\n/g, "<br>");
}

// Safe, restricted Markdown → HTML renderer for Newsletter notes and formatted drafts.
// Escapes all raw HTML first so untrusted or pasted markup can never inject tags or scripts.
export function markdownToSafeHtml(md: string) {
  const inline = (line: string) => {
    const out: string[] = [];
    const mdLink = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = mdLink.exec(line))) {
      out.push(formatEmphasis(line.slice(last, m.index)));
      try {
        const u = new URL(m[2]);
        if (!u.username && !u.password) out.push('<a href="' + escape(u.href) + '">' + escape(m[1]) + "</a>");
        else out.push(escape(m[0]));
      } catch {
        out.push(escape(m[0]));
      }
      last = mdLink.lastIndex;
    }
    out.push(formatEmphasis(line.slice(last)));
    return out.join("");
  };
  const formatEmphasis = (s: string) =>
    linkifyLine(s)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s.,;:!?)）])/g, "$1<em>$2</em>");

  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let list: string[] = [];
  const flushList = () => {
    if (!list.length) return;
    blocks.push("<ul>" + list.map((item) => "<li>" + item + "</li>").join("") + "</ul>");
    list = [];
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^\s*[-*+]\s+/.test(line)) {
      list.push(inline(line.replace(/^\s*[-*+]\s+/, "")));
      continue;
    }
    flushList();
    if (!line.trim()) {
      blocks.push("<br>");
      continue;
    }
    const h = /^(#{1,3})\s+(.+)$/.exec(line);
    if (h) {
      const level = Math.min(3, h[1].length) + 1;
      blocks.push(`<h${level}>` + inline(h[2]) + `</h${level}>`);
    } else {
      blocks.push("<p>" + inline(line) + "</p>");
    }
  }
  flushList();
  return blocks.join("");
}

const messageIdPattern = /^<[^<>\s\x00-\x1f\x7f]+@[^<>\s\x00-\x1f\x7f]+>$/;
function safeHeaderValue(value: string, label: string) {
  if (/[\r\n\x00-\x1f\x7f]/.test(value)) throw new Rejected(`邮件头 ${label} 含非法字符`);
  return value;
}
function safeMessageId(value: string) {
  const trimmed = value.trim();
  if (!messageIdPattern.test(trimmed)) throw new Rejected("无效的 Message-ID 引用头");
  return trimmed;
}

export function renderMail(s: Sender, m: Envelope) {
  const unsubscribe = safeHeaderValue(m.base + "/unsubscribe/" + m.token, "List-Unsubscribe");
  const fromEmail = safeHeaderValue(s.from, "From");
  const toEmail = safeHeaderValue(m.email, "To");
  safeHeaderValue(m.subject, "Subject");
  const from = s.display ? utf8(safeHeaderValue(s.display, "Display")) + " <" + fromEmail + ">" : fromEmail;
  const plainOnly = m.purpose === "outreach" && (m.plainTextOnly ?? s.plainTextOnly) === true;
  const headers = [
    "From: " + from,
    "To: " + toEmail,
    "Reply-To: " + fromEmail,
    "Subject: " + (m.subject.match(/.{1,15}/gu) ?? []).map(utf8).join("\r\n "),
    "Date: " + new Date().toUTCString(),
    "Message-ID: " + safeMessageId("<" + m.token + "@" + fromEmail.split("@")[1] + ">"),
  ];
  if (m.inReplyTo) {
    const replyId = safeMessageId(m.inReplyTo);
    headers.push("In-Reply-To: " + replyId);
    const refs = (m.references?.length ? m.references : [replyId]).map(safeMessageId);
    headers.push("References: " + refs.join(" "));
  }
  if (!plainOnly) {
    headers.push("List-Unsubscribe: <" + unsubscribe + ">");
    headers.push("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
  }
  headers.push("MIME-Version: 1.0");
  const footer = "退订 / Unsubscribe";
  if (plainOnly) {
    return [
      ...headers,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      wrap(m.body + "\n\n" + footer + ": " + unsubscribe),
      "",
    ].join("\r\n");
  }
  const pixel = s.tracking ? '<img alt="" width="1" height="1" src="' + escape(m.base) + "/open/" + m.token + '">' : "";
  const html =
    '<div style="white-space:pre-wrap">' +
    (m.markdown ? markdownToSafeHtml(m.body) : htmlBody(m.body)) +
    '</div><p><a href="' +
    escape(unsubscribe) +
    '">' +
    footer +
    "</a></p>" +
    pixel;
  const boundary = "ardelva_" + m.token;
  const part = (type: string, body: string) => [
    "--" + boundary,
    "Content-Type: text/" + type + "; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap(body),
  ];
  return [
    ...headers,
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    "",
    ...part("plain", m.body + "\n\n" + footer + ": " + unsubscribe),
    ...part("html", html),
    "--" + boundary + "--",
    "",
  ].join("\r\n");
}

// TLS from the first byte (465) or explicit STARTTLS upgrade (587). Never transmit credentials in plaintext.
async function smtpSession(connect: Connector, sender: Sender, password: string) {
  const port = sender.port && Number.isInteger(sender.port) ? sender.port : 465;
  const starttls = sender.security === "starttls" || (sender.security !== "tls" && port === 587);
  let socket: ImapSocket = await connect(sender.host, port, starttls ? "starttls" : true);
  let reader = socket.readable.getReader();
  let writer = socket.writable.getWriter();
  let ready = false;
  let buffer = "";
  const close = () => Promise.resolve(socket.close()).catch(() => {});

  async function command(line: string, codes: number[]): Promise<string[]> {
    if (line) await writer.write(new TextEncoder().encode(line + "\r\n"));
    const lines: string[] = [];
    for (let i = 0; i < 100; i++) {
      while (!buffer.includes("\r\n")) {
        const result = await reader.read();
        if (result.done || buffer.length > 16384) throw Error("SMTP EOF");
        buffer += new TextDecoder().decode(result.value);
      }
      const end = buffer.indexOf("\r\n");
      const reply = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      lines.push(reply);
      const code = Number(reply.slice(0, 3));
      if (!codes.includes(code)) {
        if (code >= 400 && code < 500) throw new RetryLater();
        if (line.startsWith("RCPT TO:") && code >= 500 && code < 600) throw new RecipientRejected("SMTP " + code);
        if (code >= 500 && code < 600) throw new Rejected("SMTP " + code);
        throw Error("Unexpected SMTP response");
      }
      if (reply[3] !== "-") return lines;
    }
    throw Error("SMTP protocol");
  }

  async function authenticate() {
    if (ready) return;
    await command("", [220]);
    const domain = sender.from.split("@")[1] || "localhost";
    let ehlo = await command("EHLO " + domain, [250]);
    if (starttls) {
      if (!ehlo.some((l) => /STARTTLS/i.test(l))) throw new Rejected("SMTP server does not advertise STARTTLS");
      await command("STARTTLS", [220]);
      if (typeof socket.startTls !== "function") throw new Rejected("STARTTLS unavailable in current runtime");
      reader.releaseLock();
      writer.releaseLock();
      socket = socket.startTls();
      reader = socket.readable.getReader();
      writer = socket.writable.getWriter();
      buffer = "";
      ehlo = await command("EHLO " + domain, [250]);
    }
    const authLine = ehlo.find((l) => /AUTH[\s=]/i.test(l)) ?? "";
    const hasPlain = /\bPLAIN\b/i.test(authLine);
    const hasLogin = /\bLOGIN\b/i.test(authLine);
    const usePlain = sender.authMode === "plain" || (sender.authMode !== "login" && hasPlain && !hasLogin);
    if (usePlain) {
      await command("AUTH PLAIN " + encode("\0" + sender.username + "\0" + password), [235]);
    } else {
      await command("AUTH LOGIN", [334]);
      await command(encode(sender.username), [334]);
      await command(encode(password), [235]);
    }
    ready = true;
  }

  return {
    revision: sender.revision,
    close,
    async verify() {
      const timer = setTimeout(() => void close(), 30000);
      try {
        await authenticate();
        await command("QUIT", [221]).catch(() => {});
      } finally {
        clearTimeout(timer);
        await close();
      }
    },
    async send(to: string, raw: string) {
      const timer = setTimeout(() => void close(), 30000);
      try {
        await authenticate();
        await command("MAIL FROM:<" + sender.from + ">", [250]);
        await command("RCPT TO:<" + to + ">", [250, 251]);
        await command("DATA", [354]);
        await command(raw.replace(/^\./gm, "..") + ".", [250]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function testSmtpConnection(connect: Connector, sender: Sender, password: string) {
  const session = await smtpSession(connect, sender, password);
  await session.verify();
}

export async function testSesConnection(sender: Sender, secretAccessKey: string, send: typeof fetch = fetch) {
  const aws = new AwsClient({
    accessKeyId: sender.username,
    secretAccessKey,
    service: "ses",
    region: sender.region,
    retries: 0,
  });
  const req = await aws.sign("https://email." + sender.region + ".amazonaws.com/v2/email/account", {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  const res = await send(req, { redirect: "manual", signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error("SES 账号检查失败，HTTP " + res.status);
  const body = (await res.json().catch(() => ({}))) as {
    ProductionAccessEnabled?: boolean;
    SendingEnabled?: boolean;
  };
  return {
    productionAccess: body.ProductionAccessEnabled === true,
    sendingEnabled: body.SendingEnabled !== false,
  };
}

// One TLS connection at most per maintenance slice. Never share across
// revisions or reuse a connection after an interrupted SMTP transaction.
export class SmtpBatch {
  private session?: Awaited<ReturnType<typeof smtpSession>>;
  async close() {
    const old = this.session;
    this.session = undefined;
    await old?.close();
  }
  async send(connect: Connector, sender: Sender, password: string, to: string, raw: string) {
    if (this.session && this.session.revision !== sender.revision) await this.close();
    this.session ??= await smtpSession(connect, sender, password);
    try {
      await this.session.send(to, raw);
    } catch (err) {
      await this.close();
      throw err;
    }
  }
}

export async function deliver(
  s: Sender,
  secret: Credentials,
  m: Envelope,
  connect: Connector,
  send: typeof fetch = fetch,
  batch?: SmtpBatch,
): Promise<DeliveryResult> {
  const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const read = async (res: Response) => {
    if (res.status === 429 || res.status === 408) throw new RetryLater(res.headers.get("Retry-After"));
    if (res.status >= 400 && res.status < 500) throw new Rejected("HTTP " + res.status);
    if (!res.ok) throw Error("Uncertain delivery");
    return res.json<{
      id?: string;
      threadId?: string;
      MessageId?: string;
      ok?: boolean;
      upload_count?: number;
      duplicate_count?: number;
      block_count?: number;
      invalid_email_count?: number;
      unsubscribed_count?: number;
    }>();
  };
  if (s.channel === "smartlead") {
    // An existing, user-configured campaign owns the sequence and opt-out.
    const lead: Record<string, unknown> = {
      email: m.email,
      custom_fields: {
        ardelva_subject: m.subject,
        ardelva_body: m.plainTextOnly || s.plainTextOnly ? m.body : htmlBody(m.body),
      },
    };
    if (m.firstName) lead.first_name = m.firstName;
    if (m.lastName) lead.last_name = m.lastName;
    if (m.company) lead.company_name = m.company;
    if (m.linkedin) lead.linkedin_profile = m.linkedin;
    const res = await smartleadCampaign(
      s.campaign,
      secret.password,
      {
        path: "/leads",
        body: {
          lead_list: [lead],
          settings: {
            ignore_duplicate_leads_in_other_campaign: false,
            ignore_global_block_list: false,
            ignore_unsubscribe_list: false,
          },
        },
      },
      send,
    );
    const result = await read(res);
    if (result.upload_count === 0) {
      if (result.duplicate_count) throw new LeadSkipped("Smartlead 中已存在该联系人（重复跳过）");
      if (result.unsubscribed_count) throw new LeadSkipped("Smartlead 退订名单已拦截");
      if (result.block_count) throw new LeadSkipped("Smartlead 黑名单已拦截");
      if (result.invalid_email_count) throw new RecipientRejected("Smartlead 无效邮箱");
      throw new RecipientRejected("Smartlead");
    }
    if (result.ok !== true || result.upload_count !== 1) throw Error("Uncertain import");
    return { providerId: "" };
  }
  const raw = renderMail(s, m);
  if (s.channel === "smtp") {
    const pool = batch ?? new SmtpBatch();
    try {
      await pool.send(connect, s, secret.password, m.email, raw);
    } finally {
      if (!batch) await pool.close();
    }
    return { providerId: "" };
  }
  if (s.channel === "gmail") {
    const payload: Record<string, string> = {
      raw: encode(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
    };
    if (m.threadId) payload.threadId = m.threadId;
    const res = await send(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      post(payload, { Authorization: "Bearer " + secret.password }),
    );
    const { id, threadId } = await read(res);
    if (!id) throw Error("Uncertain send");
    return { providerId: id, threadId };
  }
  const aws = new AwsClient({
    accessKeyId: s.username,
    secretAccessKey: secret.password,
    service: "ses",
    region: s.region,
    retries: 0,
  });
  const request = await aws.sign(
    "https://email." + s.region + ".amazonaws.com/v2/email/outbound-emails",
    post({
      FromEmailAddress: s.from,
      Destination: { ToAddresses: [m.email] },
      Content: { Raw: { Data: encode(raw) } },
      ConfigurationSetName: s.configurationSet,
      EmailTags: [{ Name: "ardelva", Value: m.token }],
    }),
  );
  const { MessageId } = await read(await send(request, { redirect: "manual", signal: AbortSignal.timeout(30000) }));
  if (!MessageId) throw Error("Uncertain send");
  return { providerId: MessageId };
}
