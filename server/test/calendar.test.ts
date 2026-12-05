// 日历聚合：ICS / 重复规则、忙闲和空档、CalDAV 客户端（假服务器）、Google（假接口）、服务层的读写和助理限制
// 运行：npx tsx --test test/calendar.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { parseICS, occurrences, expandRRule, parseRRule, parseTimeValue, setPartstat, newEventICS } from "../src/calendar/ics";
import { findSlots, freeBusy, defaultPrefs, merge, subtract } from "../src/calendar/slots";
import { CalDAVClient, parseMultistatus, xesc, type Fetcher } from "../src/calendar/caldav";
import { CalendarService } from "../src/calendar/index";
import { zonedTime } from "../src/tasks";

const SH = "Asia/Shanghai";
const iso = (ms: number) => new Date(ms).toISOString();
/// 上海时间 → 毫秒
const sh = (y: number, m: number, d: number, h = 0, min = 0) => zonedTime(y, m, d, h, min, SH);

// MARK: ICS

const STANDUP = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN",
  "BEGIN:VEVENT", "UID:standup-1", "DTSTAMP:20261101T000000Z",
  "DTSTART;TZID=Asia/Shanghai:20261130T100000", "DTEND;TZID=Asia/Shanghai:20261130T103000",
  "RRULE:FREQ=WEEKLY;BYDAY=MO,WE", "SUMMARY:站会", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

const INVITE = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN",
  "BEGIN:VEVENT", "UID:invite-1", "DTSTAMP:20261101T000000Z",
  "DTSTART:20261208T060000Z", "DTEND:20261208T070000Z", "SUMMARY:季度评审",
  "ORGANIZER;CN=Boss:mailto:boss@x.com",
  "ATTENDEE;CN=Boss;PARTSTAT=ACCEPTED:mailto:boss@x.com",
  "ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@x.com",
  "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

const HOLIDAY = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:h1", "DTSTART;VALUE=DATE:20261209", "DTEND;VALUE=DATE:20261210",
  "SUMMARY:某节日", "TRANSP:TRANSPARENT", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

test("ics：每周一、三重复，按时区展开", () => {
  const cal = parseICS(STANDUP)!;
  const occ = occurrences(cal, sh(2026, 12, 7), sh(2026, 12, 14), SH);
  assert.deepEqual(occ.map((o) => iso((o.start as { ms: number }).ms)), [iso(sh(2026, 12, 7, 10)), iso(sh(2026, 12, 9, 10))]);
  assert.ok(occ.every((o) => o.recurring));
});

test("ics：RRULE COUNT / UNTIL / BYMONTHDAY / BYSETPOS", () => {
  const start = parseTimeValue("20260105T090000", { TZID: SH }, SH)!;
  const r = (s: string) => expandRRule(start, parseRRule(s, SH)!, sh(2027, 12, 31), SH).length;
  assert.equal(r("FREQ=DAILY;COUNT=5"), 5);
  assert.equal(r("FREQ=WEEKLY;UNTIL=20260126T235959Z"), 4);
  assert.equal(r("FREQ=MONTHLY;BYMONTHDAY=15;COUNT=3"), 3);
  // 每月最后一个工作日
  const last = expandRRule(start, parseRRule("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=2", SH)!, sh(2027, 1, 1), SH);
  assert.equal(last.length, 2);
  assert.equal(iso((last[0] as { ms: number }).ms), iso(sh(2026, 1, 30, 9)));
});

test("ics：回复邀请只改自己的 PARTSTAT", () => {
  const out = setPartstat(INVITE, ["me@x.com"], "ACCEPTED")!;
  assert.match(out, /PARTSTAT=ACCEPTED[^\r\n]*mailto:me@x\.com/);
  assert.match(out, /CN=Boss;PARTSTAT=ACCEPTED:mailto:boss@x\.com/);
  assert.equal(setPartstat(INVITE, ["nobody@x.com"], "ACCEPTED"), null);
});

