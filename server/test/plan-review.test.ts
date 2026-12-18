// 评审 #174（GTD 与 Markdown 内置日历）时补的测试。
// 「缺陷复现」组在原提交上失败：它们按 Issue 的验收标准写断言，证明 2cb62b7 的实现有问题；修复后应转为通过。
// 其余为补齐覆盖的回归用例，当前应通过。
import { test } from "node:test";
import assert from "node:assert/strict";
import { pushConfigured } from "../src/secure";
import { fakeSql } from "./memory-helpers";
import { NotesService } from "../src/notes";
import { CalendarService } from "../src/calendar";
import { wall, stamp, midnight, readEntry, writeEntry } from "../src/calendar/personal";
import { reference, recommend } from "../src/calendar/planning";
import { reminders } from "../src/calendar/reminders";
import { claim } from "../src/calendar/delivery";
import { DEFAULT_TEMPLATES, DEFAULT_TEMPLATES_EN } from "../src/notes/template";

const ny = "America/New_York",
  sh = "Asia/Shanghai",
  hour = 3600000,
  day = 86400000;

function service(opts: { now?: () => number; tz?: string; complete?: (system: string, user: string) => Promise<string> } = {}) {
  const sql = fakeSql(),
    timeZone = () => opts.tz ?? sh;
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
    now: opts.now,
    complete: opts.complete,
    changed: () => {},
    google: {} as any,
    secret: async () => "",
    setSecret: async () => {},
  });
  c.init();
  return { c, n, sql };
}
const tool = (n: NotesService, name: string) => n.tools().find((t) => t.name === name)!;
const nyTen = wall("2027-01-15", "10:00", ny);
const meeting = { title: "Review", start: nyTen, end: nyTen + hour, tzid: ny };

// ───────────────────────── 缺陷复现（预期当前失败） ─────────────────────────

test("R1 两台设备离线改同一日程产生的冲突副本，不能让原日程从日历消失", async () => {
  const { c, n } = service();
  const created = (await c.create("internal", meeting))!;
  const { content, note } = n.read({ id: created.noteId });
  // 设备 A 已同步一次修改（rev 2）
  await n.saveMd({ id: note.id, path: note.path, baseRev: note.rev, content: content!.replace("title: Review", "title: A") }, "设备A");
  // 设备 B 仍基于 rev 1 离线修改后同步：按现有同步规则生成冲突副本（同一 uid）
  const r = await n.saveMd({ id: note.id, path: note.path, baseRev: note.rev, content: content!.replace("title: Review", "title: B") }, "设备B");
  assert.ok(r.conflict, "前提：服务器生成了冲突副本");
  const shown = c.events(nyTen - hour, nyTen + 2 * hour);
  // #175：手写重复 UID 提示冲突，不覆盖原件；两个设备并发改时段必须检测冲突并保留用户输入
  assert.equal(shown.filter((e) => e.noteId === note.id).length, 1, "原日程必须仍在日历上");
});

test("R1 复制一篇日程笔记（重复 uid）不能让原日程从日历和忙闲中消失", async () => {
  const { c, n } = service();
  const created = (await c.create("internal", meeting))!;
  const { content } = n.read({ id: created.noteId });
  await n.saveMd({ path: "复制的日程.md", content: content! }, null);
  assert.equal(c.events(nyTen, nyTen + 1).filter((e) => e.noteId === created.noteId).length, 1);
  assert.equal(c.busy(nyTen, nyTen + 1).length >= 1, true, "原日程仍应占忙闲");
});

test("R2 助理不能用 note_edit 绕过确认改用户建的日程时间", async () => {
  const { c, n } = service();
  const created = (await c.create("internal", meeting))!;
  const { content, note } = n.read({ id: created.noteId });
  const edit = tool(n, "note_edit");
  // note_edit 不需要用户确认（needsApproval 未设置）
  assert.equal(edit.needsApproval?.({ path: note.path }), undefined);
  const later = content!
    .replace(/^start: .*$/m, "start: " + stamp(nyTen + 5 * hour, ny))
    .replace(/^end: .*$/m, "end: " + stamp(nyTen + 6 * hour, ny));
  await edit.run({ path: note.path, content: later }, {} as never).catch(() => {});
  const [after] = c.events(nyTen - day, nyTen + day);
  // #180：助理不能绕过确认，通过笔记修改、移动或删除用户创建的受保护日程
  assert.equal(after?.start, nyTen, "用户建的日程不应被助理的 note_edit 改期");
});

test("R2 关闭「允许助理写日历」后，助理仍可用 note_create 写出一条会上日历的日程", async () => {
  const { c, n } = service();
  c.setPrefs({ agentWrite: false });
  const md = writeEntry("", {
    uid: "AAAAAAAA-0000-4000-8000-000000000001",
    title: "Injected",
    start: nyTen,
    end: nyTen + hour,
    allDay: false,
    startDate: null,
    endDate: null,
    tzid: ny,
    endTzid: ny,
    location: "",
    description: "",
    status: "CONFIRMED",
    transparent: false,
    exceptions: [],
  });
  await tool(n, "note_create")
    .run({ path: "日程/Injected.md", content: md }, {} as never)
    .catch(() => {});
  // #180：通用笔记工具对 event 属性的写入也要经过同一权限和确认校验
  assert.deepEqual(
    c.events(nyTen, nyTen + 1).map((e) => e.title),
    [],
    "助理写日历已关闭，不应出现助理绕过确认写入的日程",
  );
});

test("R3 先取消系列的某一次，再整组改时间，已取消的那次不能复活", async () => {
  const { c } = service({ tz: ny });
  await c.create("internal", { ...meeting, rrule: "FREQ=WEEKLY;COUNT=4" });
  const week2 = nyTen + 7 * day;
  const [second] = c.events(week2, week2 + 1);
  await c.remove(second.id); // 只取消这一次
  assert.equal(c.events(week2 - hour, week2 + 3 * hour).length, 0);
  const [first] = c.events(nyTen, nyTen + 1);
  await c.update(first.id, { start: nyTen + hour, end: nyTen + 2 * hour }, { scope: "series" });
  // #181：单次取消后再整组修改，不能出现幽灵或复活的实例
  assert.equal(c.events(week2 - hour, week2 + 3 * hour).length, 0, "第二周已取消，整组改时间后不应再出现");
});

