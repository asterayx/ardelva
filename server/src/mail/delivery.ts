import { smartleadCampaign } from "./smartlead";
import { AwsClient } from "aws4fetch";
import { bytesToBase64 } from "../secure";
import type { Sender, Letter } from "./campaignTypes";
import type { Connector } from "./imap";

export interface Credentials {
  password: string;
  webhook: string;
}
export interface Envelope extends Letter {
  token: string;
  base: string;
}
export class Rejected extends Error {}
export class RecipientRejected extends Rejected {}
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

// Only literal HTTP(S) URLs become links. Treat all pasted markup as text.
export function htmlBody(body: string) {
  // Stop before adjacent prose in CJK text. Non-ASCII URL components must be percent-encoded.
  return body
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
    .join("")
    .replace(/\r?\n/g, "<br>");
}

export function renderMail(s: Sender, m: Envelope) {
  const unsubscribe = m.base + "/unsubscribe/" + m.token;
  const pixel = s.tracking ? '<img alt="" width="1" height="1" src="' + escape(m.base) + "/open/" + m.token + '">' : "";
  const footer = "退订 / Unsubscribe";
  const html =
    '<div style="white-space:pre-wrap">' +
    htmlBody(m.body) +
    '</div><p><a href="' +
    escape(unsubscribe) +
    '">' +
    footer +
    "</a></p>" +
    pixel;
  const from = s.display ? utf8(s.display) + " <" + s.from + ">" : s.from;
  const boundary = "ardelva_" + m.token;
  const part = (type: string, body: string) => [
    "--" + boundary,
    "Content-Type: text/" + type + "; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap(body),
  ];
  return [
    "From: " + from,
    "To: " + m.email,
    "Reply-To: " + s.from,
    "Subject: " + (m.subject.match(/.{1,15}/gu) ?? []).map(utf8).join("\r\n "),
    "Date: " + new Date().toUTCString(),
    "Message-ID: <" + m.token + "@" + s.from.split("@")[1] + ">",
    "List-Unsubscribe: <" + unsubscribe + ">",
    "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
    "MIME-Version: 1.0",
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    "",
    ...part("plain", m.body + "\n\n" + footer + ": " + unsubscribe),
    ...part("html", html),
    "--" + boundary + "--",
    "",
  ].join("\r\n");
}

// TLS from the first byte. Never fall back to plaintext or copy credentials
// from an incoming server to a differently configured host.
async function smtpSession(connect: Connector, sender: Sender, password: string) {
  const socket = await connect(sender.host, 465, true);
  const reader = socket.readable.getReader(),
    writer = socket.writable.getWriter();
  let ready = false;
  let buffer = "";
  async function command(line: string, codes: number[]) {
    if (line) await writer.write(new TextEncoder().encode(line + "\r\n"));
    for (let i = 0; i < 100; i++) {
      while (!buffer.includes("\r\n")) {
        const result = await reader.read();
        if (result.done || buffer.length > 16384) throw Error("SMTP EOF");
        buffer += new TextDecoder().decode(result.value);
      }
      const end = buffer.indexOf("\r\n");
      const reply = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const code = Number(reply.slice(0, 3));
      if (!codes.includes(code)) {
        if (code >= 400 && code < 500) throw new RetryLater();
        if (line.startsWith("RCPT TO:") && code >= 500 && code < 600) throw new RecipientRejected("SMTP " + code);
        if (code >= 500 && code < 600) throw new Rejected("SMTP " + code);
        throw Error("Unexpected SMTP response");
      }
      if (reply[3] !== "-") return;
    }
    throw Error("SMTP protocol");
  }
  const close = () => Promise.resolve(socket.close()).catch(() => {});
  return {
    revision: sender.revision,
    close,
    async send(to: string, raw: string) {
      const timer = setTimeout(() => void close(), 30000);
      try {
        if (!ready) {
          await command("", [220]);
          await command("EHLO " + sender.from.split("@")[1], [250]);
          await command("AUTH LOGIN", [334]);
          await command(encode(sender.username), [334]);
          await command(encode(password), [235]);
          ready = true;
        }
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
) {
  const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: "POST",
    // workerd throws on "error". Never follow: read() turns any 3xx into an uncertain delivery.
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const read = async (res: Response) => {
    if (res.status === 429 || res.status === 408) throw new RetryLater(res.headers.get("Retry-After"));
    if (res.status >= 400 && res.status < 500) throw new Rejected("HTTP " + res.status);
    // 5xx, and 3xx: a redirect is not an explicit rejection (303 may follow a processed
    // POST), so it must not become "failed", which would allow sending again.
    if (!res.ok) throw Error("Uncertain delivery");
    return res.json<{ id?: string; MessageId?: string; ok?: boolean; upload_count?: number }>();
  };
  if (s.channel === "smartlead") {
    // An existing, user-configured campaign owns the sequence and opt-out.
    const res = await smartleadCampaign(
      s.campaign,
      secret.password,
      {
        path: "/leads",
        body: {
          lead_list: [
            { email: m.email, custom_fields: { ardelva_subject: m.subject, ardelva_body: htmlBody(m.body) } },
          ],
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
    if (result.upload_count === 0) throw new RecipientRejected("Smartlead");
    if (result.ok !== true || result.upload_count !== 1) throw Error("Uncertain import");
    return "";
  }
  const raw = renderMail(s, m);
  if (s.channel === "smtp") {
    const pool = batch ?? new SmtpBatch();
    try {
      await pool.send(connect, s, secret.password, m.email, raw);
    } finally {
      if (!batch) await pool.close();
    }
    return "";
  }
  if (s.channel === "gmail") {
    const res = await send(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      post(
        { raw: encode(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") },
        { Authorization: "Bearer " + secret.password },
      ),
    );
    const { id } = await read(res);
    if (!id) throw Error("Uncertain send");
    return id;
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
  return MessageId;
}