test("ics：新建事件带助理标记", () => {
  const ics = newEventICS("u1@ardelva", { title: "写周报", start: { ms: sh(2026, 12, 7, 15), tz: SH, local: { y: 2026, m: 12, d: 7, h: 15, min: 0, s: 0 } }, end: { ms: sh(2026, 12, 7, 16), tz: SH, local: { y: 2026, m: 12, d: 7, h: 16, min: 0, s: 0 } } }, true);
  const e = occurrences(parseICS(ics)!, sh(2026, 12, 7), sh(2026, 12, 8), SH);
  assert.equal(e.length, 1);
  assert.equal(e[0].event.agent, true);
  assert.equal(e[0].event.title, "写周报");
});

// MARK: 空档

test("slots：合并、相减", () => {
  assert.deepEqual(merge([{ start: 5, end: 8 }, { start: 1, end: 3 }, { start: 2, end: 6 }]), [{ start: 1, end: 8 }]);
  assert.deepEqual(subtract([{ start: 0, end: 10 }], [{ start: 3, end: 5 }]), [{ start: 0, end: 3 }, { start: 5, end: 10 }]);
});

test("slots：避开会议、午休、留出间隔，对齐 15 分钟", () => {
  const busy = [{ start: sh(2026, 12, 7, 10), end: sh(2026, 12, 7, 10, 30) }];
  const slots = findSlots(busy, { from: sh(2026, 12, 7), to: sh(2026, 12, 8), duration: 60, now: sh(2026, 12, 7, 8) }, defaultPrefs, SH);
  // 9:00–9:50 放不下一小时；10:30 + 10 分钟间隔 → 10:45
  assert.equal(iso(slots[0].start), iso(sh(2026, 12, 7, 10, 45)));
  assert.ok(slots.every((s) => s.end <= sh(2026, 12, 7, 12) || s.start >= sh(2026, 12, 7, 13, 30)), "不占午休");
  // 周末不给
  const weekend = findSlots([], { from: sh(2026, 12, 12), to: sh(2026, 12, 14), duration: 30, now: sh(2026, 12, 1) }, defaultPrefs, SH);
  assert.equal(weekend.length, 0);
  const fb = freeBusy(busy, sh(2026, 12, 7), sh(2026, 12, 8), defaultPrefs, SH);
  assert.equal(fb[0].weekday, 1);
  assert.equal(fb[0].busy.length, 1);
  assert.equal(iso(fb[0].free[0].start), iso(sh(2026, 12, 7, 9)));
});

// MARK: 假 CalDAV 服务器

interface FakeDav { fetcher: Fetcher; res: Map<string, { ics: string; etag: string }>; requests: { method: string; url: string; headers: Record<string, string> }[]; bump(href: string): void }