test("R3 先单独移动系列的某一次，再整组改时间，不能出现重复实例", async () => {
  const { c } = service({ tz: ny });
  await c.create("internal", { ...meeting, rrule: "FREQ=WEEKLY;COUNT=4" });
  const week2 = nyTen + 7 * day;
  const [second] = c.events(week2, week2 + 1);
  await c.update(second.id, { start: week2 + day, end: week2 + day + hour }); // 这一次挪到周六
  const [first] = c.events(nyTen, nyTen + 1);
  await c.update(first.id, { start: nyTen + hour, end: nyTen + 2 * hour }, { scope: "series" });
  const list = c.events(week2 - day, week2 + 3 * day);
  assert.equal(list.length, 1, "第二周只能有一次（要么在挪过去的周六，要么在新时刻），实际：" + list.map((e) => stamp(e.start, ny)).join(", "));
});

test("R4 一句话里同时出现两个城市时，不能静默按用户所在时区解析", () => {
  // 「伦敦的客户，按纽约时间明早十点」：显式的「纽约时间」应优先；无法确定时应先问清
  let zone: string | undefined;
  try {
    zone = reference("和伦敦的客户开会，按纽约时间明早十点", sh, () => []);
  } catch {
    zone = "asked";
  }
  assert.notEqual(zone, sh, "不能静默退回北京时区");
});

test("R5 中英文都应有内置的日程（event）模板，并能被日历识别", () => {
  const names = [...DEFAULT_TEMPLATES, ...DEFAULT_TEMPLATES_EN].map((t) => t.name);
  // #175：新增 event 页面类型和中英文模板
  assert.ok(names.includes("日程") && names.includes("Event"), "缺少日程模板：" + names.join("、"));
});

test("R6 内置全天日程与外部全天日程在忙闲里的口径一致", async () => {
  const { c } = service();
  await c.create("internal", { title: "出差", allDay: true, startDate: "2027-01-15", endDate: "2027-01-16" });
  // 外部日历的全天事件不占忙闲（index.ts busy() 里 !r.all_day），内置的全天事件却把整天占满
  assert.equal(c.busy(midnight("2027-01-15", sh), midnight("2027-01-16", sh)).length, 0);
});

test("R7 服务器停机超过一小时错过的提醒，应留下「已错过」状态而不是静默丢弃", async () => {
  const { c, sql } = service();
  await c.create("internal", { ...meeting, reminder: 30 });
  const list = reminders(c.events(nyTen - day, nyTen + day), []);
  const late = nyTen - 30 * 60000 + 2 * hour;
  assert.equal(claim(sql, list, late).length, 0);
  // #183：无权限、离线错过……均有明确状态
  const recorded = sql.exec("SELECT count(*) AS n FROM plan_delivered").toArray()[0] as { n: number };
  assert.equal(recorded.n, 1, "错过的提醒应被记录，供应用内列表展示");
});

// ───────────────────────── 补齐覆盖（当前应通过） ─────────────────────────

test("纽约明早十点：固定 2027-01-15 01:00 UTC，北京 23:00，取消零写入、确认只建一个", async () => {
  const now = Date.parse("2027-01-15T01:00:00Z");
  const { c, n } = service({
    complete: async () => JSON.stringify({ title: "开会", date: "2027-01-15", start: "10:00" }),
  });
  const draft = await c.draft("纽约明早十点开会", [], new AbortController().signal, now);
  assert.equal(draft.start, nyTen);
  assert.equal(stamp(draft.start!, sh), "2027-01-15T23:00:00+08:00");
  assert.equal(n.mdPaths().length, 0, "草稿不写库");
  const requestId = crypto.randomUUID();
  const input = { title: draft.title, start: draft.start, end: draft.end, tzid: draft.tzid, requestId };
  await c.create("internal", input);
  await c.create("internal", input);
  assert.equal(n.mdPaths().length, 1, "重复确认只建一个");
});

test("东京与北京显示同一纽约会议：同一 UID 只出现一次，改显示区不产生修订", async () => {
  const { c, n } = service();
  const e = (await c.create("internal", meeting))!;
  const rev = n.read({ id: e.noteId }).note.rev;
  for (const tz of [sh, "Asia/Tokyo", "Asia/Kolkata", "Asia/Kathmandu", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    const list = c.events(nyTen - day, nyTen + day, tz);
    assert.equal(list.length, 1, tz);
    assert.equal(list[0].start, nyTen, tz);
  }
  assert.equal(stamp(nyTen, "Asia/Tokyo").slice(0, 16), "2027-01-16T00:00");
  assert.equal(n.read({ id: e.noteId }).note.rev, rev);
});

test("非整点时区：印度 +05:30、尼泊尔 +05:45、查塔姆 +13:45 往返一致", () => {
  for (const [tz, off] of [
    ["Asia/Kolkata", "+05:30"],
    ["Asia/Kathmandu", "+05:45"],
    ["Pacific/Chatham", "+13:45"],
  ] as const) {
    const t = wall("2027-01-15", "09:00", tz);
    assert.equal(stamp(t, tz), "2027-01-15T09:00:00" + off);
    const md = writeEntry("", {
      uid: "u",
      title: "x",
      start: t,
      end: t + hour,
      allDay: false,
      startDate: null,
      endDate: null,
      tzid: tz,
      endTzid: tz,
      location: "",
      description: "",
      status: "CONFIRMED",
      transparent: false,
      exceptions: [],
    });
    assert.equal(readEntry(md, sh)!.start, t);
  }
});

test("跨日期变更线：基里巴斯与萨摩亚相差 25 小时，全天日程保持原日期", async () => {
  const { c } = service({ tz: "Pacific/Kiritimati" });
  await c.create("internal", { title: "假日", allDay: true, startDate: "2027-01-15", endDate: "2027-01-16" });
  for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", sh, ny]) {
    const from = midnight("2027-01-15", tz);
    const [e] = c.events(from, from + 1, tz);
    assert.equal(e?.startDate, "2027-01-15", tz);
    assert.equal(e.start, from, tz);
    assert.equal(e.end, midnight("2027-01-16", tz), tz);
  }
});

