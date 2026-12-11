// 给 ArdelvaCore 每个方法准备的调用：尽量用和 Swift 共用的对照用例（test/fixtures）里的输入，
// 这样「打包后的文件在 JavaScriptCore 里」和「源码在 Node 里」对同一批输入必须给出同样的结果。
import { readFileSync } from "node:fs";
import type { Call } from "./jsc";
import { parseTasks, parseRecurrence } from "../../src/notes/todo";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8"));

export function todoCalls(): Call[] {
  const fx = fixture("note-todo");
  const today: string = fx.today;
  const calls: Call[] = [];
  for (const c of fx.parse) { calls.push(["todo.parseLine", [c.line]], ["todo.parseLine", [c.line, 7]]); }
  for (const c of fx.toggle) {
    calls.push(["todo.parse", [c.md]], ["todo.toggle", [c.md, c.line, today]]);
    for (const t of parseTasks(c.md)) {
      calls.push(["todo.nextOccurrence", [t, today]], ["todo.setDateInNote", [c.md, t.line, "due", "2026-12-31"]], ["todo.setDateInNote", [c.md, t.line, "scheduled", null]]);
    }
    calls.push(["todo.setDateInNote", [c.md, 999, "due", today]], ["todo.toggle", [c.md, 999, today]]);
  }
  for (const c of fx.recurrence) calls.push(["todo.parseRecurrence", [c.text]]);
  for (const c of fx.next) calls.push(["todo.nextDate", [parseRecurrence(c.rule), c.from]]);
  for (const c of fx.setDate) calls.push(["todo.setDate", [c.raw, c.field, c.value]]);
  for (const c of fx.setPriority) calls.push(["todo.setPriority", [c.raw, c.priority]]);
  const all = parseTasks(fx.query.md).map((t) => ({ ...t, path: fx.query.path as string }));
  for (const c of fx.query.cases) calls.push(["todo.runQuery", [all, c.query, today]]);
  calls.push(["todo.runQuery", [all, "", today]], ["todo.runQuery", [[], "not done", today]]);
  for (const c of [...fx.dateWords, ...fx.dateWordsEn]) calls.push(["todo.dateFromWord", [c.word, today]]);
  for (const c of fx.suggest) calls.push(["todo.suggestions", [c.query, today]], ["todo.suggestions", [c.query, today, "zh"]]);
  for (const c of fx.suggestEn) calls.push(["todo.suggestions", [c.query, today, "en"]]);
  for (const text of ["下午 3 点开会", "15:30 评审", "3pm call", "十点半出发", "交报价单 @周五", "最晚后天给客户发邮件", "周五前交报价", "12月20号体检", "next friday demo", "月底前交", "两周内完成", "随便写点什么", ""]) {
    calls.push(["todo.hasClockTime", [text]], ["todo.looksTimed", [text]], ["todo.dueInText", [text, today]]);
  }
  return calls;
}

export const allCalls = (): Call[] => [...todoCalls()];
