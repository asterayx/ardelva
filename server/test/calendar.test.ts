// 日历聚合：ICS / 重复规则、忙闲和空档、CalDAV 客户端（假服务器）、Google（假接口）、服务层的读写和助理限制
// 运行：npx tsx --test test/calendar.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { parseICS, occurrences, expandRRule, parseRRule, parseTimeValue, setPartstat, newEventICS } from "../src/calendar/ics";
import { findSlots, freeBusy, defaultPrefs, merge, subtract } from "../src/calendar/slots";
import { CalDAVClient, parseMultistatus, type Fetcher } from "../src/calendar/caldav";
import { STANDUP, INVITE, fakeDav } from "./calendar-fake";
import { CalendarService } from "../src/calendar/index";
import { GoogleAuth } from "../src/google/auth";
import { zonedTime } from "../src/tasks";

const SH = "Asia/Shanghai";
const iso = (ms: number) => new Date(ms).toISOString();
/// 上海时间 → 毫秒
const sh = (y: number, m: number, d: number, h = 0, min = 0) => zonedTime(y, m, d, h, min, SH);

// MARK: ICS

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

test("ics：很多年前开始的重复事件也能展开到现在", () => {
  const start = parseTimeValue("20050103T090000", { TZID: SH }, SH)!;
  const from = sh(2026, 3, 1), to = sh(2026, 3, 8);
  const daily = expandRRule(start, parseRRule("FREQ=DAILY", SH)!, to, SH, from);
  assert.equal(daily.length, 7);
  assert.equal(iso((daily[0] as { ms: number }).ms), iso(sh(2026, 3, 1, 9)));
  const weekly = expandRRule(start, parseRRule("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", SH)!, sh(2026, 3, 31), SH, from);
  assert.ok(weekly.length >= 4 && weekly.length <= 5);
  // 2005-01-03 是周一：隔周的周一和 2005-01-03 相差的周数是偶数
  for (const t of weekly) {
    const weeks = Math.round((sh(new Date((t as { ms: number }).ms + 8 * 3600_000).getUTCFullYear(), new Date((t as { ms: number }).ms + 8 * 3600_000).getUTCMonth() + 1, new Date((t as { ms: number }).ms + 8 * 3600_000).getUTCDate()) - sh(2005, 1, 3)) / (7 * 86400_000));
    assert.equal(Math.floor(weeks) % 2, 0);
  }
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

function service(fetcher: Fetcher, now = sh(2026, 12, 7, 8), complete?: (system: string, user: string) => Promise<string>) {
  const secrets = new Map<string, string>();
  let changed = 0;
  let google: { clientId: string; clientSecret: string } | null = null;
  const sql = fakeSql();
  const secret = async (k: string) => secrets.get(k) ?? "";
  const setSecret = async (k: string, v: string | null) => { if (v === null) secrets.delete(k); else secrets.set(k, v); };
  // eslint-disable-next-line prefer-const
  let s: CalendarService;
  const auth = new GoogleAuth({
    sql, app: () => google, secret, setSecret, fetcher, now: () => now,
    inUse: (e) => s.usesGoogle(e),
    connected: async (email, _wanted, granted) => (granted.includes("calendar") ? `已连接 ${await s.connectGoogle(email)}` : "没有日历权限"),
  });
  auth.init();
  s = new CalendarService({ sql, complete, timeZone: () => SH, secret, setSecret, google: auth, changed: () => { changed++; }, fetcher, now: () => now });
  s.init();
  return { s, auth, secrets, changed: () => changed, setGoogle: (g: typeof google) => { google = g; } };
}

const tool = (s: CalendarService, name: string) => s.tools().find((t) => t.name === name)!;
const ctx = {} as never;

test("服务：用户名不是邮箱（飞书）时用表单填的邮箱认出「我」", async () => {
  const { s } = service(fakeDav("u_8f3k2").fetcher);
  await assert.rejects(s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "u_8f3k2", password: "app-pass", email: "not-an-email" }), /邮箱地址格式不对/);
  const a = await s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "u_8f3k2", password: "app-pass", email: " Me@Company.com " });
  assert.deepEqual(a.emails, ["me@company.com"]);
});

