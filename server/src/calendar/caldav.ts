// CalDAV 客户端（iCloud、飞书、其他标准服务器）：发现日历、按时间段取事件、写入（带 ETag 防覆盖）。
// Worker 里没有 DOMParser，用一个小的 XML 解析器读 WebDAV 的 multistatus。
import type { CreationAccess } from "./access";
import { safeFetch, sameSite } from "../netguard";

// MARK: XML

export interface XNode { name: string; attrs: Record<string, string>; children: XNode[]; text: string }

const decodeEntities = (s: string) => s
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&amp;/g, "&");

/// 解析 XML，元素名去掉命名空间前缀（只看本地名，WebDAV 里够用）
export function parseXML(xml: string): XNode {
  const root: XNode = { name: "#root", attrs: {}, children: [], text: "" };
  const stack: XNode[] = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? "").matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decodeEntities(a[2] ?? a[3] ?? "");
      const node: XNode = { name: m[3].replace(/^.*:/, "").toLowerCase(), attrs, children: [], text: "" };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] !== undefined) top.text += decodeEntities(m[6]);
  }
  return root;
}

export const child = (n: XNode | undefined, name: string) => n?.children.find((c) => c.name === name);
export const all = (n: XNode | undefined, name: string): XNode[] => {
  const out: XNode[] = [];
  const walk = (x: XNode) => { for (const c of x.children) { if (c.name === name) out.push(c); walk(c); } };
  if (n) walk(n);
  return out;
};
const textOf = (n: XNode | undefined): string => (n ? (n.text + n.children.map(textOf).join("")).trim() : "");

const xesc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// MARK: 请求

export interface CalDAVAuth { username: string; password: string }
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export class CalDAVError extends Error {
  constructor(message: string, public status = 0) { super(message); }
}

export interface DavResponse { href: string; status: number; props: Map<string, XNode>; etag: string | null }

// DAV:bind on a collection permits adding a resource, not editing or deleting
// existing resources. An empty property is not a positive read-only declaration.
function privileges(node?: XNode): { writable: boolean; creation: CreationAccess } | undefined {
  if (!node) return;
  const names = node.children.flatMap(p => p.name === "privilege" ? p.children.map(c => c.name) : [p.name]);
  if (names.includes("all") || names.includes("write")) return { writable: true, creation: "write" };
  const writable = names.includes("write-content");
  if (names.includes("bind")) return { writable, creation: "bind" };
  return { writable, creation: names.length ? "read" : "unknown" };
}

