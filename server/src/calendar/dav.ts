// 用 CalDAV 把 Ardelva 日历提供给系统日历（iPhone / Mac 的「日历」、Android 的 DAVx⁵、Thunderbird 等）。
// Ardelva 是日历服务器，系统日历是它的客户端：日程照常存在笔记里，客户端读写的 .ics 由 davMap 现算、现转。
// 提醒也交给系统日历：只要有设备连着（有设备密码），服务器和网页就不再为日程发提醒，免得同一件事响两次。
//
// 地址：<PUBLIC_URL>/api/dav/<Durable Object ID>/            主体（principal）兼日历主目录
//       <PUBLIC_URL>/api/dav/<Durable Object ID>/ardelva/    唯一的日历
//       <PUBLIC_URL>/api/dav/<Durable Object ID>/ardelva/<UID>.ics
// 认证：HTTP Basic，用户名随意，密码是设置里为每台设备生成的密码（只存 SHA-256）。

import { entryToICS } from "./davMap";
import { instances, PlanError } from "./personal";
import type { PersonalCalendar } from "./library";

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const digest = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

export type DavDevice = {
  id: string;
  name: string;
  created: number;
  used: number | null;
};

export class DavAccess {
  constructor(
    private sql: SqlStorage,
    private now: () => number,
  ) {
    sql.exec("CREATE TABLE IF NOT EXISTS dav_devices(id TEXT PRIMARY KEY,name TEXT NOT NULL,hash TEXT NOT NULL UNIQUE,created INTEGER NOT NULL,used INTEGER)");
  }
  list(): DavDevice[] {
    return this.sql.exec<DavDevice>("SELECT id,name,created,used FROM dav_devices ORDER BY created").toArray();
  }
  /// 有设备连着：日程提醒由系统日历负责
  active() {
    return this.sql.exec("SELECT 1 FROM dav_devices LIMIT 1").toArray().length > 0;
  }
  async create(name: string) {
    if (this.list().length >= 20) throw new PlanError("设备太多了，请先删掉不用的");
    const bytes = crypto.getRandomValues(new Uint8Array(18));
    // 只用字母和数字，方便在手机上手动输入
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    const password = [...crypto.getRandomValues(new Uint8Array(24))].map((x) => alphabet[x % alphabet.length]).join("");
    const id = hex(bytes.buffer).slice(0, 16);
    const label = name.trim().slice(0, 60) || "iPhone";
    this.sql.exec("INSERT INTO dav_devices VALUES(?,?,?,?,NULL)", id, label, await digest(password), this.now());
    return { id, name: label, password };
  }
  revoke(id: string) {
    this.sql.exec("DELETE FROM dav_devices WHERE id=?", id);
  }
  async verify(header: string | null) {
    const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header ?? "");
    if (!m) return false;
    let text: string;
    try {
      text = new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
    } catch {
      return false;
    }
    const password = text.slice(text.indexOf(":") + 1);
    if (!password || password.length > 200) return false;
    const row = this.sql.exec<{ id: string; used: number | null }>("SELECT id,used FROM dav_devices WHERE hash=?", await digest(password)).toArray()[0];
    if (!row) return false;
    // 最近使用时间精确到小时就够了，免得每个请求都写一次
    if (!row.used || this.now() - row.used > 3600000) this.sql.exec("UPDATE dav_devices SET used=? WHERE id=?", this.now(), row.id);
    return true;
  }
}

// MARK: XML

const NS: Record<string, string> = {
  "DAV:": "d",
  "urn:ietf:params:xml:ns:caldav": "c",
  "http://calendarserver.org/ns/": "cs",
  "http://apple.com/ns/ical/": "a",
};
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const header = '<?xml version="1.0" encoding="utf-8"?>\n';
const root = (tag: string, inner: string) =>
  `${header}<d:${tag} ${Object.entries(NS).map(([u, p]) => `xmlns:${p}="${u}"`).join(" ")}>${inner}</d:${tag}>`;