test("飞书 CalDAV：目录只报读取，单日历返回 bind，允许手动新建但不能修改、删除或让助理写入", async () => {
  const dav = fakeDav("feishu-user");
  let direct = "<d:privilege><d:bind/></d:privilege>";
  const {s} = service(async (url, init) => {
    const res = await dav.fetcher(url, init);
    if (init.method !== "PROPFIND") return res;
    const body = (await res.text()).replace("<d:privilege><d:write/></d:privilege>", "");
    // Only a direct query on the main calendar can see the extra permission.
    const isHome = url.endsWith("/cal/u/home/") && String(init.body).includes("current-user-privilege-set");
    const prop = "<d:current-user-privilege-set><d:privilege><d:read/></d:privilege>" + direct + "</d:current-user-privilege-set>";
    return new Response(isHome ? body.replace("</d:prop>", prop + "</d:prop>") : body, {status:res.status});
  });
  const account = await s.addCalDAV({preset:"feishu", url:"https://dav.test/", username:"feishu-user", password:"app-pass"});
  const home = () => s.calendars().find(c => c.name === "日历")!;
  const holiday = s.calendars().find(c => c.name !== "日历")!;
  assert.equal(home().creation, "bind");
  assert.equal(home().writable, false);
  assert.equal(s.agentCalendar(), null);
  const event = {title:"周会",start:sh(2026,12,8,10),end:sh(2026,12,8,11)};
  await assert.rejects(s.create(holiday.id, event), /只读/);
  await assert.rejects(s.create(home().id, event, {agent:true}), /只读/);
  // 助理新建时说清原因（#69：只说「没有可以写入的日历」，模型猜成了「日历没有同步过来」）
  await assert.rejects(tool(s, "calendar_add_event").run!({ title: "周会", start: "2026-12-08 10:00" }, ctx), /没有可以写入的日历：已连接的日历（.*日历.*）对方没有给修改权限.*飞书的 CalDAV/);
  assert.equal(dav.requests.some(r => r.method === "PUT"), false);
  const created = await s.create(home().id, event);
  assert.equal(created?.title, "周会");
  await assert.rejects(s.update(created!.id, {title:"更名"}), /只读/);
  await assert.rejects(s.remove(created!.id), /只读/);
  direct = "";
  await s.syncAccount(account.id);
  assert.equal(home().creation, "read");
  await assert.rejects(s.create(home().id, event), /只读/);
  assert.equal(dav.requests.filter(r => r.method === "PUT").length, 1);
  assert.ok(!dav.requests.some(r => r.method === "DELETE"));
});

test("CalDAV：日历被隐藏时不写入，重新启用后可新建", async () => {
  const dav = fakeDav();
  const {s} = service(dav.fetcher);
  await s.addCalDAV({preset:"feishu",url:"https://dav.test/",username:"me@x.com",password:"app-pass"});
  const cal = s.agentCalendar()!;
  s.setCalendar(cal.id, {enabled:false});
  assert.equal(s.agentCalendar(),null);
  const event = {title:"新建",start:sh(2026,12,8,10),end:sh(2026,12,8,11)};
  await assert.rejects(s.create(cal.id,event), /显示/);
  assert.equal(dav.requests.some(r => r.method === "PUT"),false);
  s.setCalendar(cal.id, {enabled:true});
  assert.equal((await s.create(cal.id,event))?.title,"新建");
});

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
  const { s, auth, secrets, setGoogle } = service(g.fetcher);
  setGoogle({ clientId: "cid", clientSecret: "cs" });
  const authURL = new URL(auth.start("https://app.test", "f".repeat(64), ["calendar"], "calendar"));
  assert.equal(authURL.searchParams.get("scope"), "openid email https://www.googleapis.com/auth/calendar");
  assert.equal(authURL.searchParams.get("include_granted_scopes"), "true");
  assert.equal(authURL.searchParams.get("redirect_uri"), "https://app.test/auth/google/callback");
  assert.equal(authURL.searchParams.get("access_type"), "offline");
  const [obj, nonce] = authURL.searchParams.get("state")!.split(".");
  assert.equal(obj, "f".repeat(64));
  assert.equal((await auth.callback("wrong", "good")).ok, false, "state 不对");

  auth.start("https://app.test", "f".repeat(64), ["calendar"], "calendar");
  const state2 = new URL(auth.start("https://app.test", "f".repeat(64), ["calendar"], "calendar")).searchParams.get("state")!.split(".")[1];
  assert.notEqual(state2, nonce);
  const r = await auth.callback(state2, "good");
  assert.deepEqual(r, { ok: true, message: "已连接 Google 日历", origin: "https://app.test", section: "calendar" });
  assert.equal((await auth.callback(state2, "good")).ok, false, "一次性");
  const acc = s.accounts()[0];
  assert.equal(acc.kind, "google");
  assert.deepEqual(acc.emails, ["me@gmail.com"]);
  assert.equal(secrets.get("google.me@gmail.com"), "rt", "授权按 Google 账号保存（和 Gmail 共用）");
  assert.equal(secrets.get(`calendar.${acc.id}`), undefined);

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
  const st3 = new URL(auth.start("https://app.test", "f".repeat(64), ["calendar"], "calendar")).searchParams.get("state")!.split(".")[1];
  await auth.callback(st3, "good");
  assert.equal(s.accounts().length, 1);

  // 授权码无效
  const st4 = new URL(auth.start("https://app.test", "f".repeat(64), ["calendar"], "calendar")).searchParams.get("state")!.split(".")[1];
  const bad = await auth.callback(st4, "bad");
  assert.equal(bad.ok, false);
  assert.match(bad.message, /invalid_grant/);

  s.removeAccount(acc.id);
  assert.equal(s.accounts().length, 0);
  assert.equal(s.events(0, sh(2027, 1, 1)).length, 0);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(secrets.size, 0, "不再用的 Google 授权删掉");
  assert.ok(g.calls.some((c) => c.url === "https://oauth2.googleapis.com/revoke" && c.body.token === "rt"), "并在 Google 那边撤销");
});

