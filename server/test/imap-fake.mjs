// 模拟 IMAP 服务器（测试用）：LOGIN / AUTHENTICATE PLAIN、ID、EXAMINE、UID SEARCH（SINCE、UID 范围、Gmail 的 X-GM-RAW 分类）、
// UID FETCH（BODY.PEEK[]<0.n>、FLAGS、INTERNALDATE、X-GM-THRID）、LIST（收件箱 + 已发送）、LOGOUT。
// 单元测试用 fakeConnector（内存里的流），私有化部署端到端测试用 startImapServer（真的 TCP 端口）。
import net from "node:net";

/**
 * @typedef {{ uid: number, raw: string, date?: number, thrid?: string, category?: string }} FakeMessage
 * @typedef {{ users: Record<string, string>, messages: FakeMessage[], sent?: FakeMessage[], sentName?: string, sentFlag?: boolean, uidValidity?: number, gmail?: boolean, log?: string[] }} FakeMailbox
 */

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** 一个连接：收到字节、回字节 */
export function imapSession(box, send) {
  let buf = Buffer.alloc(0);
  let authed = false;
  let pendingAuth = null;
  // 当前打开的文件夹
  let msgs = box.messages;
  const sentName = box.sentName ?? "Sent Messages";
  const caps = () => `IMAP4rev1 ID AUTH=PLAIN${box.gmail ? " X-GM-EXT-1" : ""}`;
  const out = (s) => send(Buffer.isBuffer(s) ? s : Buffer.from(s, "utf8"));
  out(`* OK [CAPABILITY ${caps()}] fake ready\r\n`);

  const uidSet = (spec, max) => {
    const all = new Set();
    for (const part of spec.split(",")) {
      const [a, b] = part.split(":");
      const lo = a === "*" ? max : Number(a), hi = b === undefined ? lo : b === "*" ? max : Number(b);
      for (const m of msgs) if (m.uid >= Math.min(lo, hi) && m.uid <= Math.max(lo, hi)) all.add(m.uid);
      // RFC 3501：n:* 在 n 大于最大 UID 时也返回最后一封
      if (b === "*" && !msgs.some((m) => m.uid >= lo) && msgs.length) all.add(max);
    }
    return all;
  };

  const handle = (line) => {
    box.log?.push(line.replace(/^(\S+ LOGIN \S+ ).*/i, "$1***"));
    if (pendingAuth) {
      const tag = pendingAuth; pendingAuth = null;
      const [, user, pass] = Buffer.from(line, "base64").toString("utf8").split("\0");
      if (box.users[user] === pass) { authed = true; out(`${tag} OK [CAPABILITY ${caps()}] authenticated\r\n`); }
      else out(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
      return;
    }
    const m = /^(\S+) (.*)$/.exec(line);
    if (!m) return;
    const [, tag, rest] = m;
    const cmd = rest.split(" ")[0].toUpperCase();
    const max = Math.max(0, ...msgs.map((x) => x.uid));
    if (cmd === "CAPABILITY") { out(`* CAPABILITY ${caps()}\r\n${tag} OK done\r\n`); return; }
    if (cmd === "NOOP") { out(`${tag} OK\r\n`); return; }
    if (cmd === "LOGOUT") { out(`* BYE bye\r\n${tag} OK\r\n`); return "close"; }
    if (cmd === "LOGIN") {
      const q = [...rest.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1].replace(/\\(.)/g, "$1"));
      if (box.users[q[0]] === q[1]) { authed = true; out(`${tag} OK [CAPABILITY ${caps()}] logged in\r\n`); }
      else out(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
      return;
    }
    if (cmd === "AUTHENTICATE") { pendingAuth = tag; out("+ \r\n"); return; }
    if (!authed) { out(`${tag} BAD not authenticated\r\n`); return; }
    if (cmd === "ID") { out(`* ID ("name" "fake")\r\n${tag} OK\r\n`); return; }
    if (cmd === "LIST") {
      const q = (n) => `"${n.replace(/"/g, '\\"')}"`;
      out(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren${box.sentFlag === false ? "" : " \\Sent"}) "/" ${q(sentName)}\r\n* LIST (\\HasNoChildren \\Trash) "/" "Trash"\r\n${tag} OK done\r\n`);
      return;
    }
    if (cmd === "EXAMINE" || cmd === "SELECT") {
      const name = (/^\S+ "?(.*?)"?$/.exec(rest) ?? [])[1] ?? "INBOX";
      if (name.toUpperCase() === "INBOX") msgs = box.messages;
      else if (name === sentName) msgs = box.sent ?? [];
      else { out(`${tag} NO no such mailbox\r\n`); return; }
      const max = Math.max(0, ...msgs.map((x) => x.uid));
      out(`* ${msgs.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY ${box.uidValidity ?? 1}] ok\r\n* OK [UIDNEXT ${max + 1}] ok\r\n${tag} OK [READ-ONLY] done\r\n`);
      return;
    }
    const s = /^UID SEARCH (.*)$/i.exec(rest);
    if (s) {
      let set = new Set(msgs.map((x) => x.uid));
      const crit = s[1];
      const since = /SINCE (\d+)-(\w+)-(\d+)/i.exec(crit);
      if (since) {
        const t = Date.UTC(Number(since[3]), MONTHS[since[2].toLowerCase()], Number(since[1]));
        set = new Set([...set].filter((u) => (msgs.find((x) => x.uid === u).date ?? Date.now()) >= t));
      }
      const range = /UID (\S+)/i.exec(crit);
      if (range) { const r = uidSet(range[1], max); set = new Set([...set].filter((u) => r.has(u))); }
      const raw = /X-GM-RAW "([^"]*)"/i.exec(crit);
      if (raw) {
        if (!box.gmail) { out(`${tag} BAD unknown\r\n`); return; }
        const cats = [...raw[1].matchAll(/category:(\w+)/g)].map((x) => x[1]);
        set = new Set([...set].filter((u) => cats.includes(msgs.find((x) => x.uid === u).category ?? "")));
      }
      out(`* SEARCH${[...set].sort((a, b) => a - b).map((u) => " " + u).join("")}\r\n${tag} OK done\r\n`);
      return;
    }
    const f = /^UID FETCH (\S+) \((.*)\)$/i.exec(rest);
    if (f) {
      const set = uidSet(f[1], max);
      const limit = /BODY\.PEEK\[\]<0\.(\d+)>/i.exec(f[2]);
      msgs.forEach((msg, i) => {
        if (!set.has(msg.uid)) return;
        let body = Buffer.from(msg.raw.replace(/\r?\n/g, "\r\n"), "utf8");
        if (limit) body = body.subarray(0, Number(limit[1]));
        const extra = box.gmail ? ` X-GM-THRID ${msg.thrid ?? String(1_700_000_000_000 + msg.uid)}` : "";
        out(Buffer.concat([
          Buffer.from(`* ${i + 1} FETCH (UID ${msg.uid} FLAGS (\\Seen) INTERNALDATE "05-Dec-2026 10:00:00 +0000"${extra} BODY[]<0> {${body.length}}\r\n`),
          body,
          Buffer.from(")\r\n"),
        ]));
      });
      out(`${tag} OK done\r\n`);
      return;
    }
    out(`${tag} BAD unknown command\r\n`);
  };

  return {
    receive(chunk) {
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      for (;;) {
        const i = buf.indexOf("\r\n");
        if (i < 0) return;
        const line = buf.subarray(0, i).toString("utf8");
        buf = buf.subarray(i + 2);
        if (handle(line) === "close") return "close";
      }
    },
  };
}

/** 单元测试：Connector（host、port、tls 被记下来，连接在内存里） */
export function fakeConnector(box, opened = []) {
  return (host, port, tls) => {
    opened.push({ host, port, tls });
    let toClient;
    const readable = new ReadableStream({ start(c) { toClient = c; } });
    let closed = false;
    const session = imapSession(box, (b) => { if (!closed) toClient.enqueue(new Uint8Array(b)); });
    const writable = new WritableStream({
      write(chunk) {
        if (session.receive(chunk) === "close" && !closed) { closed = true; toClient.close(); }
      },
    });
    return { readable, writable, close() { if (!closed) { closed = true; try { toClient.close(); } catch { /* 已关 */ } } } };
  };
}

/** 端到端测试：在本机端口上跑（明文，只给 localhost 用） */
export function startImapServer(box, port = 0) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => {
      const session = imapSession(box, (b) => sock.write(b));
      sock.on("data", (d) => { if (session.receive(d) === "close") sock.end(); });
      sock.on("error", () => undefined);
    });
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve({ port: srv.address().port, close: () => srv.close() }));
  });
}

/** 拼一封邮件 */
export function makeMail({ from, to = "me@example.com", subject, body, date = "Sat, 05 Dec 2026 10:00:00 +0800", messageId, inReplyTo, references, headers = "", html = false, charset = "utf-8" }) {
  const enc = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);
  const head = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${enc(subject)}`,
    `Date: ${date}`,
    `Message-ID: ${messageId}`,
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : "",
    references ? `References: ${references}` : "",
    headers,
    "MIME-Version: 1.0",
    `Content-Type: ${html ? "text/html" : "text/plain"}; charset=${charset}`,
    "Content-Transfer-Encoding: base64",
  ].filter((l) => l !== "").join("\n");
  return `${head}\n\n${Buffer.from(body, "utf8").toString("base64").replace(/(.{76})/g, "$1\n")}\n`;
}
