// 运行：npx tsx --test test/note-todo.test.ts
// 用例在 test/fixtures/note-todo.json（iOS 的 NoteTodo.swift 用同一份）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dateFromWord, dueInText, hasClockTime, looksTimed, parseDueReply, todoSuggestions, nextDate, parseRecurrence, parseTaskLine, parseTasks, listedTasks, runTaskQuery, setTaskDate, setTaskPriority, taskGroup, todoCalendar, toggleTask, type DateField, type Priority } from "../src/notes/todo";

const fx = JSON.parse(readFileSync(new URL("./fixtures/note-todo.json", import.meta.url), "utf8"));
const today: string = fx.today;

test("解析待办行", () => {
  for (const c of fx.parse) {
    const t = parseTaskLine(c.line);
    if (!c.expected) { assert.equal(t, null, c.line); continue; }
    const { raw, indent, ...rest } = t!;
    assert.deepEqual(rest, c.expected, c.line);
  }
});

test("重复规则", () => {
  for (const c of fx.recurrence) assert.deepEqual(parseRecurrence(c.text), c.expected, c.text);
  for (const c of fx.next) assert.equal(nextDate(parseRecurrence(c.rule)!, c.from), c.expected, `${c.rule} ${c.from}`);
});

test("勾选、取消勾选、生成下一次", () => {
  for (const c of fx.toggle) assert.deepEqual(toggleTask(c.md, c.line, today), c.expected, `${c.md} @${c.line}`);
});

test("改日期、优先级", () => {
  for (const c of fx.setDate) assert.equal(setTaskDate(c.raw, c.field as DateField, c.value), c.expected, c.raw);
  for (const c of fx.setPriority) assert.equal(setTaskPriority(c.raw, c.priority as Priority | null), c.expected, c.raw);
});

test("分组", () => {
  for (const c of fx.group) assert.equal(taskGroup({ done: false, cancelled: false, due: null, scheduled: null, start: null, ...c.task }, today), c.expected, JSON.stringify(c.task));
});

test("查询块", () => {
  const all = parseTasks(fx.query.md).map((t) => ({ ...t, path: fx.query.path }));
  for (const c of fx.query.cases) {
    const r = runTaskQuery(all, c.query, today);
    assert.deepEqual(r.tasks.map((t) => t.line), c.expected, c.query);
    assert.equal(r.total, c.total);
    assert.deepEqual(r.errors, c.errors);
  }
});

test("日历订阅：只放有到期日、没完成的；uid 稳定；长行折行", async () => {
  const tasks = parseTasks("- [ ] 交报价单，给客户; 带逗号 📅 2026-12-10\n- [x] 完成的 📅 2026-12-01\n- [ ] 没日期\n- [ ] " + "很长".repeat(40) + " 📅 2026-12-11")
    .map((t) => ({ ...t, path: "工作/客户.md", noteId: "N1" }));
  const ics = await todoCalendar(tasks, { name: "Ardelva 待办", url: (id) => `https://x.test/notes/${id}`, now: new Date("2026-12-05T00:00:00Z") });
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.equal(ics.match(/BEGIN:VEVENT/g)?.length, 2);
  assert.match(ics, /DTSTART;VALUE=DATE:20261210\r\nDTEND;VALUE=DATE:20261211/);
  assert.ok(ics.includes("SUMMARY:☐ 交报价单，给客户\\; 带逗号\r\n"), "分号要转义");
  for (const l of ics.split("\r\n")) assert.ok(new TextEncoder().encode(l).byteLength <= 75, l);
  // 改到期日 uid 不变
  const moved = parseTasks("- [ ] 交报价单，给客户; 带逗号 📅 2026-12-12").map((t) => ({ ...t, path: "工作/客户.md", noteId: "N1" }));
  const uid = (s: string) => /UID:(\S+)/.exec(s)![1];
  assert.equal(uid(await todoCalendar(moved, { name: "x" })), uid(ics));
});

test("「@明天」补全", () => {
  for (const c of fx.dateWords) assert.equal(dateFromWord(c.word, today), c.expected, c.word);
  for (const c of fx.suggest) assert.deepEqual(todoSuggestions(c.query, today), c.expected, c.query);
});

test("「@」补全：英文（解析两种语言都认，lang = en 时给英文的词）", () => {
  for (const c of fx.dateWordsEn) assert.equal(dateFromWord(c.word, today), c.expected, c.word);
  for (const c of fx.suggestEn) assert.deepEqual(todoSuggestions(c.query, today, "en"), c.expected, c.query);
});

test("快速添加：写了钟点的当日程，没写的当待办", () => {
  for (const s of ["明天下午3点和张三评审", "周五 10:00 站会", "十点半开会", "下午两点见投资人", "lunch with Tom at noon", "call at 3pm tomorrow", "Review 15:30", "明早 9 点跑步"]) {
    assert.equal(hasClockTime(s), true, s);
  }
  for (const s of ["交报价单 @周五", "回复王总邮件", "确认佳耐美1月14日来访", "回复 Tom：CME102 模组散热/SODIMM", "订单 S-263411042 30% 折扣", "看 12-20 的报告", "v2.3 release", "下午回复邮件"]) {
    assert.equal(hasClockTime(s), false, s);
  }
});

test("快速添加：句子里自然写的日期当到期日", () => {
  const today = "2026-12-09"; // 周三
  const cases: [string, string | null][] = [
    ["最晚后天给客户发邮件", "2026-12-11"],
    ["明天交报价单", "2026-12-10"],
    ["周五前把合同发出去", "2026-12-11"],
    ["下周一例会准备材料", "2026-12-14"],
    ["周末整理照片", "2026-12-12"],
    ["12月20号续费域名", "2026-12-20"],
    ["send the deck next friday", "2026-12-18"],
    ["call mom tomorrow", "2026-12-10"],
    ["给客户发邮件", null],
    ["看一下 monitoring 面板", null],
  ];
  for (const [s, d] of cases) assert.equal(dueInText(s, today), d, s);
});

test("快速添加：规则认不出、像是写了时间的才问模型", () => {
  for (const s of ["月底前交报销", "两周内把方案改完", "下下周三约牙医", "季度末对账", "春节前买票", "finish the report by end of month"]) assert.equal(looksTimed(s), true, s);
  for (const s of ["给客户发邮件", "买牛奶", "review the PR"]) assert.equal(looksTimed(s), false, s);
  const today = "2026-12-09";
  assert.equal(parseDueReply('{"due": "2026-12-31"}', today), "2026-12-31");
  assert.equal(parseDueReply('好的：\n```json\n{"due":"2026-12-23"}\n```', today), "2026-12-23");
  assert.equal(parseDueReply('{"due": null}', today), null);
  assert.equal(parseDueReply('{"due": "2020-01-01"}', today), null);
  assert.equal(parseDueReply("不知道", today), null);
});

test("汇总页不列没写内容的空条目", () => {
  const md = "- [ ] 买菜\n- [ ]\n- [ ]   \n- [ ] \n* [x] \n1. [ ]\n- [ ] 📅 2026-12-20\n  - [ ] 子项 ⏫\n- [ ] #标签";
  assert.equal(parseTasks(md).length, 9);
  assert.deepEqual(listedTasks(md).map((t) => [t.line, t.text]), [[0, "买菜"], [7, "子项"], [8, "#标签"]]);
});