test("Google：旧版存在日历里的授权搬到共用的授权里", async () => {
  const g = fakeGoogle();
  const { s, secrets, setGoogle } = service(g.fetcher);
  setGoogle({ clientId: "cid", clientSecret: "cs" });
  await s.connectGoogle("me@gmail.com");
  const acc = s.accounts()[0];
  assert.ok(acc.error, "没有授权时同步出错");
  secrets.set(`calendar.${acc.id}`, "rt");
  await s.syncAll();
  assert.equal(s.accounts()[0].error, null);
  assert.equal(secrets.get("google.me@gmail.com"), "rt");
  assert.equal(secrets.get(`calendar.${acc.id}`), undefined);
  assert.equal(s.events(sh(2026, 12, 7), sh(2026, 12, 8))[0].title, "周会");
});

test("服务：ICS 订阅（只读）：webcal 地址、两个单次事件不撞 id、地址不外露、内容没变不重写、不能写", async () => {
  const FEED = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "X-WR-CALNAME:我的个人日历",
    "BEGIN:VEVENT", "UID:a1", "DTSTART:20261208T020000Z", "DTEND:20261208T030000Z", "SUMMARY:看牙", "END:VEVENT",
    "BEGIN:VEVENT", "UID:a2", "DTSTART:20261208T020000Z", "DTEND:20261208T030000Z", "SUMMARY:同一时间的另一件事", "END:VEVENT",
  ].join("\r\n") + "\r\n" + STANDUP.replace(/^BEGIN:VCALENDAR[\s\S]*?(?=BEGIN:VEVENT)/, "");
  const urls: string[] = [];
  let body = FEED;
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    if (url.includes("bad")) return new Response("nope", { status: 404 });
    return new Response(body, { headers: { "content-type": "text/calendar" } });
  };
  const { s, secrets } = service(fetcher);
  await assert.rejects(s.addICS({ url: "http://example.com/x.ics" }), /https/);
  await assert.rejects(s.addICS({ url: "https://calendar.test/bad/basic.ics" }), /地址无效/);
  const secret = "https://calendar.test/calendar/ical/me%40gmail.com/private-abc123/basic.ics";
  const a = await s.addICS({ url: "webcal://calendar.test/calendar/ical/me%40gmail.com/private-abc123/basic.ics", email: "me@gmail.com" });
  assert.deepEqual(a.emails, ["me@gmail.com"]);
  assert.equal(urls.at(-1), secret, "webcal 换成 https");
  assert.equal(a.kind, "ics");
  assert.equal(a.name, "我的个人日历");
  assert.equal(secrets.get(`calendar.${a.id}`), secret);
  assert.ok(!JSON.stringify(s.accounts()).includes("private-abc123"), "私密地址不返回给前端");
  const cal = s.calendars().find((c) => c.account === a.id)!;
  assert.equal(cal.writable, false);
  const evs = s.events(sh(2026, 12, 7), sh(2026, 12, 10));
  assert.deepEqual(evs.map((e) => e.title).sort(), ["同一时间的另一件事", "站会", "站会", "看牙"].sort());
  assert.equal(new Set(evs.map((e) => e.id)).size, evs.length);
  assert.equal(s.agentCalendar(), null, "只读订阅不能当助理写入的日历");
  await assert.rejects(s.create(cal.id, { title: "x", start: sh(2026, 12, 9, 9), end: sh(2026, 12, 9, 10) }), /只读/);
  await assert.rejects(s.remove(evs[0].id), /只读/);
  // 内容变了才重新展开
  body = FEED.replace("看牙", "看牙（改期）");
  await s.syncAccount(a.id);
  assert.ok(s.events(sh(2026, 12, 7), sh(2026, 12, 10)).some((e) => e.title === "看牙（改期）"));
  // 断开：地址一起删掉
  s.removeAccount(a.id);
  assert.equal(secrets.get(`calendar.${a.id}`), undefined);
});

