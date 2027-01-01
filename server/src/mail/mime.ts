// 邮件解析（RFC 5322 / MIME）：头部（折行、RFC 2047 编码字）、多段正文、quoted-printable / base64、各种字符集（GBK 等）。
// 只取判断要用的：发件人、收件人、主题、日期、Message-ID / In-Reply-To / References、退订头、纯文本正文、附件名。

import { htmlToText } from "../tools/util";

export interface Address { name: string; email: string }

export interface DeliveryStatusRecipient {
  action?: string;
  status?: string;
  finalRecipient?: string;
  diagnosticCode?: string;
}

export interface DeliveryStatusInfo {
  action?: string;
  status?: string;
  finalRecipient?: string;
  originalMessageId?: string;
  diagnosticCode?: string;
  recipients?: DeliveryStatusRecipient[];
}

export interface ParsedMail {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  subject: string;
  from: Address | null;
  replyTo: Address | null;
  to: Address[];
  cc: Address[];
  date: number | null;
  /// List-Unsubscribe / List-Id / Precedence: bulk 等群发标记
  bulk: boolean;
  /// 自动回复（Auto-Submitted、X-Autoreply 等）
  auto: boolean;
  text: string;
  attachments: string[];
  headers: Map<string, string[]>;
  /// RFC 3464 结构化投递状态通知（message/delivery-status + text/rfc822-headers）
  dsn?: DeliveryStatusInfo;
}

/// 字节 → 字符串（未知字符集按 UTF-8，再不行按 latin1）
export function decodeBytes(bytes: Uint8Array, charset = "utf-8"): string {
  let cs = charset.trim().toLowerCase().replace(/^"|"$/g, "") || "utf-8";
  if (cs === "gb2312" || cs === "x-gbk" || cs === "cp936") cs = "gbk";
  if (cs === "ks_c_5601-1987") cs = "euc-kr";
  if (cs === "us-ascii" || cs === "ascii") cs = "utf-8";
  try { return new TextDecoder(cs).decode(bytes); } catch { /* 不认识的字符集 */ }
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes); } catch { return latin1(bytes); }
}

/// 字符串里每个字符当一个字节（IMAP 原始数据先按 latin1 读进来）
export function latin1(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}
export function bytesOf(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function base64Bytes(s: string): Uint8Array {
  let c = s.replace(/[^A-Za-z0-9+/]/g, "");
  if (c.length % 4 === 1) c = c.slice(0, -1);
  while (c.length % 4) c += "=";
  try { return bytesOf(atob(c)); } catch { return new Uint8Array(); }
}

function qpBytes(s: string, header = false): Uint8Array {
  if (header) s = s.replace(/_/g, " ");
  s = s.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(s.charCodeAt(i) & 0xff);
  }
  return new Uint8Array(out);
}

/// RFC 2047：=?charset?B/Q?...?=（相邻的编码字之间的空白去掉；同一字符集的连续编码字合在一起解，免得多字节字符被切开）
export function decodeWords(raw: string): string {
  const re = /=\?([^?\s]+)\?([BbQq])\?([^?]*)\?=/g;
  const parts: { cs: string; bytes: Uint8Array } [] = [];
  let out = "", last = 0, m: RegExpExecArray | null;
  const flush = () => {
    if (!parts.length) return;
    const total = new Uint8Array(parts.reduce((n, p) => n + p.bytes.length, 0));
    let o = 0;
    for (const p of parts) { total.set(p.bytes, o); o += p.bytes.length; }
    out += decodeBytes(total, parts[0].cs);
    parts.length = 0;
  };
  while ((m = re.exec(raw))) {
    const between = raw.slice(last, m.index);
    if (!(parts.length && /^\s*$/.test(between))) { flush(); out += rawText(between); }
    const cs = m[1].split("*")[0];
    if (parts.length && parts[0].cs.toLowerCase() !== cs.toLowerCase()) flush();
    parts.push({ cs, bytes: m[2].toUpperCase() === "B" ? base64Bytes(m[3]) : qpBytes(m[3], true) });
    last = re.lastIndex;
  }
  flush();
  return out + rawText(raw.slice(last));
}

/// 没编码的头部：有的服务器直接放 8 位 UTF-8（或 GBK）字节
function rawText(s: string): string {
  if (!/[\x80-\xff]/.test(s)) return s;
  return decodeBytes(bytesOf(s), "utf-8");
}

/// 头部 → 小写名 → 值（折行已展开、未解码）；返回正文开始的位置
export function splitHeaders(raw: string): { headers: Map<string, string[]>; body: string } {
  const m = /\r?\n\r?\n/.exec(raw);
  const head = m ? raw.slice(0, m.index) : raw;
  const body = m ? raw.slice(m.index + m[0].length) : "";
  const headers = new Map<string, string[]>();
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    headers.set(k, [...(headers.get(k) ?? []), line.slice(i + 1).trim()]);
  }
  return { headers, body };
}

const h1 = (h: Map<string, string[]>, k: string) => h.get(k)?.[0] ?? null;

