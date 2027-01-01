// 待办的重复规则按界面语言显示（之前把「every week on Friday」原样显示在中文界面里）
import { test } from "node:test";
import assert from "node:assert/strict";
import { recurrenceLabel } from "../web/lib/todo";
import { initI18n, lang } from "../web/lib/i18n";

const cases: [string, string, string][] = [
  ["every week on Friday", "每周五", "Every Friday"],
  ["every 2 weeks on Monday, Friday", "每 2 周的周一、五", "Every 2 weeks on Monday, Friday"],
  ["every weekday", "工作日", "Weekdays"],
  ["every day", "每天", "Every day"],
  ["每月最后一天", "每月最后一天", "Monthly on the last day"],
  ["every month on the 15th", "每月 15 日", "Day 15 of every month"],
  ["every 3 days when done", "每 3 天（从完成日算）", "Every 3 days (counted from completion)"],
  ["每两年", "每 2 年", "Every 2 years"],
  ["乱写的规则", "乱写的规则", "乱写的规则"],
];

test("重复规则按界面语言显示，认不出的原样显示", async () => {
  await initI18n();
  for (const [src, zh, en] of cases) assert.equal(recurrenceLabel(src), lang === "zh" ? zh : en, src);
});
