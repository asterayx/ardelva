// 最小的 IMAP 客户端（RFC 3501）：只读（EXAMINE），登录、按 UID 找新邮件、取原文。
// 连接由外面传进来（线上和私有化部署用 cloudflare:sockets 的 connect，测试用内存里的模拟服务器）。
// 数据按 latin1 逐字节读成字符串，邮件原文再交给 mime.ts 按字符集解码。

import { bytesOf, latin1 } from "./mime";

export interface ImapSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): unknown;
  startTls?(): ImapSocket;
}
export type Connector = (host: string, port: number, tls: boolean | "starttls") => ImapSocket | Promise<ImapSocket>;

export class ImapError extends Error {
  /// 用户名密码不对（不用重试）
  auth = false;
}

/// 解析出来的值：原子 / 字符串都是 string，NIL 是 null，括号是数组
export type Token = string | null | Token[];

export interface FetchedMessage {
  uid: number;
  raw: string;
  flags: string[];
  internalDate: number | null;
  /// Gmail 的会话 ID（十进制字符串）
  thrid: string | null;
}

const TIMEOUT = 30_000;

export class ImapClient {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buf = "";
  private tag = 0;
  caps = new Set<string>();

  private constructor(private sock: ImapSocket) {
    this.reader = sock.readable.getReader();
    this.writer = sock.writable.getWriter();
  }