/// 请求里列出的属性（命名空间 + 名字）。allprop 或没写时返回 null（全部给）
function requested(body: string): { ns: string; name: string }[] | null {
  const prefixes = new Map<string, string>();
  // 根元素上的声明；元素自己带的声明优先（不处理更深的嵌套作用域）
  for (const m of body.matchAll(/xmlns(?::([\w.-]+))?\s*=\s*["']([^"']*)["']/g))
    if (!prefixes.has(m[1] ?? "")) prefixes.set(m[1] ?? "", m[2]);
  const block = /<(?:[\w.-]+:)?prop(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?prop>/.exec(body);
  if (!block) return null;
  const out: { ns: string; name: string }[] = [];
  for (const m of block[1].matchAll(/<(?:([\w.-]+):)?([\w.-]+)(\s[^>]*)?\/?>/g)) {
    const inline = new RegExp("xmlns" + (m[1] ? ":" + m[1] : "") + "\\s*=\\s*[\"']([^\"']*)[\"']").exec(m[3] ?? "")?.[1];
    out.push({ ns: inline ?? prefixes.get(m[1] ?? "") ?? "DAV:", name: m[2] });
  }
  return out;
}

type Props = Record<string, string>; // "ns name" → 内容（XML 片段）

function propstat(all: Props, want: { ns: string; name: string }[] | null) {
  const tag = (ns: string, name: string, inner: string) => {
    const p = NS[ns];
    return p ? (inner ? `<${p}:${name}>${inner}</${p}:${name}>` : `<${p}:${name}/>`) : `<x:${name} xmlns:x="${esc(ns)}"/>`;
  };
  const found: string[] = [],
    missing: string[] = [];
  for (const w of want ?? Object.keys(all).map((k) => ({ ns: k.slice(0, k.lastIndexOf(" ")), name: k.slice(k.lastIndexOf(" ") + 1) }))) {
    const v = all[w.ns + " " + w.name];
    if (v === undefined) missing.push(tag(w.ns, w.name, ""));
    else found.push(tag(w.ns, w.name, v));
  }
  return (
    (found.length ? `<d:propstat><d:prop>${found.join("")}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>` : "") +
    (missing.length ? `<d:propstat><d:prop>${missing.join("")}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` : "")
  );
}
const response = (href: string, body: string) => `<d:response><d:href>${esc(href)}</d:href>${body}</d:response>`;
const multistatus = (inner: string) =>
  new Response(root("multistatus", inner), { status: 207, headers: { "content-type": "application/xml; charset=utf-8" } });

// MARK: 请求

export interface DavContext {
  calendar: PersonalCalendar;
  /// 对外的地址前缀，例如 /api/dav/<id>/（只用路径，客户端按自己连的主机拼）
  base: string;
  name: string;
}

const COLLECTION = "ardelva/";

export async function handleDAV(req: Request, rest: string, ctx: DavContext): Promise<Response> {
  const { calendar, base } = ctx;
  const m = req.method.toUpperCase();
  const home = base,
    collection = base + COLLECTION;
  const etag = (rev: number) => `"${rev}"`;
  const dav = { DAV: "1, 3, calendar-access", "MS-Author-Via": "DAV" };
  const body = async () => {
    const text = await req.text();
    if (text.length > 1024 * 1024) throw new PlanError("日程太大", 413);
    return text;
  };
  const principal = (): Props => ({
    "DAV: resourcetype": "<d:collection/><d:principal/>",
    "DAV: displayname": esc(ctx.name),
    "DAV: current-user-principal": `<d:href>${esc(home)}</d:href>`,
    "DAV: principal-URL": `<d:href>${esc(home)}</d:href>`,
    "DAV: owner": `<d:href>${esc(home)}</d:href>`,
    "urn:ietf:params:xml:ns:caldav calendar-home-set": `<d:href>${esc(home)}</d:href>`,
    "DAV: principal-collection-set": `<d:href>${esc(home)}</d:href>`,
  });
  const privileges = "<d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege><d:privilege><d:write-content/></d:privilege><d:privilege><d:bind/></d:privilege><d:privilege><d:unbind/></d:privilege><d:privilege><d:read-current-user-privilege-set/></d:privilege>";
  const cal = (): Props => ({
    "DAV: resourcetype": "<d:collection/><c:calendar/>",
    "DAV: displayname": "Ardelva",
    "DAV: current-user-principal": `<d:href>${esc(home)}</d:href>`,
    "DAV: owner": `<d:href>${esc(home)}</d:href>`,
    "DAV: current-user-privilege-set": privileges,
    "DAV: supported-report-set":
      "<d:supported-report><d:report><c:calendar-multiget/></d:report></d:supported-report><d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report>",
    "http://calendarserver.org/ns/ getctag": esc(calendar.davTag()),
    "urn:ietf:params:xml:ns:caldav supported-calendar-component-set": '<c:comp name="VEVENT"/>',
    "urn:ietf:params:xml:ns:caldav supported-calendar-data": '<c:calendar-data content-type="text/calendar" version="2.0"/>',
    "http://apple.com/ns/ical/ calendar-color": "#4F7CF7FF",
    "http://apple.com/ns/ical/ calendar-order": "1",
  });
  const item = (rev: number, data?: string): Props => ({
    "DAV: resourcetype": "",
    "DAV: getetag": esc(etag(rev)),
    "DAV: getcontenttype": "text/calendar; charset=utf-8; component=vevent",
    "DAV: current-user-privilege-set": privileges,
    ...(data !== undefined ? { "urn:ietf:params:xml:ns:caldav calendar-data": esc(data) } : {}),
  });
  const ics = (uid: string) => {
    const e = calendar.davRead(uid);
    return e ? { rev: e.rev, data: entryToICS(e.entry), entry: e.entry } : null;
  };
  const href = (uid: string) => collection + encodeURIComponent(uid) + ".ics";
  const uidOf = (path: string) => {
    if (!path.startsWith(COLLECTION) || !path.endsWith(".ics")) return null;
    const name = path.slice(COLLECTION.length, -4);
    if (!name || name.includes("/")) return null;
    try {
      return decodeURIComponent(name);
    } catch {
      return null;
    }
  };

  if (m === "OPTIONS")
    return new Response(null, { headers: { ...dav, Allow: "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, REPORT" } });

  if (rest === "" || rest === COLLECTION) {
    if (m === "PROPFIND") {
      const want = requested(await body());
      const depth = req.headers.get("depth") ?? "1";
      let out = rest === "" ? response(home, propstat(principal(), want)) : "";
      if (rest === COLLECTION || depth !== "0") out += response(collection, propstat(cal(), want));
      if (rest === COLLECTION && depth !== "0")
        for (const { uid, rev } of calendar.davList()) out += response(href(uid), propstat(item(rev), want));
      return multistatus(out);
    }
    if (m === "REPORT" && rest === COLLECTION) {
      const text = await body();
      const want = requested(text);
      const withData = !want || want.some((w) => w.name === "calendar-data");
      const one = (uid: string) => {
        const x = ics(uid);
        return x ? propstat(item(x.rev, withData ? x.data : undefined), want) : "<d:status>HTTP/1.1 404 Not Found</d:status>";
      };
      if (/calendar-multiget/.test(text)) {
        let out = "";
        for (const h of text.matchAll(/<(?:[\w.-]+:)?href>([^<]*)<\/(?:[\w.-]+:)?href>/g)) {
          const raw = h[1].trim().replace(/&amp;/g, "&");
          const path = raw.replace(/^https?:\/\/[^/]+/, "");
          const uid = path.startsWith(base) ? uidOf(path.slice(base.length)) : null;
          out += uid === null ? response(raw, "<d:status>HTTP/1.1 404 Not Found</d:status>") : response(href(uid), one(uid));
        }
        return multistatus(out);
      }
      if (/calendar-query/.test(text)) {
        // 只有日程：问待办（VTODO）的查询返回空
        if (/name\s*=\s*["']VTODO["']/i.test(text)) return multistatus("");
        const range = /time-range([^>]*)/.exec(text)?.[1] ?? "";
        const at = (k: string) => {
          const v = new RegExp(k + '\\s*=\\s*["\'](\\d{8}T\\d{6}Z)["\']').exec(range)?.[1];
          return v ? Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8), +v.slice(9, 11), +v.slice(11, 13), +v.slice(13, 15)) : null;
        };
        const from = at("start") ?? -8.64e15,
          to = at("end") ?? 8.64e15;
        let out = "";
        for (const { uid } of calendar.davList()) {
          const x = ics(uid);
          if (!x) continue;
          if (range) {
            try {
              if (!instances(x.entry, from, to).size) continue;
            } catch {
              /* 展开太多：照样列出，让客户端自己算 */
            }
          }
          out += response(href(uid), propstat(item(x.rev, withData ? x.data : undefined), want));
        }
        return multistatus(out);
      }
      return new Response("Unsupported report", { status: 403 });
    }
    if (m === "GET" || m === "HEAD") return new Response(m === "GET" ? "Ardelva CalDAV" : null, { headers: dav });
    return new Response(null, { status: 405, headers: { Allow: "OPTIONS, GET, HEAD, PROPFIND, REPORT" } });
  }

  const uid = uidOf(rest);
  if (uid === null) return new Response("Not found", { status: 404 });
  const match = req.headers.get("if-match"),
    none = req.headers.get("if-none-match");
  const revOf = (v: string) => (/^(W\/)?"(\d+)"$/.test(v.trim()) ? Number(/"(\d+)"/.exec(v)![1]) : -1);
  try {
    if (m === "GET" || m === "HEAD") {
      const x = ics(uid);
      if (!x) return new Response("Not found", { status: 404 });
      if (none && none.split(",").some((v) => revOf(v) === x.rev)) return new Response(null, { status: 304, headers: { ETag: etag(x.rev) } });
      return new Response(m === "GET" ? x.data : null, {
        headers: { "content-type": "text/calendar; charset=utf-8", ETag: etag(x.rev) },
      });
    }
    if (m === "PUT") {
      const text = await body();
      const exists = !!calendar.davRead(uid);
      if (match === "*" && !exists) return new Response(null, { status: 412 });
      const rev = none?.trim() === "*" ? null : match && match !== "*" ? revOf(match) : undefined;
      const created = await calendar.davWrite(uid, text, rev);
      // 存的是转换后的内容，不回 ETag：客户端会重新读一次
      return new Response(null, { status: created ? 201 : 204 });
    }
    if (m === "DELETE") {
      await calendar.davDelete(uid, match && match !== "*" ? revOf(match) : undefined);
      return new Response(null, { status: 204 });
    }
  } catch (e) {
    if (e instanceof PlanError) {
      const status = e.status === 409 ? 412 : e.status >= 400 && e.status < 500 ? e.status : 400;
      return new Response(e.message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    throw e;
  }
  return new Response(null, { status: 405, headers: { Allow: "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND" } });
}
