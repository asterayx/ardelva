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
const encode = (s: string) => bytesToBase64(new TextEncoder().encode(s));
const utf8 = (s: string) => "=?UTF-8?B?" + encode(s) + "?=";
const wrap = (s: string) =>
  encode(s)
    .match(/.{1,76}/g)
    ?.join("\r\n") ?? "";
const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

// Only literal HTTP(S) URLs become links. Treat all pasted markup as text.
function htmlBody(body: string) {
  return body
    .split(/(https?:\/\/[^\s<>"']+)/gi)
    .map((part, index) => {
      const label = escape(part);
      if (index % 2) {
        try {
          const url = new URL(part);
          if (!url.username && !url.password) return '<a href="' + escape(url.href) + '">' + label + "</a>";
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
async function smtp(connect: Connector, sender: Sender, password: string, to: string, raw: string) {
  const socket = connect(sender.host, 465, true);
  const reader = socket.readable.getReader(),
    writer = socket.writable.getWriter();
  const timer = setTimeout(() => socket.close(), 30000);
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
      if (!codes.includes(Number(reply.slice(0, 3)))) throw new Rejected("SMTP " + reply.slice(0, 3));
      if (reply[3] !== "-") return;
    }
    throw Error("SMTP protocol");
  }
  try {
    await command("", [220]);
    await command("EHLO " + sender.from.split("@")[1], [250]);
    await command("AUTH LOGIN", [334]);
    await command(encode(sender.username), [334]);
    await command(encode(password), [235]);
    await command("MAIL FROM:<" + sender.from + ">", [250]);
    await command("RCPT TO:<" + to + ">", [250, 251]);
    await command("DATA", [354]);
    await command(raw.replace(/^\./gm, "..") + ".", [250]);
  } finally {
    clearTimeout(timer);
    await Promise.resolve(socket.close()).catch(() => {});
  }
}

export async function deliver(s: Sender, secret: Credentials, m: Envelope, connect: Connector, send = fetch) {
  const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const read = async (res: Response) => {
    if (res.status >= 400 && res.status < 500) throw new Rejected("HTTP " + res.status);
    if (!res.ok) throw Error("Uncertain delivery");
    return res.json<{ id?: string; MessageId?: string; ok?: boolean; upload_count?: number }>();
  };
  if (s.channel === "smartlead") {
    // An existing, user-configured campaign owns the sequence and opt-out.
    const res = await send(
      "https://server.smartlead.ai/api/v1/campaigns/" + s.campaign + "/leads",
      post(
        {
          lead_list: [
            { email: m.email, custom_fields: { ardelva_subject: m.subject, ardelva_body: htmlBody(m.body) } },
          ],
          settings: {
            ignore_duplicate_leads_in_other_campaign: false,
            ignore_global_block_list: false,
            ignore_unsubscribe_list: false,
          },
        },
        { "X-API-Key": secret.password },
      ),
    );
    const result = await read(res);
    if (result.upload_count === 0) throw new Rejected("Smartlead");
    if (result.ok !== true || result.upload_count !== 1) throw Error("Uncertain import");
    return "";
  }
  const raw = renderMail(s, m);
  if (s.channel === "smtp") {
    await smtp(connect, s, secret.password, m.email, raw);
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
  const { MessageId } = await read(await send(request, { redirect: "error", signal: AbortSignal.timeout(30000) }));
  if (!MessageId) throw Error("Uncertain send");
  return MessageId;
}