function fakeDav(): FakeDav {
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
    if (headers.authorization !== `Basic ${btoa("me@x.com:app-pass")}`) return new Response("", { status: 401 });
    const p = u.pathname;
    const body = String(init.body ?? "");
    if (method === "PROPFIND") {
      if (p === "/") return ms(ok("/", "<d:current-user-principal><d:href>/principals/u/</d:href></d:current-user-principal>"));
      if (p === "/principals/u/") return ms(ok(p, "<c:calendar-home-set><d:href>/cal/u/</d:href></c:calendar-home-set><c:calendar-user-address-set><d:href>mailto:me@x.com</d:href><d:href>/principals/u/</d:href></c:calendar-user-address-set>"));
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

test("caldav：解析 multistatus（含 404 的 propstat）", () => {
  const r = parseMultistatus(`<multistatus xmlns="DAV:"><response><href>/a/</href><propstat><prop><displayname>X &amp; Y</displayname></prop><status>HTTP/1.1 200 OK</status></propstat><propstat><prop><getctag/></prop><status>HTTP/1.1 404 Not Found</status></propstat></response></multistatus>`);
  assert.equal(r[0].href, "/a/");
  assert.equal(r[0].props.get("displayname")!.text, "X & Y");
  assert.ok(!r[0].props.has("getctag"));
});

test("caldav：发现日历、只要能放事件的、密码错", async () => {
  const dav = fakeDav();
  const c = new CalDAVClient({ username: "me@x.com", password: "app-pass" }, dav.fetcher);
  const { home, emails } = await c.discover("https://dav.test/");
  assert.equal(home, "https://dav.test/cal/u/");
  assert.deepEqual(emails, ["me@x.com"]);
  const cals = await c.calendars(home);
  assert.deepEqual(cals.map((x) => [x.name, x.writable, x.color]), [["日历", true, "#FF2968"], ["中国节假日", false, "#FF2968"]]);
  const bad = new CalDAVClient({ username: "me@x.com", password: "wrong" }, dav.fetcher);
  await assert.rejects(bad.discover("https://dav.test/"), /App 专用密码/);
});

// MARK: 服务层

function service(fetcher: Fetcher, now = sh(2026, 12, 7, 8)) {
  const secrets = new Map<string, string>();
  let changed = 0;
  let google: { clientId: string; clientSecret: string } | null = null;
  const s = new CalendarService({
    sql: fakeSql(), timeZone: () => SH,
    secret: async (k) => secrets.get(k) ?? "",
    setSecret: async (k, v) => { if (v === null) secrets.delete(k); else secrets.set(k, v); },
    google: () => google, changed: () => { changed++; }, fetcher, now: () => now,
  });
  s.init();
  return { s, secrets, changed: () => changed, setGoogle: (g: typeof google) => { google = g; } };
}

const tool = (s: CalendarService, name: string) => s.tools().find((t) => t.name === name)!;
const ctx = {} as never;

test("服务：添加 iCloud 式账户 → 同步、日历开关、忙闲", async () => {
  const dav = fakeDav();
  const { s, secrets } = service(dav.fetcher);
  assert.deepEqual(s.tools(), [], "没有账户时不给助理工具");
  await assert.rejects(s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "me@x.com", password: "wrong" }), /连接失败/);
  const a = await s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "me@x.com", password: "app-pass" });
  assert.equal(secrets.get(`calendar.${a.id}`), "app-pass", "密码进加密存储，不进账户表");
  assert.ok(!JSON.stringify(s.accounts()).includes("app-pass"));
  const cals = s.calendars();
  assert.equal(cals.length, 2);
  const holidays = cals.find((c) => c.name === "中国节假日")!;
  assert.equal(holidays.busy, false, "节假日日历默认不计入忙闲");
  assert.equal(s.agentCalendar()!.name, "日历", "助理默认写主日历");

  const evs = s.events(sh(2026, 12, 7), sh(2026, 12, 10));
  assert.deepEqual(evs.map((e) => e.title), ["站会", "季度评审", "某节日", "站会"]);
  const invite = evs.find((e) => e.title === "季度评审")!;
  assert.equal(invite.isOrganizer, false);
  assert.equal(invite.selfStatus, "NEEDS-ACTION");
  const busy = s.busy(sh(2026, 12, 7), sh(2026, 12, 10));
  assert.equal(busy.length, 3, "全天、透明的不算忙");

  // 关掉一个日历：不显示
  s.setCalendar(holidays.id, { enabled: false });
  assert.equal(s.events(sh(2026, 12, 7), sh(2026, 12, 10)).length, 3);

  // 助理工具
  const slots = await tool(s, "calendar_find_slots").run!({ duration_minutes: 60, from: "2026-12-07", to: "2026-12-07" }, ctx);
  assert.match(slots.text, /2026-12-07 10:45–11:45（周一）/);
  const agenda = await tool(s, "calendar_agenda").run!({ from: "2026-12-08", to: "2026-12-08" }, ctx);
  assert.match(agenda.text, /季度评审.*邀请：未回复/);
  const fb = await tool(s, "calendar_free_busy").run!({ from: "2026-12-08", to: "2026-12-08" }, ctx);
  assert.match(fb.text, /2026-12-08 周二：忙 14:00–15:00/);
});