test("新建日程让助理填写：描述 → 表单字段；提示里有现在、工作时间、忙闲（含客户端给的）", async () => {
  const { parseDraft, draftUserMessage } = await import("../src/calendar/draft");
  const { defaultPrefs } = await import("../src/calendar/slots");
  // 现在是 2026-12-07 周一 08:00（上海）
  const now = sh(2026, 12, 7, 8);
  const msg = draftUserMessage("下周二下午三点和张三评审", now, SH, defaultPrefs, [{ start: sh(2026, 12, 8, 10), end: sh(2026, 12, 8, 11) }]);
  assert.match(msg, /现在：2026-12-07 周一 08:00（时区 Asia\/Shanghai）/);
  assert.match(msg, /工作时间 09:00–18:00/);
  assert.match(msg, /2026-12-08 周二：忙 10:00–11:00/);
  assert.match(msg, /<描述>\n下周二下午三点和张三评审\n<\/描述>/);

  const d = parseDraft('好的：{"title":"方案评审","allDay":false,"date":"2026-12-15","start":"15:00","end":"16:00","location":"3 楼","attendees":["张三"],"description":"","note":""}', SH);
  assert.equal(d.start, sh(2026, 12, 15, 15));
  assert.equal(d.end, sh(2026, 12, 15, 16));
  assert.deepEqual([d.title, d.location, d.attendees], ["方案评审", "3 楼", ["张三"]]);
  // 没给结束：默认一小时；跨午夜
  assert.equal(parseDraft('{"title":"x","date":"2026-12-15","start":"09:30"}', SH).end, sh(2026, 12, 15, 10, 30));
  assert.equal(parseDraft('{"title":"x","date":"2026-12-15","start":"23:00","end":"01:00"}', SH).end, sh(2026, 12, 16, 1));
  // 全天：结束日期不含
  const a = parseDraft('{"title":"出差","allDay":true,"date":"2026-12-15","endDate":"2026-12-17"}', SH);
  assert.deepEqual([a.allDay, a.startDate, a.endDate], [true, "2026-12-15", "2026-12-18"]);
  assert.throws(() => parseDraft('{"title":"x","date":"下周"}', SH), /确定日期/);
  assert.throws(() => parseDraft("不知道", SH), /换个说法/);
});

test("新建日程让助理填写：服务没配模型时报错", async () => {
  const { s } = service(fakeDav().fetcher);
  await assert.rejects(s.draft("明天开会", [], new AbortController().signal), /没有配置模型/);
});