test("跨夏令时拖动 60 分钟的块，实际时长仍是 60 分钟；重复小时用偏移区分", async () => {
  const { c } = service({ tz: ny });
  const before = wall("2027-03-13", "15:00", ny);
  const e = (await c.create("internal", { title: "Block", start: before, end: before + hour, tzid: ny }))!;
  const after = wall("2027-03-14", "15:00", ny);
  await c.update(e.id, { start: after, end: after + hour });
  const [moved] = c.events(after, after + 1);
  assert.equal(moved.end - moved.start, hour);
  assert.equal(after - before, 23 * hour, "跨春季切换实际只隔 23 小时");
});

test("23 小时与 25 小时的一天：日视图范围按当地零点，两次 01:30 分别命中", async () => {
  const { c } = service({ tz: ny });
  const [early, late] = [-4, -5].map((h) => Date.parse(`2027-11-07T01:30:00${h === -4 ? "-04:00" : "-05:00"}`));
  await c.create("internal", { title: "A", start: early, end: early + 15 * 60000, tzid: ny });
  await c.create("internal", { title: "B", start: late, end: late + 15 * 60000, tzid: ny });
  const from = midnight("2027-11-07", ny),
    to = midnight("2027-11-08", ny);
  assert.equal(to - from, 25 * hour);
  assert.deepEqual(
    c.events(from, to).map((e) => e.title),
    ["A", "B"],
  );
  assert.equal(c.events(to, to + day).length, 0);
});

test("跨午夜日程在两天都可见，指向同一篇笔记；午夜结束不多占一天", async () => {
  const { c } = service();
  const s = wall("2027-01-31", "22:00", sh);
  const e = (await c.create("internal", { title: "跨夜", start: s, end: wall("2027-02-01", "02:00", sh), tzid: sh }))!;
  const d1 = c.events(midnight("2027-01-31", sh), midnight("2027-02-01", sh));
  const d2 = c.events(midnight("2027-02-01", sh), midnight("2027-02-02", sh));
  assert.equal(d1[0].noteId, e.noteId);
  assert.equal(d2[0].noteId, e.noteId);
  const m = wall("2027-02-02", "22:00", sh);
  await c.create("internal", { title: "到午夜", start: m, end: midnight("2027-02-03", sh), tzid: sh });
  assert.equal(c.events(midnight("2027-02-03", sh), midnight("2027-02-04", sh)).length, 0);
});

test("回收站删除、恢复和索引全量重建后结果一致", async () => {
  const { c, n, sql } = service();
  const e = (await c.create("internal", meeting))!;
  const note = n.read({ id: e.noteId }).note;
  await n.remove({ id: note.id }, note.rev);
  assert.equal(c.events(nyTen, nyTen + 1).length, 0);
  const entry = n.trash().entries.find((x) => x.items.some((i) => i.id === note.id))!;
  await n.restore([entry.id], null);
  assert.equal(c.events(nyTen, nyTen + 1).length, 1);
  sql.exec("DELETE FROM plan_index");
  sql.exec("DELETE FROM cal_meta WHERE k='plan_cursor'");
  assert.equal(c.events(nyTen, nyTen + 1).length, 1);
});

test("移动日程笔记、改标题后 UID 和笔记 ID 不变", async () => {
  const { c, n } = service();
  const e = (await c.create("internal", meeting))!;
  await n.move({ id: e.noteId }, "归档/另一个名字.md", null);
  const [after] = c.events(nyTen, nyTen + 1);
  assert.equal(after.noteId, e.noteId);
  assert.equal(after.meetingKey, e.meetingKey);
});

test("非 event 类型的笔记、模板和普通 frontmatter 不被识别为日程", async () => {
  const { c, n } = service();
  await n.saveMd({ path: "会议/普通.md", content: "---\ntype: 会议\nstart: 2027-01-15T10:00:00-05:00\nend: 2027-01-15T11:00:00-05:00\n---\n" }, null);
  await n.saveMd({ path: "模板/日程.md", content: "---\ntype: event\nuid:\ntitle:\nstart:\nend:\n---\n" }, null);
  assert.equal(c.events(nyTen - day, nyTen + day).length, 0);
});

test("多人排期：北京 21:00 = 伦敦 13:00 = 纽约 08:00；三方 09–18 严格模式无交集", () => {
  const t = wall("2027-01-15", "21:00", sh);
  assert.equal(stamp(t, "Europe/London").slice(11, 16), "13:00");
  assert.equal(stamp(t, ny).slice(11, 16), "08:00");
  const team = [sh, "Europe/London", ny].map((tz) => ({ id: tz, name: tz, tz, hours: "09:00-18:00", week: [1, 2, 3, 4, 5] }));
  const from = midnight("2027-01-11", sh);
  assert.equal(recommend(team, from, from + 7 * day, 60).length, 0);
  const soft = recommend(team, from, from + 7 * day, 60, true);
  assert.ok(soft.length > 0 && soft.length <= 3);
  for (const s of soft) assert.ok(s.outside.some((m) => m > 0), "折中候选必须标出受影响的人");
});

test("多人排期：英美夏令时不同步的那一周（2027-03-15）伦敦与纽约只差 4 小时", () => {
  const t = wall("2027-03-17", "13:00", "Europe/London");
  assert.equal(stamp(t, ny).slice(11, 16), "09:00");
  const pair = ["Europe/London", ny].map((tz) => ({ id: tz, name: tz, tz, hours: "09:00-18:00", week: [1, 2, 3, 4, 5] }));
  const from = midnight("2027-03-17", "Europe/London");
  const [best] = recommend(pair, from, from + day, 60);
  assert.equal(stamp(best.start, ny).slice(11, 16), "09:00");
});

test("多人排期：午休、周末和实际窗口短于会议时长时不推荐", () => {
  const p = { id: "a", name: "a", tz: sh, hours: "09:00-10:00", lunch: "09:30-09:45", week: [1, 2, 3, 4, 5] };
  const sat = midnight("2027-01-16", sh);
  assert.equal(recommend([p], sat, sat + 2 * day, 30).length, 0, "周末没有工作时间");
  const mon = midnight("2027-01-18", sh);
  assert.equal(recommend([p], mon, mon + day, 30).length, 1, "09:00–09:30 正好放下 30 分钟");
  assert.equal(recommend([p], mon, mon + day, 45).length, 0, "午休把一小时切成 30 + 15 分钟，放不下 45 分钟");
});