test("服务：助理只能写主日历、只能改自己建的，关掉开关就不能写", async () => {
  const dav = fakeDav();
  const { s } = service(dav.fetcher);
  await s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "me@x.com", password: "app-pass" });
  for (const n of ["calendar_add_event", "calendar_update_event", "calendar_delete_event"]) {
    const t = tool(s, n);
    assert.equal(t.sideEffect, true);
    assert.equal(t.needsApproval!({}), true, `${n} 每次都要确认`);
  }
  const out = await tool(s, "calendar_add_event").run!({ title: "写周报", start: "2026-12-07 15:00", duration_minutes: 45 }, ctx);
  assert.match(out.text, /已加到「日历」[\s\S]*2026-12-07 15:00–15:45 写周报.*助理建的/);
  const created = [...dav.res].find(([, r]) => r.ics.includes("写周报"))!;
  assert.match(created[0], /^\/cal\/u\/home\/.*%40ardelva\.ics$/);
  assert.match(created[1].ics, /X-ARDELVA-AGENT:1/);
  assert.equal(dav.requests.find((r) => r.method === "PUT")!.headers["if-none-match"], "*");

  const evs = s.events(sh(2026, 12, 7), sh(2026, 12, 8));
  const mine = evs.find((e) => e.title === "写周报")!;
  const standup = evs.find((e) => e.title === "站会")!;
  assert.equal(mine.agent, true);

  await assert.rejects(tool(s, "calendar_update_event").run!({ id: standup.id, title: "改掉" }, ctx), /只能修改或删除自己建的/);
  await assert.rejects(tool(s, "calendar_delete_event").run!({ id: standup.id }, ctx), /只能修改或删除自己建的/);

  // 改自己建的：只改开始，保持时长
  await tool(s, "calendar_update_event").run!({ id: mine.id, start: "2026-12-07 16:00" }, ctx);
  const moved = s.events(sh(2026, 12, 7), sh(2026, 12, 8)).find((e) => e.title === "写周报")!;
  assert.equal(iso(moved.start), iso(sh(2026, 12, 7, 16)));
  assert.equal(moved.end - moved.start, 45 * 60_000);

  s.setPrefs({ agentWrite: false });
  await assert.rejects(tool(s, "calendar_add_event").run!({ title: "x", start: "2026-12-07 17:00" }, ctx), /关闭了助理写日历/);
  await assert.rejects(tool(s, "calendar_delete_event").run!({ id: moved.id }, ctx), /关闭了助理写日历/);
  s.setPrefs({ agentWrite: true });
  await tool(s, "calendar_delete_event").run!({ id: moved.id }, ctx);
  assert.ok(![...dav.res.values()].some((r) => r.ics.includes("写周报")));

  const log = s.logs().map((l) => `${l.who} ${l.action} ${l.title}`);
  assert.deepEqual(log, ["助理 删除 写周报", "助理 修改 写周报", "助理 新建 写周报"]);
});

