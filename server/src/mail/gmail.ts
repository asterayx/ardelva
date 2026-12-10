// Gmail API（只读权限 gmail.readonly，授权见 src/google/auth.ts）：列出收件箱的新邮件、取邮件内容。
// 取的是 format=full（正文按部分给出，附件只有名字和 id，不下载），再拼回 MIME 文本交给 mime.ts 解析，和 IMAP 走同一套处理。

import { GoogleError, type Fetcher } from "../google/auth";
import type { FetchedMessage } from "./imap";
import { latin1 } from "./mime";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate?: string;
  /// Gmail 给的正文开头一小段
  snippet?: string;
  payload?: GmailPart;
}

/// Gmail 的推广 / 社交 / 论坛分类：标题里没有关键词就不交给模型
export const GMAIL_SKIP_LABELS = ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"];

export class GmailClient {
  constructor(private token: () => Promise<string>, private fetcher: Fetcher = (u, i) => fetch(u, { ...i, signal: i?.signal ?? AbortSignal.timeout(60_000) })) {}

  private async get(path: string): Promise<any> {
    const res = await this.fetcher(API + path, { method: "GET", headers: { authorization: `Bearer ${await this.token()}` } });
    const j = await res.json().catch(() => ({})) as any;
    if (!res.ok) {
      const msg: string = j.error?.message ?? String(res.status);
      if (res.status === 401) throw new GoogleError("Google 授权已失效，请在设置里重新连接 Google", 401);
      if (res.status === 403 && /has not been used|is disabled/i.test(msg)) throw new GoogleError("服务器的 Google 应用还没有启用 Gmail API（Google Cloud 控制台 → API 和服务 → 启用 Gmail API）", 403);
      if (res.status === 403 && /insufficient/i.test(msg)) throw new GoogleError("没有读取邮件的权限，请在设置里重新连接 Google 并勾选「查看您的电子邮件」", 403);
      throw new GoogleError(`Gmail：${msg}`, res.status);
    }
    return j;
  }

  /// 符合查询条件的邮件 id（新的在前），最多 max 封
  async list(q: string, max: number): Promise<string[]> {
    const out: string[] = [];
    let page: string | undefined;
    do {
      const p = new URLSearchParams({ q, maxResults: String(Math.min(100, max - out.length)) });
      if (page) p.set("pageToken", page);
      const j = await this.get(`/messages?${p}`);
      for (const m of j.messages ?? []) out.push(String(m.id));
      page = j.nextPageToken;
    } while (page && out.length < max);
    return out;
  }

  /// 只要头部（判断回复用）
  async metadata(id: string): Promise<GmailMessage> {
    const h = ["Message-ID", "In-Reply-To", "References", "Date", "Subject", "From", "To"].map((x) => `metadataHeaders=${x}`).join("&");
    return this.get(`/messages/${encodeURIComponent(id)}?format=metadata&${h}`);
  }

  async message(id: string): Promise<GmailMessage> {
    return this.get(`/messages/${encodeURIComponent(id)}?format=full`);
  }
}

const b64urlToB64 = (s: string) => s.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
const utf8Latin1 = (s: string) => latin1(new TextEncoder().encode(s));

/// format=full 的结构 → MIME 文本（latin1 字符串，和 IMAP 取回来的一样）。正文统一写成 base64，原来的字符集不变
export function gmailToRaw(p: GmailPart, depth = 0): string {
  const headers = (p.headers ?? []).filter((h) => !/^content-transfer-encoding$/i.test(h.name));
  const multipart = (p.mimeType ?? "").startsWith("multipart/") && p.parts?.length && depth < 8;
  const lines: string[] = [];
  const boundary = `=_ardelva_${depth}_${Math.random().toString(36).slice(2, 10)}`;
  for (const h of headers) {
    if (multipart && /^content-type$/i.test(h.name)) continue;
    lines.push(`${h.name}: ${utf8Latin1(h.value.replace(/\r?\n/g, " "))}`);
  }
  if (multipart) {
    lines.push(`Content-Type: ${p.mimeType}; boundary="${boundary}"`);
    const body = p.parts!.map((c) => `--${boundary}\r\n${gmailToRaw(c, depth + 1)}`).join("\r\n");
    return `${lines.join("\r\n")}\r\n\r\n${body}\r\n--${boundary}--\r\n`;
  }
  if (!headers.some((h) => /^content-type$/i.test(h.name))) lines.push(`Content-Type: ${p.mimeType || "text/plain"}${p.filename ? `; name="${utf8Latin1(p.filename)}"` : ""}`);
  lines.push("Content-Transfer-Encoding: base64");
  const data = p.body?.data ? b64urlToB64(p.body.data).replace(/(.{76})/g, "$1\r\n") : "";
  return `${lines.join("\r\n")}\r\n\r\n${data}\r\n`;
}

/// Gmail API 的邮件 → 和 IMAP 一样的结构（uid 用收到的时间，thrid 换成十进制，和 IMAP 的 X-GM-THRID 一致）
export function gmailFetched(m: GmailMessage): FetchedMessage & { gid: string } {
  const at = Number(m.internalDate) || Date.now();
  let thrid: string | null = null;
  try { thrid = m.threadId ? BigInt("0x" + m.threadId).toString() : null; } catch { /* 不是十六进制 */ }
  return { uid: at, raw: m.payload ? gmailToRaw(m.payload) : "", flags: [], internalDate: at, thrid, gid: m.id };
}