test("待办提醒按带偏移的时刻计算，换设备时区不漂移", () => {
  const task = {
    noteId: "n",
    blockId: "b",
    raw: "- [ ] 报价 @remind(2027-01-15T17:00:00-05:00|America/New_York) ^b",
    text: "报价",
    done: false,
    cancelled: false,
    line: 0,
  } as any;
  const [r] = reminders([], [task]);
  assert.equal(stamp(r.at, sh), "2027-01-16T06:00:00+08:00");
});

// ───────────────────── App 本机库（core/local.ts）与服务器对照 ─────────────────────
import { LocalNotes, hostVault, localRequest, resetLocal, type Vault, type VaultFile } from "../core/local";
function vault(init: Record<string, string> = {}) {
  const files = new Map(Object.entries(init).map(([p, content]) => [p, { content, mtime: 1000 }]));
  let clock = 1000;
  const v: Vault = {
    list() {
      const out: VaultFile[] = [],
        dirs = new Set<string>();
      for (const [path, f] of files) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
        out.push({ path, dir: false, size: f.content.length, mtime: f.mtime });
      }
      for (const d of dirs) out.push({ path: d, dir: true, size: 0, mtime: 1000 });
      return out;
    },
    remove: (p) => { files.delete(p); },
    read: (p) => files.get(p)?.content ?? null,
    write: (p, content) => {
      files.set(p, { content, mtime: ++clock });
    },
  };
  const notes = new LocalNotes(v);
  const now = { year: 2027, month: 1, day: 15, hour: 9, minute: 0, second: 0, weekday: 5 };
  const call = <T = any>(method: string, path: string, body?: unknown) => {
    const r = notes.handle({ method, path, body: body === undefined ? null : JSON.stringify(body), now, settings: { language: "zh" } } as any);
    return { status: r.status, body: JSON.parse(r.body) as T };
  };
  return { files, call };
}
const q = (from: number, to: number, tz = sh) => `/notes/_events?from=${from}&to=${to}&tz=${encodeURIComponent(tz)}`;

test("R1 服务器和本机库使用相同路径挑选原件，不受文件顺序和查询范围影响", async () => {
  const { c, n } = service();
  const event = (await c.create("internal", meeting))!;
  const { note, content } = n.read({ id: event.noteId });
  const copy = content!.replace("title: Review", "title: Copy");
  const path = "A/副本.md";
  await n.saveMd({ path, content: copy }, null);
  const local = vault({ [path]: copy, [note.path]: content! });
  const titles = () => c.events(nyTen, nyTen + 1).map(e => e.title);
  assert.deepEqual(titles(), ["Review"]);
  assert.deepEqual(local.call("GET", q(nyTen, nyTen + 1)).body.events.map((e: { title: string }) => e.title), titles());

  // A duplicate outside the query window must not become visible just because the original is absent.
  const later = nyTen + 7 * day;
  await c.update(event.id, { start: later, end: later + hour });
  const moved = n.read({ id: note.id }).content!;
  const reversed = vault({ [note.path]: moved, [path]: copy });
  assert.deepEqual(titles(), []);
  assert.deepEqual(reversed.call("GET", q(nyTen, nyTen + 1)).body.events, []);
});

test("R3 系列改日期与已有例外冲突时说明下一步并保留原日程", async () => {
  const { c } = service({ tz: ny });
  await c.create("internal", { ...meeting, rrule: "FREQ=WEEKLY;COUNT=4" });
  const week2 = nyTen + 7 * day;
  await c.remove(c.events(week2, week2 + 1)[0].id);
  const first = c.events(nyTen, nyTen + 1)[0];
  await assert.rejects(
    c.update(first.id, { start: nyTen + day, end: nyTen + day + hour }, { scope: "series" }),
    /未保存.*只改这一次.*新建系列/,
  );
  assert.equal(c.events(nyTen, nyTen + 1)[0].id, first.id);
  assert.equal(c.events(week2, week2 + 1).length, 0);
});

test("本机库：新建、重试、改期、过期版本 409，与服务器展开结果一致", async () => {
  const { call, files } = vault();
  const requestId = crypto.randomUUID();
  const input = { ...meeting, rrule: "FREQ=WEEKLY;COUNT=3", requestId };
  const a = call("POST", "/notes/_events", input);
  assert.equal(a.status, 200);
  assert.equal(call("POST", "/notes/_events", input).status, 200, "回执丢失后重试");
  assert.equal(files.size, 1);
  const { c } = service();
  await c.create("internal", { ...input, requestId: crypto.randomUUID() });
  const range = [nyTen - day, nyTen + 30 * day] as const;
  const local = call<{ events: any[] }>("GET", q(...range)).body.events.map((e) => [e.start, e.end]);
  const remote = c.events(...range).map((e) => [e.start, e.end]);
  assert.deepEqual(local, remote, "本机与服务器的重复展开必须一致");
  const first = call<{ events: any[] }>("GET", q(...range)).body.events[0];
  assert.equal(call("PATCH", "/notes/_events", { id: first.id, title: "New" }).status, 200);
  assert.equal(call("PATCH", "/notes/_events", { id: first.id, title: "Stale" }).status, 409);
});

test("R8 本机库删除单次日程与服务器行为不一致：服务器移入回收站，本机留下 cancelled 笔记", async () => {
  const { call, files } = vault();
  call("POST", "/notes/_events", { ...meeting, requestId: crypto.randomUUID() });
  const [e] = call<{ events: any[] }>("GET", q(nyTen - day, nyTen + day)).body.events;
  assert.equal(call("DELETE", "/notes/_events?id=" + encodeURIComponent(e.id)).status, 200);
  const { c, n } = service();
  const s = (await c.create("internal", meeting))!;
  await c.remove(s.id);
  assert.equal(n.mdPaths().length, 0, "服务器：笔记进回收站");
  // 同一个动作在两端应该得到同样的数据：要么都进回收站，要么都标记取消
  assert.equal(files.size, 0, "本机：仍留下一篇 status: cancelled 的笔记，同步上去后两端数据形态不同");
});