test("服务：手动改重复事件的这一次 / 删这一次 / 整个系列不能改时间", async () => {
  const dav = fakeDav();
  const { s } = service(dav.fetcher);
  await s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "me@x.com", password: "app-pass" });
  const wed = s.events(sh(2026, 12, 9), sh(2026, 12, 10)).find((e) => e.title === "站会")!;
  assert.equal(wed.recurring, true);

  await assert.rejects(s.update(wed.id, { start: sh(2026, 12, 9, 11), end: sh(2026, 12, 9, 11, 30) }, { scope: "series" }), /原来的日历 App/);
  await s.update(wed.id, { start: sh(2026, 12, 9, 11), end: sh(2026, 12, 9, 11, 30), title: "站会（改期）" }, { scope: "single" });
  const ics = dav.res.get("/cal/u/home/standup-1.ics")!.ics;
  assert.match(ics, /RECURRENCE-ID;TZID=Asia\/Shanghai:20261209T100000/);
  const week = s.events(sh(2026, 12, 7), sh(2026, 12, 14)).filter((e) => e.title.startsWith("站会"));
  assert.deepEqual(week.map((e) => `${iso(e.start)} ${e.title}`), [`${iso(sh(2026, 12, 7, 10))} 站会`, `${iso(sh(2026, 12, 9, 11))} 站会（改期）`]);

  // 改整个系列的标题可以
  const mon = week[0];
  await s.update(mon.id, { title: "每周站会" }, { scope: "series" });
  assert.equal(s.events(sh(2026, 12, 14), sh(2026, 12, 15))[0].title, "每周站会");

  // 删下周一这一次
  const next = s.events(sh(2026, 12, 14), sh(2026, 12, 15))[0];
  await s.remove(next.id, { scope: "single" });
  assert.match(dav.res.get("/cal/u/home/standup-1.ics")!.ics, /EXDATE;TZID=Asia\/Shanghai:20261214T100000/);
  assert.equal(s.events(sh(2026, 12, 14), sh(2026, 12, 15)).length, 0);
  assert.equal(s.events(sh(2026, 12, 16), sh(2026, 12, 17)).length, 1, "其他次还在");
});

test("服务：邀请只能回复；ETag 冲突返回 409；HTTP 接口", async () => {
  const dav = fakeDav();
  const { s } = service(dav.fetcher);
  await s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "me@x.com", password: "app-pass" });
  const invite = s.events(sh(2026, 12, 8), sh(2026, 12, 9)).find((e) => e.title === "季度评审")!;
  await assert.rejects(s.update(invite.id, { title: "x" }), /只能接受、拒绝或待定/);

  const call = (method: string, path: string, body?: unknown) => {
    const url = new URL(`https://app.test/api/calendar/${path}`);
    return s.handleHTTP(new Request(url, { method, body: body ? JSON.stringify(body) : undefined }), path.split("?")[0], url, "a".repeat(64));
  };
  let r = await call("POST", "rsvp", { id: invite.id, status: "accepted" });
  assert.equal(r.status, 200);
  assert.match(dav.res.get("/cal/u/home/invite-1.ics")!.ics, /PARTSTAT=ACCEPTED[^\r\n]*me@x\.com/);
  assert.equal(s.events(sh(2026, 12, 8), sh(2026, 12, 9)).find((e) => e.title === "季度评审")!.selfStatus, "ACCEPTED");

  // 别处改过（etag 变了），这里还拿着旧的
  const standup = s.events(sh(2026, 12, 7), sh(2026, 12, 8))[0];
  dav.bump("/cal/u/home/standup-1.ics");
  r = await call("PATCH", "events", { id: standup.id, title: "新标题", scope: "series" });
  assert.equal(r.status, 409);
  assert.match((await r.json() as { error: string }).error, /刚在别处改过/);

  r = await call("GET", `events?from=${sh(2026, 12, 7)}&to=${sh(2026, 12, 8)}`);
  const j = await r.json() as { events: unknown[]; calendars: unknown[] };
  assert.equal(j.events.length, 1);
  r = await call("GET", "accounts");
  const acc = await r.json() as { google: boolean; agentCalendar: string; prefs: { workStart: string } };
  assert.equal(acc.google, false);
  assert.equal(acc.prefs.workStart, "09:00");
  r = await call("PUT", "prefs", { workStart: "10:00", buffer: 999 });
  assert.equal((await r.json() as { prefs: { workStart: string; buffer: number } }).prefs.buffer, 60);
  r = await call("POST", "google");
  assert.equal(r.status, 400, "没配置 Google 应用");
  r = await call("POST", "events", { title: "", start: 1, end: 2 });
  assert.equal(r.status, 400);
});