/// Content-Type 之类：主值 + 参数（支持 RFC 2231 的 name*=utf-8''... 和 name*0=）
export function parseParams(v: string | null): { value: string; params: Record<string, string> } {
  if (!v) return { value: "", params: {} };
  const parts: string[] = [];
  let cur = "", q = false;
  for (const c of v) {
    if (c === '"') q = !q;
    if (c === ";" && !q) { parts.push(cur); cur = ""; } else cur += c;
  }
  parts.push(cur);
  const params: Record<string, string> = {};
  const ext: Record<string, string[]> = {};
  for (const p of parts.slice(1)) {
    const i = p.indexOf("=");
    if (i < 0) continue;
    const k = p.slice(0, i).trim().toLowerCase();
    let val = p.slice(i + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/\\(.)/g, "$1");
    const m = /^([^*]+)\*(\d+)?(\*)?$/.exec(k);
    if (m) { (ext[m[1]] ??= [])[Number(m[2] ?? 0)] = (m[3] || (!m[2] && k.endsWith("*")) ? "\u0001" : "") + val; continue; }
    params[k] = decodeWords(val);
  }
  for (const [k, segs] of Object.entries(ext)) {
    const joined = segs.map((s) => s ?? "").join("");
    const encoded = segs.some((s) => s?.startsWith("\u0001"));
    const text = joined.replace(/\u0001/g, "");
    if (encoded) {
      const m = /^([^']*)'[^']*'(.*)$/.exec(text);
      const cs = m ? m[1] || "utf-8" : "utf-8";
      const data = m ? m[2] : text;
      params[k] = decodeBytes(bytesOf(decodeURIComponentBytes(data)), cs);
    } else params[k] = text;
  }
  return { value: parts[0].trim().toLowerCase(), params };
}

function decodeURIComponentBytes(s: string): string {
  return s.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/// "张三" <zhang@x.com>, li@y.com → 地址列表
export function parseAddresses(v: string | null): Address[] {
  if (!v) return [];
  const out: Address[] = [];
  const items: string[] = [];
  let cur = "", q = false, angle = 0;
  for (const c of v) {
    if (c === '"') q = !q;
    if (!q && c === "<") angle++;
    if (!q && c === ">") angle = Math.max(0, angle - 1);
    if (c === "," && !q && !angle) { items.push(cur); cur = ""; } else cur += c;
  }
  items.push(cur);
  for (const it of items) {
    const s = it.trim();
    if (!s) continue;
    const m = /^(.*)<([^>]+)>\s*$/.exec(s);
    if (m) {
      const name = decodeWords(m[1].trim().replace(/^"|"$/g, "").replace(/\\(.)/g, "$1")).trim();
      out.push({ name, email: m[2].trim().toLowerCase() });
    } else if (s.includes("@")) {
      const c = /\(([^)]*)\)/.exec(s);
      out.push({ name: c ? decodeWords(c[1]) : "", email: s.replace(/\([^)]*\)/g, "").trim().toLowerCase() });
    }
  }
  return out;
}

const msgIds = (v: string | null) => (v?.match(/<[^>]+>/g) ?? []).map((x) => x.toLowerCase());

/// 一段正文（单个 MIME 部分）解码成字节
function partBytes(body: string, cte: string | null): Uint8Array {
  const t = (cte ?? "").toLowerCase().trim();
  if (t === "base64") return base64Bytes(body);
  if (t === "quoted-printable") return qpBytes(body);
  return bytesOf(body);
}

interface Walk {
  plain: string[];
  html: string[];
  attachments: string[];
  dsn?: DeliveryStatusInfo;
}

function parseDsnFields(raw: string, out: DeliveryStatusInfo) {
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const blk of blocks) {
    if (!blk.trim()) continue;
    const { headers } = splitHeaders(blk + "\r\n\r\n");
    const action = h1(headers, "action")?.trim().toLowerCase();
    const status = h1(headers, "status")?.trim();
    const recip = h1(headers, "final-recipient") ?? h1(headers, "original-recipient");
    const diag = h1(headers, "diagnostic-code")?.trim();
    const origId = msgIds(h1(headers, "original-message-id") ?? h1(headers, "message-id"))[0];
    const recipEmail = recip
      ? /(?:rfc822\s*;\s*)?([a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9-]+\.)+[a-z]{2,63})/i.exec(recip)?.[1]?.toLowerCase()
      : undefined;
    if (action && !out.action) out.action = action;
    if (status && !out.status) out.status = status;
    if (diag && !out.diagnosticCode) out.diagnosticCode = diag;
    if (origId && !out.originalMessageId) out.originalMessageId = origId;
    if (recipEmail && !out.finalRecipient) out.finalRecipient = recipEmail;
    if (recipEmail || status || action) {
      out.recipients = out.recipients ?? [];
      out.recipients.push({
        ...(action ? { action } : {}),
        ...(status ? { status } : {}),
        ...(recipEmail ? { finalRecipient: recipEmail } : {}),
        ...(diag ? { diagnosticCode: diag } : {}),
      });
    }
  }
}