  /// 连接并登录
  static async open(connect: Connector, o: { host: string; port: number; tls: boolean; username: string; password: string }): Promise<ImapClient> {
    let c: ImapClient;
    try {
      c = new ImapClient(await connect(o.host, o.port, o.tls));
    } catch (e) {
      throw new ImapError(`连不上 ${o.host}:${o.port}：${(e as Error).message}`);
    }
    try {
      const greet = await c.readResponse();
      if (/^\* BYE/i.test(greet)) throw new ImapError(`服务器拒绝连接：${greet.slice(6, 200)}`);
      if (/^\* PREAUTH/i.test(greet)) { await c.capability(); return c; }
      await c.capability();
      // 用户名或密码有非 ASCII 字符时用 AUTHENTICATE PLAIN（UTF-8），否则 LOGIN
      const ascii = /^[\x20-\x7e]*$/.test(o.username + o.password);
      const plain = btoa(latin1(new TextEncoder().encode(`\0${o.username}\0${o.password}`)));
      const r = ascii ? await c.command(`LOGIN ${quote(o.username)} ${quote(o.password)}`) : await c.command("AUTHENTICATE PLAIN", plain);
      if (!r.ok) {
        const e = new ImapError(`登录失败：${r.text || "用户名或密码不对"}`);
        e.auth = true;
        throw e;
      }
      // 登录后能力可能变了；网易邮箱要求先发 ID，不然 SELECT 会报 Unsafe Login
      const caps = /\[CAPABILITY ([^\]]+)\]/i.exec(r.text);
      if (caps) c.caps = new Set(caps[1].toUpperCase().split(/\s+/)); else await c.capability();
      if (c.caps.has("ID")) await c.command('ID ("name" "Ardelva" "version" "1.0" "vendor" "Ardelva")');
      return c;
    } catch (e) {
      c.close();
      if (e instanceof ImapError) throw e;
      throw new ImapError(`连接 ${o.host} 出错：${(e as Error).message}`);
    }
  }

  get gmail() { return this.caps.has("X-GM-EXT-1"); }

  close() {
    try { void this.writer.close().catch(() => undefined); } catch { /* 已经关了 */ }
    try { this.sock.close(); } catch { /* 已经关了 */ }
  }

  async logout() {
    try { await this.command("LOGOUT"); } catch { /* 无所谓 */ }
    this.close();
  }

  private async capability() {
    const r = await this.command("CAPABILITY");
    const line = r.untagged.find((u) => /^\* CAPABILITY /i.test(u));
    if (line) this.caps = new Set(line.slice(13).trim().toUpperCase().split(/\s+/));
  }

  /// 只读打开文件夹，返回 UIDVALIDITY、UIDNEXT、邮件数
  async examine(box = "INBOX"): Promise<{ uidValidity: number; uidNext: number | null; exists: number }> {
    const r = await this.command(`EXAMINE ${quote(box)}`);
    if (!r.ok) throw new ImapError(`打不开${box === "INBOX" ? "收件箱" : `文件夹 ${decodeMUtf7(box)}`}：${r.text}`);
    const all = r.untagged.join("\n") + "\n" + r.text;
    const num = (re: RegExp) => { const m = re.exec(all); return m ? Number(m[1]) : null; };
    return { uidValidity: num(/UIDVALIDITY (\d+)/i) ?? 0, uidNext: num(/UIDNEXT (\d+)/i), exists: num(/\* (\d+) EXISTS/i) ?? 0 };
  }

  /// 所有文件夹：名字（服务器上的原样，中文是 modified UTF-7）和属性（\Sent 等）
  async list(): Promise<{ name: string; flags: string[] }[]> {
    const r = await this.command('LIST "" "*"');
    if (!r.ok) throw new ImapError(`列文件夹失败：${r.text}`);
    const out: { name: string; flags: string[] }[] = [];
    for (const u of r.untagged) {
      const m = /^\* LIST /i.exec(u);
      if (!m) continue;
      const t = parseTokens(u.slice(m[0].length));
      if (t.length < 3) continue;
      out.push({ name: String(t[2] ?? ""), flags: Array.isArray(t[0]) ? t[0].map(String) : [] });
    }
    return out;
  }

  /// 「已发送」文件夹：先看 \Sent 属性（RFC 6154），再按常见名字找
  async sentFolder(): Promise<string | null> {
    const boxes = await this.list().catch(() => []);
    const special = boxes.find((b) => b.flags.some((f) => f.toLowerCase() === "\\sent"));
    if (special) return special.name;
    const names = /^(sent|sent messages|sent items|sent mail|已发送|已发送邮件|已发邮件)$/i;
    return boxes.find((b) => names.test(decodeMUtf7(b.name).split(/[/.]/).pop() ?? ""))?.name ?? null;
  }

  /// UID SEARCH；返回从小到大的 UID
  async search(criteria: string): Promise<number[]> {
    const r = await this.command(`UID SEARCH ${criteria}`);
    if (!r.ok) throw new ImapError(`搜索失败：${r.text}`);
    const out = new Set<number>();
    for (const u of r.untagged) {
      const m = /^\* SEARCH\b(.*)$/i.exec(u);
      if (m) for (const x of m[1].trim().split(/\s+/)) if (/^\d+$/.test(x)) out.add(Number(x));
    }
    return [...out].sort((a, b) => a - b);
  }

  /// 取邮件原文（最多 maxBytes 字节，太大的只取开头）
  async fetch(uids: number[], maxBytes = 256 * 1024): Promise<FetchedMessage[]> {
    if (!uids.length) return [];
    const items = `UID FLAGS INTERNALDATE BODY.PEEK[]<0.${maxBytes}>${this.gmail ? " X-GM-THRID" : ""}`;
    const r = await this.command(`UID FETCH ${uids.join(",")} (${items})`);
    if (!r.ok) throw new ImapError(`取邮件失败：${r.text}`);
    const out: FetchedMessage[] = [];
    for (const u of r.untagged) {
      const m = /^\* \d+ FETCH /i.exec(u);
      if (!m) continue;
      const list = parseTokens(u.slice(m[0].length))[0];
      if (!Array.isArray(list)) continue;
      const msg: FetchedMessage = { uid: 0, raw: "", flags: [], internalDate: null, thrid: null };
      for (let i = 0; i + 1 < list.length; i += 2) {
        const k = String(list[i] ?? "").toUpperCase(), v = list[i + 1];
        if (k === "UID") msg.uid = Number(v);
        else if (k === "FLAGS" && Array.isArray(v)) msg.flags = v.map(String);
        else if (k === "INTERNALDATE" && typeof v === "string") msg.internalDate = Date.parse(v.replace(/^(\d+)-(\w+)-(\d+)/, "$2 $1 $3")) || null;
        else if (k.startsWith("BODY[") && typeof v === "string") msg.raw = v;
        else if (k === "X-GM-THRID") msg.thrid = v == null ? null : String(v);
      }
      if (msg.uid && uids.includes(msg.uid)) out.push(msg);
    }
    return out.sort((a, b) => a.uid - b.uid);
  }

  // MARK: 收发

  /// 发命令，读到对应的结束行；返回未标记的回应（字面量已经内联）
  async command(cmd: string, continuation?: string): Promise<{ ok: boolean; text: string; untagged: string[] }> {
    const tag = `A${++this.tag}`;
    await this.write(`${tag} ${cmd}\r\n`);
    const untagged: string[] = [];
    for (;;) {
      const resp = await this.readResponse();
      if (resp.startsWith(tag + " ")) {
        const rest = resp.slice(tag.length + 1);
        const ok = /^OK\b/i.test(rest);
        return { ok, text: rest.replace(/^(OK|NO|BAD)\s*/i, "").trim(), untagged };
      }
      if (resp.startsWith("+")) {
        // 服务器要后续数据（AUTHENTICATE）：有就发，没有就取消
        await this.write(continuation !== undefined ? `${continuation}\r\n` : "*\r\n");
        continuation = undefined;
        continue;
      }
      untagged.push(resp);
    }
  }

  private async write(s: string) {
    await withTimeout(this.writer.write(bytesOf(s)), "发送超时");
  }

  private async more(): Promise<void> {
    const r = await withTimeout(this.reader.read(), "服务器长时间没有响应");
    if (r.done) throw new ImapError("服务器断开了连接");
    this.buf += latin1(r.value);
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf("\r\n");
      if (i >= 0) { const l = this.buf.slice(0, i); this.buf = this.buf.slice(i + 2); return l; }
      if (this.buf.length > 4 * 1024 * 1024) throw new ImapError("回应太长");
      await this.more();
    }
  }

  private async readBytes(n: number): Promise<string> {
    while (this.buf.length < n) await this.more();
    const s = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return s;
  }

  /// 一个完整的回应：一行，以 {n} 结尾的要接着读 n 字节字面量和后面的行。字面量保留成 {n}\r\n<数据>，parseTokens 认得
  async readResponse(): Promise<string> {
    let out = "";
    for (;;) {
      const line = await this.readLine();
      out += line;
      const m = /\{(\d+)\+?\}$/.exec(line);
      if (!m) return out;
      // 字面量长度由服务器给出：一次回应合计不超过 MAX_RESPONSE（我们取邮件时本来就限制了每封的字节数）
      const n = Number(m[1]);
      if (out.length + n > MAX_RESPONSE) throw new ImapError("回应太大");
      out += "\r\n" + await this.readBytes(n);
    }
  }
}