// MARK: Google

function fakeGoogle() {
  const events = new Map<string, any>();
  let n = 0;
  const calls: { method: string; url: string; body: any; headers: Record<string, string> }[] = [];
  const idToken = `x.${btoa(JSON.stringify({ email: "Me@Gmail.com" })).replace(/=+$/, "")}.y`;
  events.set("series1_20261207T020000Z", {
    id: "series1_20261207T020000Z", etag: '"g1"', status: "confirmed", summary: "周会", recurringEventId: "series1",
    originalStartTime: { dateTime: "2026-12-07T02:00:00Z" }, start: { dateTime: "2026-12-07T10:00:00+08:00" }, end: { dateTime: "2026-12-07T11:00:00+08:00" },
    organizer: { email: "me@gmail.com", self: true }, attendees: [{ email: "me@gmail.com", self: true, responseStatus: "accepted" }, { email: "a@b.com", responseStatus: "needsAction" }],
  });
  const fetcher: Fetcher = async (url, init) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init.body ? (headers["content-type"]?.includes("json") ? JSON.parse(String(init.body)) : Object.fromEntries(new URLSearchParams(String(init.body)))) : null;
    calls.push({ method: init.method ?? "GET", url, body, headers });
    if (u.host === "oauth2.googleapis.com") {
      if (body.grant_type === "authorization_code") return Response.json(body.code === "good" ? { refresh_token: "rt", access_token: "at", expires_in: 3600, id_token: idToken } : { error: "invalid_grant" }, { status: body.code === "good" ? 200 : 400 });
      return Response.json({ access_token: "at2", expires_in: 3600 });
    }
    if (headers.authorization !== "Bearer at2") return Response.json({ error: { message: "bad token" } }, { status: 401 });
    const p = decodeURIComponent(u.pathname.replace("/calendar/v3", ""));
    if (p === "/users/me/calendarList") return Response.json({ items: [{ id: "me@gmail.com", summary: "me@gmail.com", primary: true, accessRole: "owner", backgroundColor: "#4285f4" }, { id: "zh.china#holiday@group.v.calendar.google.com", summary: "Holidays in China", accessRole: "reader" }] });
    const m = /^\/calendars\/([^/]+)\/events(?:\/(.+))?$/.exec(p)!;
    if (m[1] !== "me@gmail.com") return Response.json({ items: [] });
    const method = init.method ?? "GET";
    if (method === "GET" && !m[2]) return Response.json({ items: [...events.values()] });
    if (method === "POST") { const id = `new${++n}`; const ev = { ...body, id, etag: `"n${n}"`, status: "confirmed" }; events.set(id, ev); return Response.json(ev); }
    const cur = events.get(m[2]);
    if (!cur) return Response.json({ error: { message: "not found" } }, { status: 404 });
    if (headers["if-match"] && headers["if-match"] !== cur.etag) return Response.json({ error: { message: "precondition" } }, { status: 412 });
    if (method === "PATCH") { Object.assign(cur, body, { etag: `"p${++n}"` }); return Response.json(cur); }
    if (method === "DELETE") { events.delete(m[2]); return new Response(null, { status: 204 }); }
    return Response.json(cur);
  };
  return { fetcher, events, calls };
}