function walk(raw: string, w: Walk, depth = 0, inReport = false) {
  const { headers, body } = splitHeaders(raw);
  const ct = parseParams(h1(headers, "content-type") ?? "text/plain");
  const disp = parseParams(h1(headers, "content-disposition"));
  const name = disp.params.filename ?? ct.params.name;
  if (ct.value.startsWith("multipart/") && ct.params.boundary && depth < 8) {
    const isReport = inReport || ct.value === "multipart/report";
    const b = "--" + ct.params.boundary;
    const segs = body.split(new RegExp(`(?:^|\\r?\\n)${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*(?=\\r?\\n|$)`));
    for (const s of segs.slice(1)) {
      const part = s.replace(/^\r?\n/, "");
      if (part.trim()) walk(part, w, depth + 1, isReport);
    }
    return;
  }
  if (ct.value === "message/delivery-status") {
    const decoded = decodeBytes(partBytes(body, h1(headers, "content-transfer-encoding")), ct.params.charset);
    w.dsn = w.dsn ?? {};
    parseDsnFields(decoded, w.dsn);
    return;
  }
  if (ct.value === "text/rfc822-headers" || (ct.value === "message/rfc822" && depth < 8)) {
    const decoded = decodeBytes(partBytes(body, h1(headers, "content-transfer-encoding")), ct.params.charset);
    if (inReport || ct.value === "text/rfc822-headers") {
      const inner = splitHeaders(decoded);
      const innerId = msgIds(h1(inner.headers, "message-id"))[0];
      if (innerId) {
        w.dsn = w.dsn ?? {};
        if (!w.dsn.originalMessageId) w.dsn.originalMessageId = innerId;
      }
      if (ct.value === "message/rfc822") walk(decoded, w, depth + 1, inReport);
    } else if (name) {
      w.attachments.push(name);
    }
    return;
  }
  if (disp.value === "attachment" || (name && !ct.value.startsWith("text/"))) {
    if (name) w.attachments.push(name);
    return;
  }
  if (ct.value === "text/plain" || ct.value === "") w.plain.push(decodeBytes(partBytes(body, h1(headers, "content-transfer-encoding")), ct.params.charset));
  else if (ct.value === "text/html") w.html.push(decodeBytes(partBytes(body, h1(headers, "content-transfer-encoding")), ct.params.charset));
  else if (name) w.attachments.push(name);
}

/// 原始邮件（按 latin1 读进来的字符串）→ 解析结果
export function parseMail(raw: string): ParsedMail {
  const { headers } = splitHeaders(raw);
  const w: Walk = { plain: [], html: [], attachments: [] };
  walk(raw, w);
  const g = (k: string) => h1(headers, k);
  const subject = decodeWords(g("subject") ?? "").replace(/\s+/g, " ").trim();
  const text = w.plain.join("\n\n").trim() || htmlToText(w.html.join("\n"));
  const date = g("date") ? Date.parse(g("date")!.replace(/\s*\([^)]*\)\s*$/, "")) : NaN;
  const prec = (g("precedence") ?? "").toLowerCase();
  const hasDsnStatus = !!(w.dsn && (w.dsn.action || w.dsn.status || w.dsn.finalRecipient || w.dsn.recipients?.length));
  return {
    messageId: msgIds(g("message-id"))[0] ?? null,
    inReplyTo: msgIds(g("in-reply-to"))[0] ?? null,
    references: msgIds(g("references")),
    subject,
    from: parseAddresses(g("from"))[0] ?? null,
    replyTo: parseAddresses(g("reply-to"))[0] ?? null,
    to: parseAddresses((headers.get("to") ?? []).join(", ")),
    cc: parseAddresses((headers.get("cc") ?? []).join(", ")),
    date: Number.isFinite(date) ? date : null,
    bulk: headers.has("list-unsubscribe") || headers.has("list-id") || prec === "bulk" || prec === "list" || prec === "junk",
    auto: /^auto-/i.test(g("auto-submitted") ?? "") || headers.has("x-autoreply") || headers.has("x-autorespond"),
    // 转发的邮件保留引用部分（要看的正是被转发的内容）
    text: cleanText(text, /^(fwd?|fw|转发)\s*[:：]/i.test(subject)),
    attachments: w.attachments,
    headers,
    ...(hasDsnStatus ? { dsn: w.dsn } : {}),
  };
}

/// 正文整理：去掉引用的旧邮件（「> 」开头的行、「在 … 写道：」之后）和多余空行
export function cleanText(s: string, keepQuoted = false): string {
  const lines = s.replace(/\r\n?/g, "\n").replace(/ /g, " ").split("\n");
  const out: string[] = [];
  for (const l of lines) {
    if (!keepQuoted && /^(On .{4,200} wrote:|在 .{4,200}写道[:：]|-{2,}\s*(Original Message|原始邮件)\s*-{2,}|_{10,}|发件人[:：].{1,200}$|From:\s.{1,200}$)/i.test(l.trim()) && out.join("").trim()) break;
    if (!keepQuoted && /^\s*>/.test(l)) continue;
    out.push(l.replace(/[ \t]+$/g, ""));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
