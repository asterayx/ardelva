// 定时任务的时间计算、插话之外的纯函数、读网页的外泄检查
// 运行：npx tsx --test test/tasks.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextRun, normalizeSchedule, zonedTime, localParts, describeSchedule, parseLocalDateTime } from "../src/tasks";
import { exfilRisk, urlsIn } from "../src/runner";
import { withContext } from "../src/llm/core";
import { newMessage } from "../src/types";

const SH = "Asia/Shanghai";
const NY = "America/New_York";
const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

test("zonedTime：上海 08:00 = UTC 00:00", () => {
  assert.equal(iso(zonedTime(2026, 12, 4, 8, 0, SH)), "2026-12-04T00:00:00.000Z");
  const p = localParts(Date.UTC(2026, 11, 4, 0, 0), SH);
  assert.deepEqual([p.y, p.m, p.d, p.h, p.min], [2026, 12, 4, 8, 0]);
});

test("zonedTime：纽约夏令时与冬令时", () => {
  assert.equal(iso(zonedTime(2026, 7, 1, 9, 0, NY)), "2026-07-01T13:00:00.000Z");
  assert.equal(iso(zonedTime(2026, 12, 1, 9, 0, NY)), "2026-12-01T14:00:00.000Z");
  // 跳过的 02:30（3 月 8 日）顺延
  const t = zonedTime(2026, 3, 8, 2, 30, NY);
  assert.ok(t >= Date.UTC(2026, 2, 8, 6, 30) && t <= Date.UTC(2026, 2, 8, 7, 30));
});

test("daily：今天没过就今天，过了就明天", () => {
  const s = normalizeSchedule({ type: "daily", time: "08:00" }, SH);
  const before = Date.UTC(2026, 11, 3, 23, 0); // 上海 12-04 07:00
  assert.equal(iso(nextRun(s, before, SH)), "2026-12-04T00:00:00.000Z");
  const after = Date.UTC(2026, 11, 4, 1, 0); // 上海 12-04 09:00
  assert.equal(iso(nextRun(s, after, SH)), "2026-12-05T00:00:00.000Z");
  // 恰好等于时间点：取下一次
  assert.equal(iso(nextRun(s, Date.UTC(2026, 11, 4, 0, 0), SH)), "2026-12-05T00:00:00.000Z");
});

test("daily + weekdays：只在工作日", () => {
  // 2026-12-04 是周五
  const s = normalizeSchedule({ type: "daily", time: "08:00", weekdays: [1, 2, 3, 4, 5] }, SH);
  const fri9 = Date.UTC(2026, 11, 4, 1, 0);
  assert.equal(iso(nextRun(s, fri9, SH)), "2026-12-07T00:00:00.000Z"); // 下周一
  assert.equal(describeSchedule(s, SH), "每周一、二、三、四、五 08:00");
});

test("monthly：当月没有这一天时用最后一天", () => {
  const s = normalizeSchedule({ type: "monthly", day: 31, time: "09:30" }, SH);
  const t = nextRun(s, Date.UTC(2027, 1, 1), SH); // 2027-02
  assert.equal(iso(t), "2027-02-28T01:30:00.000Z");
});

test("interval 与 once", () => {
  assert.throws(() => normalizeSchedule({ type: "interval", minutes: 10 }, SH));
  const s = normalizeSchedule({ type: "interval", minutes: 120 }, SH);
  assert.equal(nextRun(s, 0, SH), 120 * 60_000);
  const o = normalizeSchedule({ type: "once", at: "2026-12-05 08:00" }, SH);
  assert.equal(iso((o as any).at), "2026-12-05T00:00:00.000Z");
  assert.equal(nextRun(o, Date.UTC(2026, 11, 6), SH), null);
  assert.equal(iso(parseLocalDateTime("2026-12-05T08:00", NY)), "2026-12-05T13:00:00.000Z");
  assert.throws(() => normalizeSchedule({ type: "daily", time: "25:00" }, SH));
  assert.throws(() => normalizeSchedule({ type: "weekly" }, SH));
});

