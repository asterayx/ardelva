import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { NotesService } from "../src/notes";
import { CalendarService } from "../src/calendar";
import { wallChoices, wall, stamp, midnight, readEntry, writeEntry, instances } from "../src/calendar/personal";
import { editEntry } from "../src/calendar/library";

const ny = "America/New_York",
  sh = "Asia/Shanghai",
  day = 86400000;
const start = wall("2027-01-15", "10:00", ny);
const base = { title: "Review", start, end: start + 3600000, tzid: ny };
function service(complete?: (system: string, user: string) => Promise<string>) {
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
    complete,
    changed: () => {},
    google: {} as any,
    secret: async () => "",
    setSecret: async () => {},
  });
  c.init();
  return { c, n, sql };
}
test("wall clocks reject missing hours, disambiguate repeated hours", () => {
  assert.throws(() => wall("2027-03-14", "02:30", ny));
  assert.throws(() => wall("2027-11-07", "01:30", ny));
  const [a, b] = wallChoices("2027-11-07", "01:30", ny);
  assert.equal(b - a, 3600000);
  assert.equal(midnight("2027-03-15", ny) - midnight("2027-03-14", ny), 23 * 3600000);
  assert.equal(midnight("2027-11-08", ny) - midnight("2027-11-07", ny), 25 * 3600000);
  assert.equal(stamp(start, sh), "2027-01-15T23:00:00+08:00");
});
test("flight preserves endpoint zones, unknown properties and markdown", () => {
  const la = "America/Los_Angeles";
  const e = editEntry(
    { title: "Flight", tzid: sh, endTzid: la, start: wall("2027-01-15", "13:00", sh), end: wall("2027-01-15", "09:00", la) },
    sh,
    "flight",
  );
  assert.equal(e.end - e.start, 12 * 3600000);
  const md = writeEntry("---\ncustom: keep\n---\n[[David]]", e);
  assert.ok(md.includes("custom: keep") && md.endsWith("[[David]]"));
  assert.deepEqual(readEntry(md, sh), e);
  assert.throws(() => readEntry(md.replace("-08:00", "-07:00"), sh));
});
test("no connected account: personal Markdown, retry, stale edit, deletion", async () => {
  const { c, n } = service();
  assert.equal(c.agentCalendar()?.id, "internal");
  const input = { ...base, requestId: crypto.randomUUID(), description: "a\nb" };
  const e = (await c.create("internal", input))!;
  assert.equal((await c.create("internal", input))!.id, e.id);
  assert.equal(n.mdPaths().length, 1);
  assert.equal(c.events(start - 1, start).length, 0);
  assert.equal(c.busy(start, start + 1).length, 1);
  await assert.rejects(c.remove(e.id, { agent: true }));
  await c.update(e.id, { title: "Edited" });
  await assert.rejects(c.update(e.id, { title: "Stale" }));
  const [next] = c.events(start, start + 1);
  assert.equal(next.title, "Edited");
  assert.equal(next.description, "a\nb");
  await c.remove(next.id);
  assert.equal(c.events(start, start + 1).length, 0);
});
test("series keeps NY hour and handles moved and deleted exceptions", async () => {
  const { c } = service();
  await c.create("internal", { ...base, rrule: "FREQ=WEEKLY" });
  const april = wall("2027-04-16", "10:00", ny);
  const [event] = c.events(april, april + day);
  assert.equal(stamp(event.start, sh).slice(11, 16), "22:00");
  await c.update(event.id, { start: april + day, end: april + day + 3600000 });
  assert.equal(c.events(april, april + day).length, 0);
  const [moved] = c.events(april + day, april + 2 * day);
  await c.remove(moved.id);
  assert.equal(c.events(april, april + 2 * day).length, 0);
  assert.equal(c.events(april + 7 * day, april + 8 * day).length, 1);
});
test("spring gap omitted without consuming COUNT", () => {
  const a = wall("2027-03-13", "02:30", ny);
  const e = editEntry({ ...base, start: a, end: a + 60000, rrule: "FREQ=DAILY;COUNT=2" }, sh, "id");
  assert.deepEqual(
    [...instances(e, a, a + 4 * day).keys()].map((t) => stamp(t, ny).slice(0, 10)),
    ["2027-03-13", "2027-03-15"],
  );
});