test("待办还是日程：模型判断，待办只要截止日期，日程给表单", async () => {
  const { parseQuick, QUICK_SYSTEM } = await import("../src/calendar/draft");
  assert.match(QUICK_SYSTEM, /"kind"/);
  const item = {kind:"task", title:"提交报价", due:"2026-12-18", location:"上海", description:"下午五点前，附清单"};
  assert.deepEqual(parseQuick(JSON.stringify(item), SH, true), {
    kind:"task", text:"提交报价 · 上海 · 下午五点前，附清单", due:item.due,
  });
  assert.throws(() => parseQuick('{"kind":"none"}', SH, true), /未识别/);
  assert.throws(() => parseQuick('{"kind":"task","due":"2026-12-18"}', SH, true), /未识别/);
  assert.throws(() => parseQuick(JSON.stringify({...item,due:"2026-02-30"}), SH, true), /日期/);
  assert.deepEqual(parseQuick('{"kind":"task","due":"2026-12-09"}', SH), { kind: "task", due: "2026-12-09" });
  assert.deepEqual(parseQuick('结果：{"kind":"task","due":""}', SH), { kind: "task", due: null });
  const e = parseQuick('{"kind":"event","title":"评审","allDay":false,"date":"2026-12-15","start":"15:00"}', SH);
  assert.equal(e.kind, "event");
  if (e.kind === "event") assert.equal(e.draft.start, sh(2026, 12, 15, 15));
  // 没写 kind 的按日程解析
  assert.equal(parseQuick('{"title":"x","date":"2026-12-15","start":"09:00"}', SH).kind, "event");
  assert.throws(() => parseQuick("不知道", SH), /换个说法/);
});

test("订阅文件按 UID 拆开存（每份带时区）", async () => {
  const { splitFeed } = await import("../src/calendar/index");
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VTIMEZONE", "TZID:Asia/Shanghai", "END:VTIMEZONE",
    "BEGIN:VEVENT", "UID:a", "DTSTART;TZID=Asia/Shanghai:20260105T090000", "SUMMARY:A", "END:VEVENT",
    "BEGIN:VEVENT", "UID:b", "DTSTART:20260106", "SUMMARY:B", "END:VEVENT",
    "BEGIN:VEVENT", "UID:a", "RECURRENCE-ID;TZID=Asia/Shanghai:20260112T090000", "DTSTART;TZID=Asia/Shanghai:20260112T100000", "SUMMARY:A2", "END:VEVENT",
    "END:VCALENDAR"].join("\r\n");
  const parts = splitFeed(ics);
  assert.deepEqual(parts.map((p) => p[0]), ["ics#a", "ics#b"]);
  assert.ok(parts.every((p) => p[1].includes("TZID:Asia/Shanghai")));
  assert.equal(parts[0][1].split("BEGIN:VEVENT").length - 1, 2);
});

test("整篇灵感保留 2000 字后的时间更正，解析本身不写日历", async () => {
  const body = "准备材料。".repeat(500) + "更正：周五下午两点，在三楼评审。";
  const {s, changed} = service(async () => { throw Error("unexpected external request"); }, undefined, async (system, user) => {
    assert.match(system, /完整笔记/);
    assert.ok(user.includes(body));
    return JSON.stringify({kind:"event", title:"评审", date:"2026-12-11", start:"14:00", location:"三楼", description:"准备材料"});
  });
  const result = await s.quick(body, [], new AbortController().signal, true);
  assert.equal(result.kind, "event");
  assert.equal(result.draft.location, "三楼");
  assert.equal(result.draft.start, sh(2026,12,11,14));
  assert.equal(changed(), 0);
});

test("整篇灵感分开处理完成期限与服务日期，合并重复项，支持混合日程", async () => {
  const {parseQuick} = await import("../src/calendar/draft");
  const hair = {kind:"task",title:"剪头发",due:"2026-12-15",dueTime:"16:00"};
  const car = {kind:"task",title:"预订去浦东机场的车",due:"2026-12-14",forDate:"2026-12-16",forLabel:"用车"};
  const event = {kind:"event",title:"项目评审",date:"2026-12-17",start:"09:00"};
  const parse = (items:unknown[]) => parseQuick(JSON.stringify({items}), SH, true);
  const result = parse([hair, car, hair, event]);
  assert.equal(result.kind,"batch");
  assert.deepEqual(result.tasks, [
    {text:"剪头发 · 16:00 前",due:"2026-12-15"},
    {text:"预订去浦东机场的车 · 用车 2026-12-16",due:"2026-12-14"},
  ]);
  assert.equal(result.events[0].start, sh(2026,12,17,9));
  assert.deepEqual(parse([hair]), {kind:"task",...result.tasks[0]});
  assert.throws(() => parse([]), /未识别/);
  assert.throws(() => parse([hair,{...car,forDate:"2026-02-31"}]), /日期/);
  assert.throws(() => parse([{...hair,dueTime:"25:00"}]), /时间/);
});

