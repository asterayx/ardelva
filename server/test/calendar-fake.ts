// 日历测试用的假 CalDAV 服务器（单元测试直接当 fetcher 用；浏览器测试时包一层 HTTP 服务）
import assert from "node:assert/strict";
import { xesc, type Fetcher } from "../src/calendar/caldav";

export const STANDUP = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN",
  "BEGIN:VEVENT", "UID:standup-1", "DTSTAMP:20261101T000000Z",
  "DTSTART;TZID=Asia/Shanghai:20261130T100000", "DTEND;TZID=Asia/Shanghai:20261130T103000",
  "RRULE:FREQ=WEEKLY;BYDAY=MO,WE", "SUMMARY:站会", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

export const INVITE = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN",
  "BEGIN:VEVENT", "UID:invite-1", "DTSTAMP:20261101T000000Z",
  "DTSTART:20261208T060000Z", "DTEND:20261208T070000Z", "SUMMARY:季度评审",
  "ORGANIZER;CN=Boss:mailto:boss@x.com",
  "ATTENDEE;CN=Boss;PARTSTAT=ACCEPTED:mailto:boss@x.com",
  "ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@x.com",
  "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

export const HOLIDAY = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:h1", "DTSTART;VALUE=DATE:20261209", "DTEND;VALUE=DATE:20261210",
  "SUMMARY:某节日", "TRANSP:TRANSPARENT", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

export interface FakeDav { fetcher: Fetcher; res: Map<string, { ics: string; etag: string }>; requests: { method: string; url: string; headers: Record<string, string> }[]; bump(href: string): void }

/// user：登录用的用户名；飞书那样用户名不是邮箱、也不报告地址时，principal 里就没有 mailto
export function fakeDav(user = "me@x.com"): FakeDav {
  const B = "https://dav.test";
  const res = new Map<string, { ics: string; etag: string }>();
  let n = 0;
  const ctag = new Map<string, number>([["/cal/u/home/", 1], ["/cal/u/holidays/", 1]]);
  const put = (href: string, ics: string) => { res.set(href, { ics, etag: `"e${++n}"` }); const c = href.slice(0, href.lastIndexOf("/") + 1); ctag.set(c, (ctag.get(c) ?? 0) + 1); };
  put("/cal/u/home/standup-1.ics", STANDUP);
  put("/cal/u/home/invite-1.ics", INVITE);
  put("/cal/u/holidays/h1.ics", HOLIDAY);
  const requests: FakeDav["requests"] = [];
  const ms = (body: string) => new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/">${body}</d:multistatus>`, { status: 207 });
  const ok = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const fetcher: Fetcher = async (url, init) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const method = init.method ?? "GET";
    requests.push({ method, url, headers });
    if (headers.authorization !== `Basic ${btoa(`${user}:app-pass`)}`) return new Response("", { status: 401 });
    const p = u.pathname;
    const body = String(init.body ?? "");
    if (method === "PROPFIND") {
      if (p === "/") return ms(ok("/", "<d:current-user-principal><d:href>/principals/u/</d:href></d:current-user-principal>"));
      if (p === "/principals/u/") return ms(ok(p, `<c:calendar-home-set><d:href>/cal/u/</d:href></c:calendar-home-set><c:calendar-user-address-set>${user.includes("@") ? `<d:href>mailto:${user}</d:href>` : ""}<d:href>/principals/u/</d:href></c:calendar-user-address-set>`));
      if (p === "/cal/u/" && headers.depth === "1") {
        const cal = (href: string, name: string, write: boolean) => ok(href, `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>${name}</d:displayname><ic:calendar-color>#FF2968FF</ic:calendar-color><cs:getctag>${ctag.get(href)}</cs:getctag><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set><d:current-user-privilege-set><d:privilege><d:read/></d:privilege>${write ? "<d:privilege><d:write/></d:privilege>" : ""}</d:current-user-privilege-set>`);
        return ms(ok("/cal/u/", "<d:resourcetype><d:collection/></d:resourcetype>") + cal("/cal/u/home/", "日历", true) + cal("/cal/u/holidays/", "中国节假日", false)
          + ok("/cal/u/tasks/", `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>提醒</d:displayname><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>`));
      }
      if (ctag.has(p)) return ms(ok(p, `<cs:getctag>${ctag.get(p)}</cs:getctag>`));
      return new Response("", { status: 404 });
    }
    if (method === "REPORT") {
      assert.match(body, /time-range start="\d{8}T\d{6}Z"/);
      return ms([...res].filter(([h]) => h.startsWith(p)).map(([h, r]) => ok(h, `<d:getetag>${r.etag}</d:getetag><c:calendar-data>${xesc(r.ics)}</c:calendar-data>`)).join(""));
    }
    const cur = res.get(p);
    if (method === "PUT") {
      if (headers["if-none-match"] === "*" && cur) return new Response("", { status: 412 });
      if (headers["if-match"] && headers["if-match"] !== cur?.etag) return new Response("", { status: 412 });
      put(p, body);
      return new Response(null, { status: cur ? 204 : 201, headers: { etag: res.get(p)!.etag } });
    }
    if (method === "DELETE") {
      if (headers["if-match"] && headers["if-match"] !== cur?.etag) return new Response("", { status: 412 });
      res.delete(p); ctag.set(p.slice(0, p.lastIndexOf("/") + 1), ++n);
      return new Response(null, { status: 204 });
    }
    return new Response("", { status: 405 });
  };
  return { fetcher, res, requests, bump: (href) => { const r = res.get(href)!; put(href, r.ics); } };
}