import { organize, stageOf, details } from "../src/notes/gtd";
import { parseTasks } from "../src/notes/todo";
import { recommend, reference, review } from "../src/calendar/planning";
import { reminders } from "../src/calendar/reminders";
import { claim } from "../src/calendar/delivery";
import { deviceRequest } from "../src/device";
test("GTD capture, classify, preserve project, reject stale edit, report once", () => {
  const md = organize("", { block: "a", text: "报价" });
  const [item] = parseTasks(md);
  assert.equal(stageOf(item.raw), "inbox");
  const edit = {
    id: "note",
    block: "a",
    line: 0,
    raw: item.raw,
    stage: "next" as const,
    project: "报价",
    estimate: "30",
    remind: "2027-01-15T10:00:00-05:00|" + ny,
  };
  const next = organize(md, edit);
  const task = { ...parseTasks(next)[0], noteId: "note" };
  assert.equal(details(task.raw).project, "报价");
  assert.equal(task.blockId, "a");
  assert.throws(() => organize(next, edit));
  assert.equal(review([task, task], [], start, start + day, ny, start).actions.length, 1);
  assert.equal(reminders([], [task])[0].at, start);
  assert.equal(reminders([], [{ ...task, done: true }]).length, 0);
});
test("local-only device uses the personal note engine with no external calendar", async () => {
  const sql = fakeSql(),
    req = (method: string, body?: object) =>
      deviceRequest(
        new Request("https://device.invalid/notes/_events?from=" + start + "&to=" + (start + day), {
          method,
          body: JSON.stringify(body),
        }),
        sql,
        {} as R2Bucket,
        () => {},
        sh,
      );
  const create = await req("POST", base);
  assert.equal(create.status, 200);
  const { events } = await (await req("GET")).json<any>();
  assert.equal(events[0].title, "Review");
  assert.equal((await req("PATCH", { id: events[0].id, title: "New" })).status, 200);
  assert.equal((await req("PATCH", { id: events[0].id, title: "Stale" })).status, 409);
});
test("reminder claims survive retries, edits and cancellation", async () => {
  const { sql, c } = service();
  const e = await c.create("internal", { ...base, reminder: 30 });
  const list = reminders(c.events(start, start + day), []);
  const now = start - 1800000;
  assert.equal(claim(sql, list, now - 1).length, 0);
  assert.equal(claim(sql, list, now).length, 1);
  assert.equal(claim(sql, list, now + 60000).length, 0);
  await c.remove(e!.id);
  assert.equal(reminders(c.events(start, start + day), []).length, 0);
});
test("cross-zone group scheduling distinguishes unknown availability, strict and flexible hours", () => {
  const team = [sh, ny, "Europe/London"].map((tz) => ({
    name: tz,
    id: tz,
    tz,
    week: [1, 2, 3, 4, 5],
    hours: "09:00-18:00",
  }));
  const from = midnight("2027-01-15", sh);
  assert.equal(recommend(team, from, from + day, 60).length, 0);
  const choices = recommend(team, from, from + day, 60, true);
  assert.ok(choices.length && choices.every((x) => x.outside.some((n) => n > 0)));
  assert.deepEqual(recommend([{ ...team[0], busy: [{ start: from, end: from + day }] }], from, from + day, 60, true), []);
  assert.deepEqual(recommend([{ ...team[1], hours: "" }], from, from + day, 60), []);
  assert.equal(
    reference("David 那边明天上午", sh, () => [{ name: "David", tz: ny, id: "1" }]),
    ny,
  );
  assert.throws(() => reference("David 那边明天上午", sh, () => []));
  assert.equal(
    reference("伦敦当地时间", ny, () => []),
    "Europe/London",
  );
});
test("Markdown refresh does not grant assistant ownership or change event identity", async () => {
  const { c, n } = service();
  const created = (await c.create("internal", base))!;
  const { content, note } = n.read({ id: created.noteId });
  await n.saveMd(
    {
      path: note.path,
      id: note.id,
      baseRev: note.rev,
      content: content!.replace("title: Review", "agent: true\ntitle: Renamed"),
    },
    null,
  );
  const [r] = c.events(start, start + 1);
  assert.equal(r.title, "Renamed");
  assert.equal(r.agent, false);
  await assert.rejects(c.update(r.id, { title: "Bad" }, { agent: true }));
  await n.saveMd({ path: "Duplicate.md", content: content! }, null);
  assert.deepEqual(c.events(start, start + 1), [r]);
});
test("all-day exceptions keep the same date identity across zones and DST", () => {
  const date = "2027-03-14",
    key = Date.parse(date);
  const entry = editEntry(
    { title: "Day", allDay: true, startDate: date, endDate: "2027-03-15", rrule: "FREQ=DAILY;COUNT=2" },
    ny,
    "day",
  );
  const md = writeEntry("", entry);
  for (const tz of [ny, sh, "Asia/Kathmandu", "Pacific/Kiritimati"]) {
    const local = readEntry(md, tz)!;
    const found = instances(local, key - day, key + 3 * day);
    assert.deepEqual([...found.keys()], [key, key + day]);
    assert.equal(found.get(key)?.start, midnight(date, tz));
    assert.equal(found.get(key)?.end, midnight("2027-03-15", tz));
    local.exceptions = [JSON.stringify([key, null])];
    assert.deepEqual([...instances(local, key - day, key + 3 * day).keys()], [key + day]);
  }
});
import { reviewNote } from "../src/calendar/planning";
test("weekly snapshots preserve handwritten notes, no actionable copies", () => {
  const note = reviewNote("", "2027-01-11", ny, [["Next", ["- [ ] send [[link]]"]]]);
  const manual = "# Personal\n" + note + "personal summary\n";
  assert.equal(reviewNote(manual, "2027-01-11", ny, [["Next", ["- [ ] send [[link]]"]]]), manual);
  assert.ok(!note.includes("[ ]"));
  assert.throws(() => reviewNote("existing note", "2027-01-11", ny, []));
});
test("a later GTD preview interprets tomorrow at capture time in New York without writing", async () => {
  const captured = "2027-01-15T01:00:00.000Z";
  const text = "纽约明早十点开会";
  const md = organize("", { block: "quote", text, captured });
  assert.equal(organize(md, { block: "quote", text, captured }), md);
  const [task] = parseTasks(md);
  assert.ok(!task.text.includes("@captured") && task.raw.includes(captured));
  const { c, n } = service(async (_, user) => {
    assert.match(user, /现在：2027-01-14 周四 20:00（时区 America\/New_York）/);
    return JSON.stringify({ title: "开会", date: "2027-01-15", start: "10:00" });
  });
  const event = await c.draft(text, [], new AbortController().signal, Date.parse(captured));
  assert.equal(event.start, start);
  assert.equal(event.tzid, ny);
  assert.deepEqual(n.mdPaths(), []);
});
import { PersonalCalendar } from "../src/calendar/library";
import { defaultTemplates, renderTemplate, nowParts } from "../src/notes/template";
import { parseTags } from "../src/notes/paths";
test("R5 event templates create independent, readable all-day notes in both languages", () => {
  for (const lang of ["zh", "en"] as const) {
    const template = defaultTemplates(lang).find((t) => t.name === (lang === "en" ? "Event" : "日程"))!;
    const make = () =>
      readEntry(renderTemplate(template.content, { title: "Demo: Q&A", date: nowParts(ny, new Date(start)) }).text, ny)!;
    const a = make();
    assert.equal(a.title, "Demo: Q&A");
    assert.equal(a.startDate, "2027-01-15");
    assert.equal(a.endDate, "2027-01-16");
    assert.notEqual(a.uid, make().uid);
  }
});
test("R1 R13 show duplicate and invalid notes, preserve original even after rebuild", async () => {
  const { sql, c, n } = service();
  const cal = new PersonalCalendar(
    sql,
    () => n,
    () => sh,
  );
  const e = await c.create("internal", { ...base, reminder: 15 });
  const md = n.read({ id: e!.noteId }).content!;
  await n.saveMd({ path: "copy.md", content: md.replace("Review", "Copy") }, null);
  const bad = await n.saveMd({ path: "bad.md", content: md.replace("America/New_York", "Invalid/TZ") }, null);
  await n.saveMd({ path: "模板/ignore.md", content: md }, null);
  sql.exec("DELETE FROM cal_meta WHERE k='plan_cursor'");
  assert.deepEqual(
    cal.events(start, start + 1).map((x) => x.title),
    ["Review"],
  );
  assert.equal(reminders(cal.events(start, start + 1), []).length, 1);
  assert.ok(cal.problems().some((x) => x.path === "copy.md"));
  assert.ok(cal.problems().some((x) => x.path === "bad.md"));
  assert.ok(!cal.problems().some((x) => x.path.includes("ignore")));
  await n.remove({ id: bad.note.id });
  await n.remove({ path: "copy.md" });
  assert.deepEqual(cal.problems(), []);
});
test("R2 assistant may append minutes but cannot remove event metadata, move parent folder or delete note", async () => {
  const { c, n } = service();
  const e = await c.create("internal", base);
  const { note, content } = n.read({ id: e!.noteId });
  await assert.rejects(n.saveMd({ ...note, content: "no frontmatter", baseRev: note.rev }, "助理"), /日历工具/);
  await assert.rejects(n.move({ from: note.path.split("/")[0] }, "other", "助理"), /日历工具/);
  await assert.rejects(n.remove({ id: note.id }, note.rev, "助理"), /日历工具/);
  await n.saveMd({ ...note, content: content + "\nminutes", baseRev: note.rev }, "助理");
  assert.ok(n.read({ id: note.id }).content!.endsWith("minutes"));
});
test("R4 R12 explicit reference, ambiguous fallback and calendar zone settings", () => {
  const { c } = service();
  assert.equal(
    reference("London client, 9am New York time", sh, () => []),
    ny,
  );
  assert.throws(() => reference("伦敦和纽约开会", sh, () => []));
  c.setPrefs({ homeZone: ny, secondaryZone: "Asia/Kathmandu" });
  assert.equal(c.prefs().homeZone, ny);
  assert.throws(() => c.setPrefs({ homeZone: "not/a-zone" }));
  assert.equal(c.prefs().homeZone, ny);
});
test("R9 stage markers are hidden only on task lines", () => {
  assert.deepEqual(parseTags("- [ ] Report #work #gtd/next ^a\n#gtd/reference").sort(), ["gtd/reference", "work"]);
});