/// 一次回应（含字面量）最多多少字节
const MAX_RESPONSE = 64 * 1024 * 1024;

async function withTimeout<T>(p: Promise<T>, msg: string, ms = TIMEOUT): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new ImapError(msg)), ms); })]);
  } finally {
    if (t !== undefined) clearTimeout(t);
  }
}

/// IMAP 带引号的字符串（只用于 ASCII；非 ASCII 的登录信息走 AUTHENTICATE PLAIN）
export function quote(s: string): string {
  return `"${s.replace(/(["\\])/g, "\\$1")}"`;
}

/// 解析回应里的值：(a b (c)) "str" {3}\r\nabc NIL atom BODY[]<0>
export function parseTokens(s: string): Token[] {
  let i = 0;
  const parseList = (end: string | null): Token[] => {
    const out: Token[] = [];
    while (i < s.length) {
      const c = s[i];
      if (c === " " || c === "\r" || c === "\n") { i++; continue; }
      if (end && c === end) { i++; return out; }
      if (c === "(") { i++; out.push(parseList(")")); continue; }
      if (c === '"') {
        let v = "";
        i++;
        while (i < s.length && s[i] !== '"') { if (s[i] === "\\") i++; v += s[i++]; }
        i++;
        out.push(v);
        continue;
      }
      if (c === "{") {
        const m = /^\{(\d+)\+?\}\r\n/.exec(s.slice(i, i + 24));
        if (m) {
          i += m[0].length;
          out.push(s.slice(i, i + Number(m[1])));
          i += Number(m[1]);
          continue;
        }
      }
      // 原子：遇到空白或括号结束，但 [...] 里的内容整体算进去（BODY[HEADER.FIELDS (A B)]）
      let v = "", depth = 0;
      while (i < s.length) {
        const ch = s[i];
        if (ch === "[") depth++;
        if (ch === "]") depth--;
        if (depth <= 0 && (ch === " " || ch === "(" || ch === ")" || ch === "\r" || ch === "\n")) break;
        v += ch;
        i++;
      }
      out.push(v.toUpperCase() === "NIL" ? null : v);
    }
    return out;
  };
  return parseList(null);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/// SEARCH SINCE 用的日期：5-Dec-2026
export function imapDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

/// 文件夹名的 modified UTF-7（RFC 3501）：&...- 里是 UTF-16 的 base64（/ 写成 ,），&- 是 &
export function decodeMUtf7(s: string): string {
  return s.replace(/&([^-]*)-/g, (_, b: string) => {
    if (!b) return "&";
    let x = b.replace(/,/g, "/");
    while (x.length % 4) x += "=";
    let bin: string;
    try { bin = atob(x); } catch { return `&${b}-`; }
    let out = "";
    for (let i = 0; i + 1 < bin.length; i += 2) out += String.fromCharCode((bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1));
    return out;
  });
}