test("#194 rejected CalDAV write releases the reservation so the same request can retry", async () => {
  const dav = fakeDav();
  let puts = 0;
  const { s } = service(async (url, init) => {
    if (init.method === "PUT" && ++puts === 1) return new Response("forbidden", { status: 403 });
    return dav.fetcher(url, init);
  });
  await s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "me@x.com", password: "app-pass" });
  const id = s.agentCalendar()!.id;
  const input = { title: "Meeting", start: sh(2026, 12, 8, 9), end: sh(2026, 12, 8, 10), requestId: crypto.randomUUID() };
  await assert.rejects(s.create(id, input), /403/);
  const first = await s.create(id, input);
  assert.equal(first?.title, "Meeting");
  const again = await s.create(id, input);
  assert.equal(again?.id, first?.id);
  assert.equal(puts, 2);
});

test("#180 lost CalDAV receipt never retries PUT or switches targets", async () => {
  const dav = fakeDav();
  let puts = 0;
  const { s } = service(async (url, init) => {
    const response = await dav.fetcher(url, init);
    if (init.method === "PUT") {
      puts++;
      throw new Error("lost response");
    }
    return response;
  });
  await s.addCalDAV({ preset: "other", url: "https://dav.test/", username: "me@x.com", password: "app-pass" });
  const id = s.agentCalendar()!.id;
  const input = {
    title: "Meeting",
    start: sh(2026, 12, 8, 9),
    end: sh(2026, 12, 8, 10),
    requestId: crypto.randomUUID(),
  };
  await assert.rejects(s.create(id, input));
  await assert.rejects(s.create(id, input), /结果未知/);
  await assert.rejects(s.create("internal", input), /目标已变化/);
  assert.equal(puts, 1);
});

test("ics：跨时区修改事件与自定义 VTIMEZONE 时，写回的钟点严格匹配 TZID（不把调用方时区钟点贴上原 TZID）", async () => {
  const { editWhole, deleteOccurrence } = await import("../src/calendar/ics");
  const nyIcs = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:ny-1@test",
    "DTSTART;TZID=America/New_York:20261207T090000",
    "DTEND;TZID=America/New_York:20261207T100000",
    "SUMMARY:Cross-TZ Sync",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  // 上海用户把会议改到北京时间 2026-12-07 23:00（对应纽约冬令时 2026-12-07 10:00，UTC 15:00）
  const newStartMs = sh(2026, 12, 7, 23, 0);
  const newEndMs = sh(2026, 12, 8, 0, 0);
  const updated = editWhole(nyIcs, "ny-1@test", {
    start: { ms: newStartMs, tz: SH, local: { y: 2026, m: 12, d: 7, h: 23, min: 0, s: 0 } },
    end: { ms: newEndMs, tz: SH, local: { y: 2026, m: 12, d: 8, h: 0, min: 0, s: 0 } },
  })!;
  assert.match(updated, /DTSTART;TZID=America\/New_York:20261207T100000/);
  assert.match(updated, /DTEND;TZID=America\/New_York:20261207T110000/);
  const parsed = occurrences(parseICS(updated)!, sh(2026, 12, 7), sh(2026, 12, 9), SH);
  assert.equal((parsed[0].start as { ms: number }).ms, newStartMs);
  assert.equal((parsed[0].end as { ms: number }).ms, newEndMs);

  // 自定义 VTIMEZONE（非 IANA 名字，偏移 +05:30）修改时间与删除单次重复均保持 +05:30 本地钟点与原 TZID
  const customVtzIcs = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VTIMEZONE",
    "TZID:Custom-IST",
    "BEGIN:STANDARD",
    "TZOFFSETFROM:+0530",
    "TZOFFSETTO:+0530",
    "DTSTART:19700101T000000",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    "UID:ist-1@test",
    "DTSTART;TZID=Custom-IST:20261207T093000",
    "DTEND;TZID=Custom-IST:20261207T103000",
    "RRULE:FREQ=DAILY;COUNT=3",
    "SUMMARY:IST Standup",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  // 2026-12-08 09:30 (+05:30) == 2026-12-08T04:00:00Z
  const afterDel = deleteOccurrence(customVtzIcs, "ist-1@test", "20261208T040000Z", SH)!;
  assert.match(afterDel, /EXDATE;TZID=Custom-IST:20261208T093000/);
  const rem = occurrences(parseICS(afterDel)!, sh(2026, 12, 7), sh(2026, 12, 11), SH);
  assert.equal(rem.length, 2);
});

