import { test } from "node:test";
import assert from "node:assert/strict";
import { entryToICS, icsToEntry } from "../src/calendar/davMap";
import { editEntry, changeEntry } from "../src/calendar/library";
import { instances, wall } from "../src/calendar/personal";
import { parseICS } from "../src/calendar/ics";

const sh = "Asia/Shanghai",
  ny = "America/New_York";
const opt = (uid: string, old?: any) => ({ tz: sh, uid, untitled: "（无标题）", old });

test("timed event with zone, location and reminder survives a round trip", () => {
  const start = wall("2027-03-10", "09:30", ny);
  const e = editEntry(
    { title: "Review, part 1", start, end: start + 5400000, tzid: ny, location: "Room; 3", description: "a\nb", reminder: 15, taskRef: "t1" },
    sh,
    "U1",
  );
  const ics = entryToICS(e);
  assert.match(ics, /DTSTART;TZID=America\/New_York:20270310T093000/);
  assert.match(ics, /SUMMARY:Review\\, part 1/);
  assert.match(ics, /BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nTRIGGER:-PT15M/);
  // VTIMEZONE 写出那一年的夏令时切换
  assert.match(ics, /BEGIN:DAYLIGHT\r\nDTSTART:20270314T020000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400/);
  assert.match(ics, /BEGIN:STANDARD\r\nDTSTART:20271107T020000\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500/);
  // 关联的待办不在 .ics 里，写回来时从笔记里保留
  assert.deepEqual(icsToEntry(ics, opt("U1", e)), e);
  assert.equal(icsToEntry(ics, opt("U1")).taskRef, "");
});

test("all-day series, moved and deleted occurrences, exdate", () => {
  let e = editEntry({ title: "Standup", allDay: true, startDate: "2027-01-04", endDate: "2027-01-05", rrule: "FREQ=WEEKLY;COUNT=6" }, sh, "U2");
  const key = (d: string) => Date.parse(d);
  const at = (d: string) => instances(e, key(d) - 86400000 * 2, key(d) + 86400000 * 2).get(key(d))!;
  e = changeEntry(e, at("2027-01-11"), key("2027-01-11"), { title: "Standup (moved)", allDay: true, startDate: "2027-01-12" }, {}, sh)!;
  e = changeEntry(e, at("2027-01-18"), key("2027-01-18"), null, {}, sh)!;
  e = { ...e, excluded: [key("2027-01-25")] };
  const ics = entryToICS(e);
  assert.match(ics, /RRULE:FREQ=WEEKLY;COUNT=6/);
  assert.match(ics, /EXDATE;VALUE=DATE:20270118/);
  assert.match(ics, /EXDATE;VALUE=DATE:20270125/);
  assert.match(ics, /RECURRENCE-ID;VALUE=DATE:20270111\r\nDTSTART;VALUE=DATE:20270112/);
  assert.ok(!/VTIMEZONE/.test(ics));
  const back = icsToEntry(ics, opt("U2", e));
  assert.deepEqual(back, e);
  const list = [...instances(back, key("2027-01-01"), key("2027-03-01")).values()].map((x) => x.startDate).sort();
  assert.deepEqual(list, ["2027-01-04", "2027-01-12", "2027-02-01", "2027-02-08"]);
});

test("timed series: override keeps its own reminder, unchanged put rewrites nothing", () => {
  const start = wall("2027-01-05", "10:00", sh);
  let e = editEntry({ title: "1:1", start, end: start + 1800000, rrule: "FREQ=DAILY;COUNT=3", reminder: 0 }, sh, "U3");
  const second = start + 86400000;
  e = changeEntry(e, instances(e, second, second + 1).get(second)!, second, { title: "1:1 late", start: second + 3600000, end: second + 5400000, reminder: 30 }, {}, sh)!;
  const ics = entryToICS(e);
  assert.match(ics, /RECURRENCE-ID;TZID=Asia\/Shanghai:20270106T100000/);
  assert.match(ics, /TRIGGER:PT0S/);
  assert.match(ics, /TRIGGER:-PT30M/);
  const back = icsToEntry(ics, opt("U3", e));
  assert.deepEqual(back, e);
  assert.equal(entryToICS(back).replace(/DTSTAMP:\w+/g, ""), ics.replace(/DTSTAMP:\w+/g, ""));
});

