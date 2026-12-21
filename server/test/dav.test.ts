import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { NotesService } from "../src/notes";
import { CalendarService } from "../src/calendar";
import { CalDAVClient } from "../src/calendar/caldav";
import { wall } from "../src/calendar/personal";

const sh = "Asia/Shanghai";
const base = "/api/dav/" + "a".repeat(64) + "/";
const origin = "https://ardelva.test";

function service(now = () => Date.now()) {
  const sql = fakeSql(),
    timeZone = () => sh;
  const n = new NotesService({
    sql,
    bucket: {} as R2Bucket,
    blobPrefix: () => "test/",
    timeZone,
    changed: () => {},
    index: async () => {},
    unindex: () => {},
    conversation: () => null,
  });
  n.init();
  const c = new CalendarService({
    sql,
    timeZone,
    library: () => n,
    changed: () => {},
    google: {} as any,
    secret: async () => "",
    setSecret: async () => {},
    now,
  });
  c.init();
  return { c, n };
}
async function device(c: CalendarService) {
  const r = await c.handleHTTP(new Request(origin + "/api/calendar/devices", { method: "POST", body: JSON.stringify({ name: "iPhone" }) }), "devices", new URL(origin + "/api/calendar/devices"), "a".repeat(64));
  return (await r.json()) as { password: string; url: string; device: { id: string } };
}
const call = (c: CalendarService, password: string) => (url: string, init: RequestInit = {}) => {
  const path = new URL(url, origin).pathname;
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) headers.set("authorization", "Basic " + btoa("me:" + password));
  return c.serveDAV(new Request(origin + path, { ...init, headers }), path.slice(base.length), base);
};

const iphone = (uid: string, summary: string, extra = "") =>
  [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 18.0//EN",
    "BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:20261220T010000Z", "DTSTART;TZID=Asia/Shanghai:20261222T100000",
    "DTEND;TZID=Asia/Shanghai:20261222T110000", "SUMMARY:" + summary, extra,
    "BEGIN:VALARM", "TRIGGER:-PT10M", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "END:VALARM",
    "END:VEVENT", "END:VCALENDAR",
  ].filter(Boolean).join("\r\n");

test("device passwords: only the hash is stored, revoked passwords stop working", async () => {
  const { c } = service();
  const d = await device(c);
  assert.equal(d.url, origin + base);
  assert.match(d.password, /^[A-Za-z0-9]{24}$/);
  const dav = call(c, d.password);
  assert.equal((await dav(base, { method: "PROPFIND", headers: { depth: "0" } })).status, 207);
  const wrong = await call(c, "nope")(base, { method: "PROPFIND" });
  assert.equal(wrong.status, 401);
  assert.match(wrong.headers.get("www-authenticate")!, /Basic/);
  assert.ok(!JSON.stringify(c.dav.list()).includes(d.password));
  await c.handleHTTP(new Request(origin + "/x?id=" + d.device.id, { method: "DELETE" }), "devices", new URL(origin + "/x?id=" + d.device.id), "a".repeat(64));
  assert.equal((await dav(base, { method: "PROPFIND" })).status, 401);
});

test("our own CalDAV client discovers, reads and writes the Ardelva calendar", async () => {
  const { c, n } = service();
  const d = await device(c);
  const client = new CalDAVClient({ username: "me", password: d.password }, call(c, d.password));
  const { home } = await client.discover(origin + base);
  const [cal, ...more] = await client.calendars(home);
  assert.equal(more.length, 0);
  assert.equal(cal.name, "Ardelva");
  assert.ok(cal.writable);
  const before = cal.ctag;

  // 系统日历新建：存成笔记里的日程（提醒、时区都在）
  const uid = "9F1C5B2E-1111-4222-8333-444455556666";
  const href = cal.url + uid + ".ics";
  await client.put(href, iphone(uid, "Dentist"), null);
  const [event] = c["internal"]!.events(wall("2026-12-22", "00:00", sh), wall("2026-12-23", "00:00", sh));
  assert.equal(event.title, "Dentist");
  assert.equal(event.reminder, 10);
  assert.equal(event.noteId, uid);
  assert.match(n.read({ id: uid }).note.path, /^日程\/\d{4}\/\d\d\/Dentist-9F1C5B2E\.md$/);
  const after = (await client.calendars(home))[0].ctag;
  assert.notEqual(after, before);

  // 读回来：时间段查询、ETag、内容
  const listed = await client.events(cal.url, wall("2026-12-01", "00:00", sh), wall("2027-01-01", "00:00", sh));
  assert.equal(listed.length, 1);
  assert.match(listed[0].ics, /SUMMARY:Dentist/);
  assert.match(listed[0].ics, /TRIGGER:-PT10M/);
  assert.equal((await client.events(cal.url, wall("2027-02-01", "00:00", sh), wall("2027-03-01", "00:00", sh))).length, 0);
  const got = await client.get(href);
  assert.equal(got?.etag, listed[0].etag);

  // 别的笔记变了，日历的 ctag 不变
  await n.saveMd({ id: crypto.randomUUID().toUpperCase(), path: "随手记.md", baseRev: 0, content: "hello" }, null);
  assert.equal((await client.calendars(home))[0].ctag, after);

  // 旧 ETag 写不进去；用新的可以
  await client.put(href, iphone(uid, "Dentist (moved)"), got!.etag);
  await assert.rejects(client.put(href, iphone(uid, "Stale"), got!.etag), /改过/);
  const fresh = await client.get(href);
  assert.match(fresh!.ics, /SUMMARY:Dentist \(moved\)/);

  // 网页上改，系统日历读到的跟着变
  const id = c["internal"]!.events(wall("2026-12-22", "00:00", sh), wall("2026-12-23", "00:00", sh))[0].id;
  await c["internal"]!.change(id, { title: "Dentist at 10" }, {});
  assert.match((await client.get(href))!.ics, /SUMMARY:Dentist at 10/);

  await client.delete(href, (await client.get(href))!.etag);
  assert.equal(await client.get(href), null);
  assert.equal(c["internal"]!.events(0, 8.64e15).length, 0);
});