export class CalDAVClient {
  constructor(private auth: CalDAVAuth, private fetcher: Fetcher = (u, i) => safeFetch(u, { ...i, signal: i?.signal ?? AbortSignal.timeout(60_000) })) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const basic = btoa(String.fromCharCode(...new TextEncoder().encode(`${this.auth.username}:${this.auth.password}`)));
    return { authorization: `Basic ${basic}`, ...extra };
  }

  /// 自己跟重定向（fetch 跨域跟随时会丢掉 Authorization）。密码只发给同一站点的 https 地址
  /// （iCloud 会从 caldav.icloud.com 跳到 pXX-caldav.icloud.com），跳到别的站点就不再带
  async request(method: string, url: string, init: { body?: string; headers?: Record<string, string> } = {}): Promise<{ res: Response; url: string }> {
    let u = url;
    const origin = new URL(url);
    for (let i = 0; i < 5; i++) {
      const cur = new URL(u);
      const trusted = sameSite(origin.hostname, cur.hostname) && (cur.protocol === "https:" || origin.protocol === "http:");
      const headers = trusted ? this.headers(init.headers) : { ...init.headers };
      const res = await this.fetcher(u, { method, headers, body: init.body, redirect: "manual" });
      if ([301, 302, 307, 308].includes(res.status) && res.headers.get("location")) {
        u = new URL(res.headers.get("location")!, u).toString();
        continue;
      }
      if (res.status === 401) throw new CalDAVError("用户名或密码不对（iCloud 要用 App 专用密码）", 401);
      return { res, url: u };
    }
    throw new CalDAVError("重定向次数太多");
  }

  async propfind(url: string, depth: 0 | 1, propsXML: string): Promise<{ responses: DavResponse[]; url: string }> {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/"><d:prop>${propsXML}</d:prop></d:propfind>`;
    const { res, url: final } = await this.request("PROPFIND", url, { body, headers: { depth: String(depth), "content-type": "application/xml; charset=utf-8" } });
    if (res.status !== 207) throw new CalDAVError(`日历服务器返回 ${res.status}`, res.status);
    return { responses: parseMultistatus(await res.text()), url: final };
  }

  async report(url: string, body: string): Promise<DavResponse[]> {
    const { res } = await this.request("REPORT", url, { body, headers: { depth: "1", "content-type": "application/xml; charset=utf-8" } });
    if (res.status !== 207) throw new CalDAVError(`日历服务器返回 ${res.status}`, res.status);
    return parseMultistatus(await res.text());
  }

  // MARK: 发现

  /// 从服务器地址找到用户的日历主目录和邮箱
  async discover(serverURL: string): Promise<{ home: string; emails: string[] }> {
    const findPrincipal = async (u: string) => {
      const { responses, url } = await this.propfind(u, 0, "<d:current-user-principal/>");
      const href = textOf(child(responses[0]?.props.get("current-user-principal"), "href"));
      return href ? new URL(href, url).toString() : null;
    };
    let principal: string | null = null;
    let lastErr: unknown = null;
    for (const u of [serverURL, new URL("/.well-known/caldav", serverURL).toString()]) {
      try { principal = await findPrincipal(u); if (principal) break; } catch (e) { lastErr = e; if (e instanceof CalDAVError && e.status === 401) throw e; }
    }
    if (!principal) throw lastErr instanceof Error ? lastErr : new CalDAVError("找不到日历：请检查服务器地址");
    const { responses, url } = await this.propfind(principal, 0, "<c:calendar-home-set/><c:calendar-user-address-set/>");
    const p = responses[0]?.props;
    const homeHref = textOf(child(p?.get("calendar-home-set"), "href"));
    if (!homeHref) throw new CalDAVError("服务器没有提供日历目录");
    const emails = all(p?.get("calendar-user-address-set"), "href").map(textOf).filter((h) => /^mailto:/i.test(h)).map((h) => h.slice(7).toLowerCase());
    return { home: new URL(homeHref, url).toString(), emails };
  }

  /// 日历主目录下的日历（只要能放事件的）
  async calendars(home: string): Promise<{ url: string; name: string; color: string | null; ctag: string | null; writable: boolean; creation?: CreationAccess }[]> {
    const { responses, url } = await this.propfind(home, 1,
      "<d:resourcetype/><d:displayname/><ic:calendar-color/><cs:getctag/><c:supported-calendar-component-set/><d:current-user-privilege-set/>");
    const out = [];
    for (const r of responses) {
      const rt = r.props.get("resourcetype");
      if (!child(rt, "calendar")) continue;
      const comps = all(r.props.get("supported-calendar-component-set"), "comp").map((c) => (c.attrs.name ?? "").toUpperCase());
      if (comps.length && !comps.includes("VEVENT")) continue;
      const rights = privileges(r.props.get("current-user-privilege-set"));
      const color = textOf(r.props.get("calendar-color")) || null;
      out.push({
        url: new URL(r.href, url).toString(),
        name: textOf(r.props.get("displayname")) || decodeURIComponent(r.href.replace(/\/$/, "").split("/").pop() ?? "日历"),
        color: color ? color.slice(0, 7) : null,
        ctag: textOf(r.props.get("getctag")) || null,
        writable: rights?.writable ?? true,
        creation: rights?.creation,
      });
    }
    return out;
  }

  // Recheck the selected collection itself. Some providers only report
  // complete privileges on Depth:0. Reuse the normal change-tag request.
  async collectionInfo(calURL: string) {
    const { responses } = await this.propfind(calURL, 0, "<cs:getctag/><d:current-user-privilege-set/>");
    const props = responses[0]?.props;
    return {
      ctag: textOf(props?.get("getctag")) || null,
      rights: privileges(props?.get("current-user-privilege-set")),
    };
  }

  /// 某段时间里有事件的资源（含重复事件）：href、etag、.ics 原文
  async events(calURL: string, from: number, to: number): Promise<{ href: string; etag: string | null; ics: string }[]> {
    const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
    const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${stamp(from)}" end="${stamp(to)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const rs = await this.report(calURL, body);
    return rs.filter((r) => r.status < 300 && r.props.get("calendar-data"))
      .map((r) => ({ href: new URL(r.href, calURL).toString(), etag: r.etag, ics: textOf(r.props.get("calendar-data")) }));
  }

  async get(href: string): Promise<{ ics: string; etag: string | null } | null> {
    const { res } = await this.request("GET", href);
    if (res.status === 404) return null;
    if (!res.ok) throw new CalDAVError(`日历服务器返回 ${res.status}`, res.status);
    return { ics: await res.text(), etag: res.headers.get("etag") };
  }

  /// 写入：etag 为 null 表示新建（不能覆盖已有的）。返回新 etag（服务器不给就是 null）
  async put(href: string, ics: string, etag: string | null): Promise<string | null> {
    const headers: Record<string, string> = { "content-type": "text/calendar; charset=utf-8" };
    if (etag) headers["if-match"] = etag; else headers["if-none-match"] = "*";
    const { res } = await this.request("PUT", href, { body: ics, headers });
    if (res.status === 412) throw new CalDAVError("这个事件刚在别处改过，请刷新后再改", 412);
    if (!res.ok) throw new CalDAVError(`保存失败：日历服务器返回 ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`, res.status);
    return res.headers.get("etag");
  }

  async delete(href: string, etag: string | null): Promise<void> {
    const { res } = await this.request("DELETE", href, { headers: etag ? { "if-match": etag } : {} });
    if (res.status === 412) throw new CalDAVError("这个事件刚在别处改过，请刷新后再删", 412);
    if (!res.ok && res.status !== 404) throw new CalDAVError(`删除失败：日历服务器返回 ${res.status}`, res.status);
  }
}

export function parseMultistatus(xml: string): DavResponse[] {
  const root = parseXML(xml);
  return all(root, "response").map((r) => {
    const props = new Map<string, XNode>();
    let status = 200;
    const st = textOf(child(r, "status"));
    if (st) status = Number(/\s(\d{3})\s?/.exec(st)?.[1] ?? 200);
    let okProps = false;
    for (const ps of r.children.filter((c) => c.name === "propstat")) {
      const code = Number(/\s(\d{3})\s?/.exec(textOf(child(ps, "status")))?.[1] ?? 200);
      if (code >= 300) continue;
      okProps = true;
      for (const p of child(ps, "prop")?.children ?? []) props.set(p.name, p);
    }
    if (!okProps && !st) status = 404;
    const etag = textOf(props.get("getetag")) || null;
    return { href: decodeHref(textOf(child(r, "href"))), status, props, etag };
  });
}

/// href 里的百分号编码保留（拼 URL 时要用），只去掉空白
const decodeHref = (h: string) => h.trim();

/// 新事件的地址：日历地址 + UID.ics
export const eventHref = (calURL: string, uid: string) => calURL.replace(/\/?$/, "/") + encodeURIComponent(uid) + ".ics";

export { xesc };