test("本机库 GTD：离线收集与分类只改原行，重复提交不重复追加", () => {
  const { call, files } = vault();
  const capture = { block: "q1", text: "周五前交报价" };
  assert.equal(call("POST", "/notes/tasks/organize", capture).status, 200);
  assert.equal(call("POST", "/notes/tasks/organize", capture).status, 200);
  const inbox = files.get("Inbox.md")!.content;
  assert.equal(inbox.split("\n").filter((l) => l.includes("^q1")).length, 1);
  const raw = inbox.trim();
  const id = call<any[]>("GET", "/notes/tasks").body;
  const task = (Array.isArray(id) ? id : (id as any).tasks).find((t: any) => t.blockId === "q1");
  assert.ok(task, "收件箱任务能被待办列表读到");
  const r = call("POST", "/notes/tasks/organize", { id: task.noteId ?? task.id, line: task.line, raw, block: "q1", stage: "next" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(files.get("Inbox.md")!.content, /#gtd\/next \^q1/);
  assert.doesNotMatch(files.get("Inbox.md")!.content, /#gtd\/inbox/);
});

test("性能：一万条日程 + 两千篇普通笔记，记录首次索引、增量修改、切周、切月耗时（#177）", async () => {
  const { c, n, sql } = service();
  const base0 = wall("2027-01-04", "09:00", sh);
  for (let i = 0; i < 10000; i++) {
    const s = base0 + (i % 365) * day + (i % 8) * hour;
    await n.saveMd({ path: `日程/${i}.md`, baseRev: 0, content: writeEntry("", {
      uid: "U" + i, title: "E" + i, start: s, end: s + hour, allDay: false, startDate: null, endDate: null,
      tzid: sh, endTzid: sh, location: "", description: "", status: "CONFIRMED", transparent: false, exceptions: [],
      ...(i % 500 === 0 ? { rrule: "FREQ=WEEKLY" } : {}),
    }) + "\n正文 [[链接]]\n" }, null);
  }
  for (let i = 0; i < 2000; i++) await n.saveMd({ path: `笔记/${i}.md`, baseRev: 0, content: "# 普通笔记\n\n- [ ] 待办 " + i }, null);
  const time = (f: () => unknown) => { const t = performance.now(); const r = f(); return [performance.now() - t, r] as const; };
  const week = midnight("2027-03-01", sh), month = midnight("2027-03-01", sh);
  let reads = 0;
  const exec = sql.exec.bind(sql);
  sql.exec = ((query: string, ...bindings: any[]) => {
    const cursor = exec(query, ...bindings);
    if (query.includes("AS content FROM notes WHERE seq>")) reads += cursor.rowsRead;
    return cursor;
  }) as typeof sql.exec;
  const [first, w1] = time(() => c.events(week, week + 7 * day));
  const coldReads = reads;
  assert.ok(coldReads >= 12000);
  const [hotWeek, w2] = time(() => c.events(week + 7 * day, week + 14 * day));
  const [hotMonth, m] = time(() => c.events(month, midnight("2027-04-01", sh)));
  assert.equal(reads, coldReads);
  const target = (w1 as any[]).find((e) => !e.recurring)!;
  await c.update(target.id, { title: "改过" });
  const [incremental] = time(() => c.events(week, week + 7 * day));
  assert.equal(reads - coldReads, 1);
  console.log(JSON.stringify({ coldReads, incrementalReads: reads - coldReads, firstIndexMs: Math.round(first), hotWeekMs: Math.round(hotWeek), hotMonthMs: Math.round(hotMonth), incrementalMs: Math.round(incremental),
    weekEvents: (w2 as any[]).length, monthEvents: (m as any[]).length, indexed: (sql.exec("SELECT count(*) AS n FROM plan_index").toArray()[0] as any).n }));
  assert.equal((sql.exec("SELECT count(*) AS n FROM plan_index").toArray()[0] as any).n, 10000);
  assert.ok(c.events(week, week + 7 * day).some((e) => e.title === "改过"));
  assert.ok(hotWeek < first, "热查询不应重新扫描全部笔记");
});

import { parseTaskLine } from "../src/notes/todo";
test("R9 GTD 元数据不应污染待办正文和知识库标签（#176：保留普通待办展示）", () => {
  const t = parseTaskLine("- [ ] 报价 @deadline(2027-01-15T17:00:00-05:00|America/New_York) @project([[报价]]) @estimate(30) #gtd/next ^a")!;
  assert.equal(t.text, "报价", "列表、搜索和日历里显示的正文应只有「报价」");
  assert.ok(!t.tags.includes("gtd/next"), "GTD 分类不应变成用户标签");
});

import { instances, wallChoices } from "../src/calendar/personal";
import { deviceOwnsAlerts } from "../src/calendar/reminders";
import { occurrences, parseICS } from "../src/calendar/ics";

test("#180 a persisted approval binds target, timezone and operation, not the meeting title", async () => {
  const { c, n } = service();
  const add = c.tools().find((t) => t.name === "calendar_add_event")!;
  const args = { title: "Review", start: "2027-01-15 10:00", tzid: ny, requestId: "untrusted" };
  const approval = add.prepareApproval!(args);
  assert.ok(add.needsApproval!(args));
  assert.match(approval.detail, /Ardelva.*America\/New_York/);
  assert.deepEqual(n.mdPaths(), []);
  const execute = (input: Record<string, unknown>) => add.run!(input, {} as any);
  assert.match(approval.detail, /2027-01-15T23:00/);
  await assert.rejects(execute(add.prepareApproval!({ ...args, target: "飞书" }).args), /指定日历/);
  assert.deepEqual(n.mdPaths(), []);
  assert.match(approval.detail, /超出本人的工作时段/);
  const receipt = await execute(approval.args);
  assert.match(receipt.text, /Ardelva.*America\/New_York/);
  assert.match(receipt.text, /忙闲来源 · Ardelva/);
  await execute(JSON.parse(JSON.stringify(approval.args)));
  assert.equal(c.events(nyTen, nyTen + 1).length, 1);
  await execute(add.prepareApproval!(args).args);
  assert.equal(c.events(nyTen, nyTen + 1).length, 2);
  await assert.rejects(execute({ ...approval.args, approvedTarget: "removed" }), /目标已变化/);
  c.setPrefs({ agentWrite: false });
  await assert.rejects(execute(approval.args), /关闭/);
  assert.equal(n.mdPaths().length, 2);
});

const sample = (uid: string, title = "Original") =>
  `---\ntype: event\nuid: ${uid}\ntitle: ${title}\nstart: 2027-01-15T10:00:00-05:00\nend: 2027-01-15T11:00:00-05:00\ntzid: America/New_York\nreminder: 30\n---\n`;

test("#175 an earlier sorting duplicate never takes over, including rebuild, move, trash and restore", async () => {
  const { n, c, sql } = service();
  const first = await n.saveMd({ path: "Z.md", content: sample("EVT001") }, null);
  const titles = () => c.events(nyTen, nyTen + 1).map((e) => e.title);
  assert.deepEqual(titles(), ["Original"]);
  await n.saveMd({ path: "A.md", content: sample("EVT001", "Copy") }, null);
  assert.deepEqual(titles(), ["Original"]);
  sql.exec("DELETE FROM cal_meta WHERE k='plan_cursor'");
  assert.deepEqual(titles(), ["Original"]);
  assert.equal(reminders(c.events(nyTen, nyTen + 1), [])[0].title, "Original");
  await n.move({ id: first.note.id }, "Z2.md", null);
  assert.deepEqual(titles(), ["Original"]);
  await n.remove({ id: first.note.id });
  assert.deepEqual(titles(), []);
  await n.restore([n.trash().entries[0].id], null);
  assert.deepEqual(titles(), ["Original"]);
  const local = vault({ "Z.md": sample("EVT001") });
  const visible = () => local.call("GET", q(nyTen, nyTen + 1)).body;
  assert.equal(visible().events[0].title, "Original");
  local.files.set("A.md", { content: sample("EVT001", "Copy"), mtime: 2000 });
  assert.equal(visible().events[0].title, "Original");
  assert.equal(visible().problems[0].path, "A.md");
});

test("#177 device index reads changed bodies only and skips listing on unchanged native revision", () => {
  let reads = 0,
    lists = 0,
    version = 1;
  const notes = new LocalNotes({
    list: () => {
      lists++;
      return Array.from({ length: 12000 }, (_, i) => ({
        path: i + ".md",
        dir: false,
        size: 123,
        mtime: i ? 1 : version,
      }));
    },
    read: (path) => {
      reads++;
      return Number.parseInt(path) < 10000 ? sample("uid-" + path, path === "0.md" ? "v" + version : path) : "body";
    },
    write: () => assert.fail(),
  });
  const samples: { ms: number; reads: number; lists: number }[] = [];
  const read = (from: number, to: number) => {
    const t = performance.now(), before = reads, enumerations = lists;
    const r = notes.handle({ method: "GET", path: q(from, to), vaultRevision: version, now: {} as any });
    assert.equal(r.status, 200);
    samples.push({ ms: Math.round(performance.now() - t), reads: reads - before, lists: lists - enumerations });
    return JSON.parse(r.body).events;
  };
  assert.equal(read(nyTen, nyTen + day).length, 10000);
  assert.equal(read(nyTen + 70 * day, nyTen + 77 * day).length, 0);
  assert.equal(read(nyTen + 70 * day, nyTen + 100 * day).length, 0);
  assert.deepEqual([reads, lists], [12000, 1]);
  version++;
  assert.ok(read(nyTen, nyTen + day).some((e: any) => e.title === "v2"));
  assert.deepEqual([reads, lists], [12001, 2]);
  const [cold, hotWeek, hotMonth, incremental] = samples;
  console.log(JSON.stringify({ device: { cold, hotWeek, hotMonth, incremental } }));
});

test("#181 EXDATE matches ICS, local projections, override cancellation, edits and reminder windows", async () => {
  const md = sample("series").replace(
    "reminder:",
    "rrule: FREQ=WEEKLY;COUNT=3\nexdate: 2027-01-22T10:00:00-05:00\nreminder:",
  );
  const ics = parseICS(
    "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:series\nDTSTART;TZID=America/New_York:20270115T100000\nDTEND;TZID=America/New_York:20270115T110000\nRRULE:FREQ=WEEKLY;COUNT=3\nEXDATE:20270122T150000Z\nEND:VEVENT\nEND:VCALENDAR",
  )!;
  const end = nyTen + 20 * day;
  const keys = occurrences(ics, nyTen, end, ny).map((x) => ("ms" in x.start ? x.start.ms : 0));
  assert.deepEqual(keys, [nyTen, nyTen + 14 * day]);
  const local = vault({ "series.md": md });
  assert.deepEqual(
    local.call("GET", q(nyTen, end)).body.events.map((e: any) => e.start),
    keys,
  );
  const { n, c, sql } = service();
  await n.saveMd({ path: "series.md", content: md }, null);
  const range = () => c.events(nyTen, end);
  assert.deepEqual(
    range().map((e) => e.start),
    keys,
  );
  await c.update(range()[0].id, { start: nyTen + hour, end: nyTen + 2 * hour }, { scope: "series" });
  sql.exec("DELETE FROM cal_meta WHERE k='plan_cursor'");
  assert.deepEqual(
    reminders(range(), []).map((r) => r.at),
    keys.map((k) => k + hour / 2),
  );
  const restored = readEntry(n.read({ path: "series.md" }).content!, ny)!;
  assert.deepEqual(restored.excluded, [nyTen + 7 * day + hour]);
  assert.throws(() => readEntry(md.replace("2027-01-22T10:00:00-05:00", "invalid"), ny));
});

test("#181 explicit second fold, all-day exclusions, UNTIL and visible expansion limit", () => {
  const fold = wallChoices("2027-11-07", "01:30", ny)[1];
  const md = sample("fold")
    .replace("2027-01-15T10:00:00-05:00", "2027-11-07T01:30:00-05:00")
    .replace("2027-01-15T11:00:00-05:00", "2027-11-07T02:30:00-05:00")
    .replace("reminder:", "rrule: FREQ=DAILY;COUNT=2\nreminder:");
  assert.equal(instances(readEntry(md, ny)!, fold - hour, fold + hour).has(fold), true);
  const all =
    "---\ntype: event\nuid: days\ntitle: test\nall_day: true\nstart: 2027-01-15\nend: 2027-01-16\nrrule: FREQ=DAILY;UNTIL=20270118\nEXDATE: [2027-01-16, 2027-01-17]\n---\n";
  for (const tz of [ny, sh]) {
    const e = readEntry(all, tz)!;
    assert.deepEqual(
      [...instances(e, nyTen - day, nyTen + 7 * day).values()].map((x) => x.startDate),
      ["2027-01-15", "2027-01-18"],
    );
    assert.throws(() => instances({ ...e, rrule: "FREQ=DAILY" }, nyTen, nyTen + 2100 * day), /上限/);
  }
});

test("#183 waiting uses home time, explicit override wins, completed and date-only tasks stay silent", () => {
  const local = vault({
    "T.md":
      "- [ ] wait #gtd/waiting @follow(2027-01-16) ^w\n- [ ] due 📅 2027-01-16 ^d\n- [x] closed #gtd/waiting @follow(2027-01-16) ^c\n",
  });
  const get = () => local.call("GET", "/notes/_plan-alerts?now=" + nyTen + "&tz=Asia%2FShanghai").body;
  assert.deepEqual(
    get().map((x: any) => x.at),
    [wall("2027-01-16", "09:00", sh)],
  );
  assert.equal(JSON.stringify(get()).includes("wait"), false);
  local.files.set("T.md", {
    mtime: 2000,
    content: "- [ ] wait #gtd/waiting @follow(2027-01-16) @remind(2027-01-16T17:00:00-05:00|America/New_York) ^w",
  });
  assert.deepEqual(
    get().map((x: any) => x.at),
    [wall("2027-01-16", "17:00", ny)],
  );
  local.files.delete("T.md");
  assert.deepEqual(get(), []);
  assert.equal(deviceOwnsAlerts(false, true, true), false);
  assert.equal(deviceOwnsAlerts(false, false, true), true);
  assert.equal(deviceOwnsAlerts(true, true, true), true);
  assert.equal(deviceOwnsAlerts(false, true, false), true);
});

test("#175 device all-day retries and edits preserve dates across display zones", () => {
  const { call, files } = vault();
  const path = "/notes/_events?tz=Asia%2FShanghai";
  const input = {
    title: "Holiday",
    allDay: true,
    startDate: "2027-01-15",
    endDate: "2027-01-16",
    requestId: crypto.randomUUID(),
  };
  const first = call("POST", path, input);
  assert.equal(first.status, 200);
  const retry = call("POST", path, input);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.event.id, first.body.event.id);
  assert.equal(call("PATCH", path, { id: retry.body.event.id, title: "Changed" }).status, 200);
  assert.equal(files.size, 1);
  const events = call("GET", q(nyTen - day, nyTen + day)).body.events;
  assert.deepEqual(
    events.map((e: any) => [e.title, e.startDate, e.endDate]),
    [["Changed", "2027-01-15", "2027-01-16"]],
  );
});

test("#183 rescheduling and cancelling a series occurrence invalidate previous delivery times", async () => {
  let now = nyTen - hour;
  const { c, sql } = service({ now: () => now });
  c.setPrefs({ planAlerts: true });
  await c.create("internal", { ...meeting, rrule: "FREQ=WEEKLY;COUNT=3", reminder: 30 });
  const deliveries: string[] = [];
  const poll = () => c.runReminders((x) => deliveries.push(x));
  assert.equal(poll(), nyTen - hour / 2);
  const series = () => c.events(nyTen, nyTen + 20 * day);
  await c.update(series()[0].id, { start: nyTen + hour, end: nyTen + 2 * hour }, { scope: "single" });
  now = nyTen - hour / 2;
  assert.equal(poll(), nyTen + hour / 2);
  assert.equal(deliveries.length, 0);
  now += hour;
  poll();
  sql.exec("DELETE FROM cal_meta WHERE k='plan_cursor'");
  poll();
  assert.equal(deliveries.length, 1);
  await c.remove(series()[1].id, { scope: "single" });
  now = nyTen + 7 * day - hour / 2;
  poll();
  assert.equal(deliveries.length, 1);
});

test("#177 switching vault generation drops projections even with matching paths and revision numbers", (t) => {
  let title = "A";
  t.mock.method(hostVault, "list", () => [{ path: "same.md", dir: false, size: 123, mtime: 1 }]);
  t.mock.method(hostVault, "read", () => sample("same", title));
  const read = (vaultGeneration: string) => {
    const r = localRequest({ method: "GET", path: q(nyTen, nyTen + day), now: {} as any, vaultRevision: 1, vaultGeneration });
    return JSON.parse(r.body).events.map((e: any) => e.title);
  };
  try {
    assert.deepEqual(read("user1-device"), ["A"]);
    title = "B";
    assert.deepEqual(read("user1-other-library"), ["B"]);
    title = "C";
    assert.deepEqual(read("user2-device"), ["C"]);
  } finally {
    resetLocal();
  }
});

test("#194 one series that hits the expansion limit is reported without hiding other events or reminders", async () => {
  let answer = JSON.stringify({kind: "task", due: "2027-01-15"});
  const { c, n } = service({ tz: ny, now: () => nyTen - 2 * hour, complete: async (_, prompt) => {
    assert.match(prompt, /日历信息不完整/);
    assert.doesNotMatch(prompt, /工作时间空闲/);
    return answer;
  } });
  c.setPrefs({ planAlerts: true });
  const old = wall("2008-01-01", "08:00", ny);
  const long = { title: "Long", start: old, end: old + hour, tzid: ny, rrule: "FREQ=DAILY;COUNT=9000" };
  const longEvent = (await c.create("internal", long))!;
  await c.create("internal", { ...meeting, reminder: 30 });
  const titles = c.events(nyTen - hour, nyTen + 2 * hour).map((e) => e.title);
  assert.deepEqual(titles, ["Review"]);
  const problems = (c as any).internal.problems();
  assert.deepEqual(
    problems.map((p: any) => [p.id, /上限/.test(p.reason)]),
    [[longEvent.noteId, true]],
  );
  assert.doesNotThrow(() => c.runReminders(() => {}));
  assert.throws(() => c.busy(nyTen - 2 * hour, nyTen - hour), /忙闲信息不完整/);
  for (const name of ["calendar_free_busy", "calendar_find_slots"]) {
    const tool = c.tools().find(t => t.name === name)!;
    await assert.rejects(tool.run!({ from: "2027-01-15", to: "2027-01-15", duration_minutes: 30 }, {} as any), /忙闲信息不完整/);
  }
  const signal = new AbortController().signal;
  assert.equal((await c.quick("交报价", [], signal)).kind, "task");
  answer = JSON.stringify({kind: "event", title: "开会", date: "2027-01-15", start: "10:00", end: "11:00"});
  await assert.rejects(c.quick("找时间开会", [], signal), /忙闲信息不完整/);
  await assert.rejects(c.draft("找时间开会", [], signal), /忙闲信息不完整/);
  const agenda = c.tools().find(t => t.name === "calendar_agenda")!;
  const partial = await agenda.run!({ from: "2027-01-15", to: "2027-01-15" }, {} as any);
  assert.match(partial.text, /结果不完整/);
  assert.match(partial.text, /Review/);
  c.setCalendar("internal", { busy: false });
  assert.deepEqual(c.busy(nyTen, nyTen + hour), []);
  c.setCalendar("internal", { busy: true });
  assert.equal(c.busy(old, old + hour).length, 1, "a complete window clears the previous failure");

  const md = (id: string) => n.read({ id }).content!;
  const local = vault({ "long.md": md(longEvent.noteId), "review.md": md(c.events(nyTen, nyTen + 1)[0].noteId) });
  const r = local.call("GET", q(nyTen - hour, nyTen + 2 * hour, ny));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.events.map((e: any) => e.title), ["Review"]);
  assert.deepEqual(r.body.problems.map((p: any) => p.path), ["long.md"]);
  assert.equal(r.body.incomplete, true);
  const alerts = local.call("GET", `/notes/_plan-alerts?now=${nyTen - 2 * hour}&tz=${encodeURIComponent(ny)}`);
  assert.equal(alerts.status, 200);
  assert.equal(alerts.body.length, 1);
});

test("#194 a copy takes over once the owner stops carrying the UID or is purged, but not while it is in the trash", async () => {
  const { n, c } = service();
  const titles = () => c.events(nyTen, nyTen + 1).map((e) => e.title);
  const problems = () => (c as any).internal.problems().map((p: any) => p.path);
  const first = await n.saveMd({ path: "Z.md", content: sample("EVT194") }, null);
  await n.saveMd({ path: "A.md", content: sample("EVT194", "Copy") }, null);
  assert.deepEqual(titles(), ["Original"]);
  assert.deepEqual(problems(), ["A.md"]);
  // Trash keeps ownership; emptying the trash hands over.
  await n.remove({ id: first.note.id });
  assert.deepEqual(titles(), []);
  await n.purge();
  assert.deepEqual(titles(), ["Copy"]);
  assert.deepEqual(problems(), []);

  // Changing the owner's UID hands over too, and the owner keeps its own new event.
  const second = await n.saveMd({ path: "Y.md", content: sample("EVT195") }, null);
  await n.saveMd({ path: "B.md", content: sample("EVT195", "Copy 2") }, null);
  const cur = n.read({ id: second.note.id });
  await n.saveMd({ id: cur.note.id, path: cur.note.path, baseRev: cur.note.rev, content: sample("EVT196", "Renamed") }, null);
  assert.deepEqual(titles().sort(), ["Copy", "Copy 2", "Renamed"]);
  assert.deepEqual(problems(), []);
});

test("#194 device: deleting the owner lets the copy take over in the same session, as after a cold start", () => {
  const local = vault({ "Z.md": sample("EVT001") });
  const visible = () => local.call("GET", q(nyTen, nyTen + 1)).body;
  assert.equal(visible().events[0].title, "Original");
  local.files.set("A.md", { content: sample("EVT001", "Copy"), mtime: 2000 });
  assert.deepEqual(visible().problems.map((p: any) => p.path), ["A.md"]);
  local.files.delete("Z.md");
  const after = visible();
  assert.deepEqual(after.events.map((e: any) => e.title), ["Copy"]);
  assert.deepEqual(after.problems, []);
  const cold = vault({ "A.md": sample("EVT001", "Copy") });
  assert.deepEqual(cold.call("GET", q(nyTen, nyTen + 1)).body.events.map((e: any) => e.title), ["Copy"]);
});

test("#194 setup reports whether server push can reach a registered device", async () => {
  const config = { key: "key", keyId: "id", teamId: "team", topic: "app" };
  assert.equal(pushConfigured(config), true);
  for (const field of Object.keys(config)) assert.equal(pushConfigured({ ...config, [field]: undefined }), false);
  const setup = async (pushReachable?: () => boolean) => {
    const { c } = service();
    (c as any).d.google = { configured: () => false };
    if (pushReachable) (c as any).d.pushReachable = pushReachable;
    const url = new URL("https://x.test/calendar/accounts");
    const res = await c.handleHTTP(new Request(url), "accounts", url, "owner");
    return (await res.json()) as { push: boolean };
  };
  assert.equal((await setup()).push, false);
  assert.equal((await setup(() => false)).push, false);
  assert.equal((await setup(() => true)).push, true);
  // A browser on a Mac keeps its own alerts unless push really reaches a device.
  const mac = true;
  assert.equal(deviceOwnsAlerts(false, mac && false, true), true);
  assert.equal(deviceOwnsAlerts(false, mac && true, true), false);
});

test("#194 missing creation dates use mtime when choosing the owner on cold start", () => {
  for (const created of [1000, undefined]) {
    const notes = new LocalNotes({
      list: () => [
        { path: "A.md", dir: false, size: 100, mtime: 2000 },
        { path: "Z.md", dir: false, size: 100, mtime: 1000, created },
      ],
      read: path => sample("SAME", path === "Z.md" ? "Original" : "Copy"),
      write: () => assert.fail(),
    });
    const response = notes.handle({ method: "GET", path: q(nyTen, nyTen + day), now: {} as any });
    const { events, problems } = JSON.parse(response.body);
    assert.deepEqual(events.map((e: any) => e.title), ["Original"]);
    assert.deepEqual(problems.map((p: any) => p.path), ["A.md"]);
  }
});