const apple = (body: string) =>
  [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 18.0//EN", "CALSCALE:GREGORIAN",
    "BEGIN:VTIMEZONE", "TZID:Asia/Shanghai", "BEGIN:STANDARD", "DTSTART:19910915T000000", "TZOFFSETFROM:+0900", "TZOFFSETTO:+0800", "END:STANDARD", "END:VTIMEZONE",
    body,
    "END:VCALENDAR",
  ].join("\r\n");

test("event written by the iPhone calendar", () => {
  const ics = apple(
    [
      "BEGIN:VEVENT", "CREATED:20261220T010000Z", "UID:9F1C5B2E-1111-4222-8333-444455556666", "DTEND;TZID=Asia/Shanghai:20261222T110000",
      "TRANSP:OPAQUE", "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC", "SUMMARY:", "DTSTART;TZID=Asia/Shanghai:20261222T100000",
      "DTSTAMP:20261220T010000Z", "SEQUENCE:1", "RRULE:FREQ=WEEKLY;INTERVAL=1;WKST=MO",
      "BEGIN:VALARM", "X-WR-ALARMUID:A", "UID:A", "TRIGGER;VALUE=DATE-TIME:19760401T005545Z", "ACTION:NONE", "END:VALARM",
      "BEGIN:VALARM", "UID:B", "TRIGGER:-PT1H", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "X-APPLE-DEFAULT-ALARM:TRUE", "END:VALARM",
      "END:VEVENT",
    ].join("\r\n"),
  );
  const e = icsToEntry(ics, opt("9F1C5B2E-1111-4222-8333-444455556666"));
  assert.equal(e.title, "（无标题）");
  assert.equal(e.rrule, "FREQ=WEEKLY");
  assert.equal(e.reminder, 60);
  assert.equal(e.start, wall("2026-12-22", "10:00", sh));
  assert.equal(e.end - e.start, 3600000);
  assert.equal(e.transparent, false);
});

test("rules the note cannot express are refused, not dropped", () => {
  const ev = (extra: string) =>
    apple(["BEGIN:VEVENT", "UID:X", "DTSTART;TZID=Asia/Shanghai:20261222T100000", "DTEND;TZID=Asia/Shanghai:20261222T110000", "SUMMARY:x", extra, "END:VEVENT"].join("\r\n"));
  assert.throws(() => icsToEntry(ev("RRULE:FREQ=MONTHLY;BYDAY=2TU"), opt("X")), /不支持的重复规则/);
  assert.throws(() => icsToEntry(ev("RDATE:20261225T100000Z"), opt("X")), /不支持的重复规则/);
  assert.throws(() => icsToEntry(ev("STATUS:CONFIRMED"), opt("Y")), /日程标识/);
  assert.throws(() => icsToEntry("BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:X\r\nEND:VTODO\r\nEND:VCALENDAR", opt("X")), (e: any) => e.status === 403);
  // 浮动时间（不带时区）按用户的时区算；UTC 写法保留 UTC
  const floating = icsToEntry(ev("STATUS:TENTATIVE").replace(/;TZID=Asia\/Shanghai/g, ""), opt("X"));
  assert.equal(floating.tzid, sh);
  assert.equal(floating.status, "TENTATIVE");
  const utc = icsToEntry(ev("").replace(/;TZID=Asia\/Shanghai:(\d+T\d+)/g, ":$1Z"), opt("X"));
  assert.equal(utc.tzid, "UTC");
  assert.match(entryToICS(utc), /DTSTART:20261222T100000Z/);
  assert.ok(parseICS(entryToICS(utc)));
});