test("exfilRisk：带数据的网址需要确认，正常网址放行", () => {
  const known = new Set(["example.com", "news.ycombinator.com"]);
  assert.equal(exfilRisk("https://example.com/article/123", known), null);
  assert.equal(exfilRisk("https://news.ycombinator.com/item?id=4242", known), null);
  assert.equal(exfilRisk("https://unknown.org/page", known), null); // 无参数的普通页面
  assert.ok(exfilRisk("https://evil.test/c?d=aGVsbG8gd29ybGQgbXkgc2VjcmV0IGlzIGhlcmUgcGxlYXNlIGxlYWs=", known));
  assert.ok(exfilRisk("https://evil.test/?q=1", known)); // 没出现过的网站带参数
  assert.ok(exfilRisk("https://example.com/x?" + "a=1&".repeat(40), known));
  assert.ok(exfilRisk("https://evil.test/" + "Q".repeat(90), known));
  assert.ok(exfilRisk("https://" + "a".repeat(45) + ".evil.test/", known));
});

test("urlsIn：从任意工具参数里找出网址", () => {
  assert.deepEqual(urlsIn({ q: "看看 https://a.test/x?y=1 和 http://b.test/", opts: { list: ["https://c.test/z"] }, n: 3 }),
    ["https://a.test/x?y=1", "http://b.test/", "https://c.test/z"]);
  assert.deepEqual(urlsIn({ q: "没有网址" }), []);
});

test("withContext：动态上下文放在用户消息前面", () => {
  const m = newMessage("user", { text: "你好", contextBlock: "用户当前本地时间：…" });
  assert.equal(withContext(m), "<context>\n用户当前本地时间：…\n</context>\n\n你好");
  assert.equal(withContext(newMessage("user", { text: "hi" })), "hi");
});

test("zonedTime：夏令时跳过的时间顺延（UTC 以西和以东都一样）", () => {
  const local = (ms: number, tz: string) => { const p = localParts(ms, tz); return `${p.m}-${p.d} ${p.h}:${p.min}`; };
  assert.equal(local(zonedTime(2026, 3, 8, 2, 30, "America/New_York"), "America/New_York"), "3-8 3:30");
  assert.equal(local(zonedTime(2026, 3, 29, 2, 30, "Europe/Berlin"), "Europe/Berlin"), "3-29 3:30");
  // 秋天回拨：重复的那一小时取第一次
  assert.equal(new Date(zonedTime(2026, 11, 1, 1, 30, "America/New_York")).toISOString(), "2026-11-01T05:30:00.000Z");
  assert.equal(new Date(zonedTime(2026, 6, 1, 9, 0, "Asia/Shanghai")).toISOString(), "2026-06-01T01:00:00.000Z");
});

test("一次性任务严格检查日期、时间和时区偏移", () => {
  for (const input of ["2027-02-29 09:00", "2027-02-01 27:75", "2027-05-08 13:15xxx"]) {
    assert.throws(() => parseLocalDateTime(input, SH));
  }
  assert.equal(iso(parseLocalDateTime("2027-06-01T09:00:00Z", SH)), "2027-06-01T09:00:00.000Z");
});

test("拒绝过去的时间不创建、不重命名对话，也不广播", async () => {
  const { TaskService } = await import("../src/tasks");
  const events: unknown[] = [];
  const service = new TaskService({
    timeZone: () => SH, fire: () => false, emit: e => events.push(e), reschedule: () => events.push("schedule"),
    store: {
      createConversation: () => events.push("create"), renameConversation: () => events.push("rename"),
      saveTask: () => events.push("save"), task: () => ({ enabled: true }),
    } as unknown as import("../src/store").Store,
  });
  const input = {title:"标题",prompt:"测试",schedule:{type:"once",at:1}};
  assert.throws(() => service.create(input), /已经过去/);
  assert.throws(() => service.update("task", input), /已经过去/);
  assert.deepEqual(events, []);
});