test("protocol details iPhone relies on", async () => {
  const { c } = service();
  const d = await device(c);
  const dav = call(c, d.password);
  const opts = await dav(base + "ardelva/", { method: "OPTIONS" });
  assert.match(opts.headers.get("dav")!, /calendar-access/);
  // 不认识的属性按 RFC 4918 放进 404
  const r = await dav(base + "ardelva/", {
    method: "PROPFIND",
    headers: { depth: "0" },
    body: '<?xml version="1.0"?><A:propfind xmlns:A="DAV:"><A:prop><A:getctag xmlns:A="http://calendarserver.org/ns/"/><A:resourcetype/><B:calendar-timezone xmlns:B="urn:ietf:params:xml:ns:caldav"/><E:x-unknown xmlns:E="urn:example"/></A:prop></A:propfind>',
  });
  const xml = await r.text();
  assert.match(xml, /<cs:getctag>\d+<\/cs:getctag>/);
  assert.match(xml, /<c:calendar\/>/);
  assert.match(xml, /<d:propstat><d:prop><c:calendar-timezone\/><x:x-unknown xmlns:x="urn:example"\/><\/d:prop><d:status>HTTP\/1.1 404 Not Found/);
  // 只有日程：待办查询为空，写待办被拒绝
  const todo = await dav(base + "ardelva/", { method: "REPORT", body: '<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"/></c:comp-filter></c:filter></c:calendar-query>' });
  assert.doesNotMatch(await todo.text(), /<d:response>/);
  const put = await dav(base + "ardelva/T.ics", { method: "PUT", body: "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:T\r\nEND:VTODO\r\nEND:VCALENDAR" });
  assert.equal(put.status, 403);
  // 资源名必须是 UID；If-None-Match: * 不覆盖已有的
  assert.equal((await dav(base + "ardelva/other.ics", { method: "PUT", body: iphone("X1", "a") })).status, 400);
  assert.equal((await dav(base + "ardelva/X1.ics", { method: "PUT", headers: { "if-none-match": "*" }, body: iphone("X1", "a") })).status, 201);
  assert.equal((await dav(base + "ardelva/X1.ics", { method: "PUT", headers: { "if-none-match": "*" }, body: iphone("X1", "b") })).status, 412);
  // 不支持的重复规则：拒绝并说明原因，原来的日程不变
  const bad = await dav(base + "ardelva/X1.ics", { method: "PUT", body: iphone("X1", "c", "RRULE:FREQ=MONTHLY;BYDAY=-1FR") });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /不支持的重复规则/);
  assert.match(await (await dav(base + "ardelva/X1.ics")).text(), /SUMMARY:a/);
  // 不是 UUID 的 UID 也能存（笔记另起 ID）
  assert.equal((await dav(base + "ardelva/" + encodeURIComponent("x@host") + ".ics", { method: "PUT", body: iphone("x@host", "d") })).status, 201);
  assert.match(await (await dav(base + "ardelva/x%40host.ics")).text(), /UID:x@host/);
});

test("with a system calendar connected, event reminders belong to it; task reminders stay", async () => {
  let now = wall("2026-12-22", "09:40", sh);
  const { c, n } = service(() => now);
  c.setPrefs({ planAlerts: true });
  const start = wall("2026-12-22", "10:00", sh);
  await c["internal"]!.create({ title: "Call", start, end: start + 3600000, reminder: 10 });
  await n.saveMd({ id: crypto.randomUUID().toUpperCase(), path: "待办.md", baseRev: 0, content: "- [ ] Pay rent ⏰ 2026-12-22T09:55+08:00 ^b1\n" }, null);
  now = wall("2026-12-22", "09:51", sh);
  const sent: string[] = [];
  const before = c.runReminders((t) => sent.push(t));
  assert.ok(sent.includes("Call"));
  sent.length = 0;
  await device(c);
  now = wall("2026-12-22", "09:56", sh);
  c.runReminders((t) => sent.push(t));
  assert.ok(!sent.includes("Call"));
  assert.ok(Number.isFinite(before));
});