test("Google：授权回调、同步、助理新建带标记、改这一次带 If-Match、通知参与者", async () => {
  const g = fakeGoogle();
  const { s, secrets, setGoogle } = service(g.fetcher);
  setGoogle({ clientId: "cid", clientSecret: "cs" });
  const authURL = new URL(s.googleStart("https://app.test", "f".repeat(64)));
  assert.equal(authURL.searchParams.get("redirect_uri"), "https://app.test/auth/google/callback");
  assert.equal(authURL.searchParams.get("access_type"), "offline");
  const [obj, nonce] = authURL.searchParams.get("state")!.split(".");
  assert.equal(obj, "f".repeat(64));
  assert.equal((await s.googleCallback("wrong", "good")).ok, false, "state 不对");

  s.googleStart("https://app.test", "f".repeat(64));
  const state2 = new URL(s.googleStart("https://app.test", "f".repeat(64))).searchParams.get("state")!.split(".")[1];
  assert.notEqual(state2, nonce);
  const r = await s.googleCallback(state2, "good");
  assert.deepEqual(r, { ok: true, message: "已连接 Google 日历", origin: "https://app.test" });
  assert.equal((await s.googleCallback(state2, "good")).ok, false, "一次性");
  const acc = s.accounts()[0];
  assert.equal(acc.kind, "google");
  assert.deepEqual(acc.emails, ["me@gmail.com"]);
  assert.equal(secrets.get(`calendar.${acc.id}`), "rt");

  const holiday = s.calendars().find((c) => c.name.includes("Holiday"))!;
  assert.equal(holiday.busy, false);
  assert.equal(holiday.writable, false);
  assert.equal(s.agentCalendar()!.remoteId, "me@gmail.com", "Google 主日历");

  const meet = s.events(sh(2026, 12, 7), sh(2026, 12, 8))[0];
  assert.equal(meet.title, "周会");
  assert.equal(meet.recurring, true);
  assert.equal(meet.isOrganizer, true);
  assert.equal(meet.attendees.length, 2);

  // 改这一次：打到实例 id，带 If-Match，按要求通知参与者
  await s.update(meet.id, { title: "周会（改）" }, { scope: "single", notify: true });
  const patch = g.calls.find((c) => c.method === "PATCH")!;
  assert.match(patch.url, /events\/series1_20261207T020000Z\?sendUpdates=all$/);
  assert.equal(patch.headers["if-match"], '"g1"');

  // 改整个系列：打到 recurringEventId，不带 If-Match
  g.events.set("series1", { id: "series1", etag: '"s"', summary: "周会" });
  await s.update(s.events(sh(2026, 12, 7), sh(2026, 12, 8))[0].id, { title: "新周会" }, { scope: "series" });
  const p2 = g.calls.filter((c) => c.method === "PATCH")[1];
  assert.match(p2.url, /events\/series1\?sendUpdates=none$/);
  assert.equal(p2.headers["if-match"], undefined);

  const out = await tool(s, "calendar_add_event").run!({ title: "专注时间", start: "2026-12-07 15:00", end: "2026-12-07 16:30" }, ctx);
  assert.match(out.text, /专注时间.*助理建的/);
  const ins = g.calls.find((c) => c.method === "POST" && c.url.includes("/events"))!;
  assert.deepEqual(ins.body.extendedProperties, { private: { ardelva: "agent" } });
  assert.equal(ins.body.start.timeZone, SH);
  assert.equal(Date.parse(ins.body.start.dateTime), sh(2026, 12, 7, 15));

  // 第二次用同一个 Google 账户授权：不重复添加
  const st3 = new URL(s.googleStart("https://app.test", "f".repeat(64))).searchParams.get("state")!.split(".")[1];
  await s.googleCallback(st3, "good");
  assert.equal(s.accounts().length, 1);

  // 授权码无效
  const st4 = new URL(s.googleStart("https://app.test", "f".repeat(64))).searchParams.get("state")!.split(".")[1];
  const bad = await s.googleCallback(st4, "bad");
  assert.equal(bad.ok, false);
  assert.match(bad.message, /invalid_grant/);

  s.removeAccount(acc.id);
  assert.equal(s.accounts().length, 0);
  assert.equal(s.events(0, sh(2027, 1, 1)).length, 0);
  assert.equal(secrets.size, 0);
});
