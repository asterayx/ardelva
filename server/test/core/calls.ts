// 给 ArdelvaCore 每个方法准备的调用：尽量用和 Swift 共用的对照用例（test/fixtures）里的输入，
// 这样「打包后的文件在 JavaScriptCore 里」和「源码在 Node 里」对同一批输入必须给出同样的结果。
import { readFileSync } from "node:fs";
import type { Call } from "./jsc";
import { parseTasks, parseRecurrence } from "../../src/notes/todo";
import { parseCalQuery } from "../../src/notes/calquery";
import { defaultTemplates, renderTemplate } from "../../src/notes/template";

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

export function structureCalls(): Call[] {
  const fx = fixture("note-structure");
  const calls: Call[] = [];
  for (const c of fx.structure) calls.push(["structure.parse", [c.md]]);
  for (const [a] of fx.headingKey) calls.push(["structure.headingKey", [a]], ["structure.headingLinkText", [a]]);
  for (const c of fx.section) calls.push(["structure.findSection", [c.md, c.heading]], ["structure.findHeading", [c.md, c.heading]]);
  for (const c of fx.subpath) calls.push(["structure.extract", [c.md, c.sub ?? null]], ["structure.parseSubpath", [c.sub ?? null]]);
  for (const c of fx.ensureBlockId) calls.push(["structure.ensureBlockId", [c.md, c.line, c.id]], ["structure.findBlock", [c.text ?? c.md, c.result ?? "x"]]);
  // 位置按 UTF-16 算：表情、合字、中文混在一起
  const odd = "---\na: 1\n---\n# 标题 👨‍👩‍👧 one\n\n段落 😀 ^b1\n\n## 第二节\n- 列表 ^b2\n";
  calls.push(["structure.parse", [odd]], ["structure.findSection", [odd, "第二节"]], ["structure.findBlock", [odd, "b1"]], ["structure.extract", [odd, null]], ["structure.extract", [odd, "^b2"]]);
  return calls;
}

export function propertiesCalls(): Call[] {
  const fx = fixture("note-properties");
  const calls: Call[] = [];
  for (const c of fx.parse) calls.push(["properties.parse", [c.fm]], ["properties.split", [`---\n${c.fm}\n---\n正文`]]);
  for (const c of fx.serialize) {
    calls.push(["properties.serialize", [c.prop]]);
    for (const to of ["text", "list", "number", "checkbox", "date", "datetime"]) calls.push(["properties.convert", [c.prop.value, to]]);
  }
  for (const c of fx.setFrontmatter) calls.push(["properties.setFrontmatter", [c.md, c.props]], ["properties.split", [c.md]]);
  calls.push(["properties.split", ["没有属性"]], ["properties.split", ["---\n---\n"]], ["properties.convert", [null, "list"]], ["properties.convert", ["2026-01-02 03:04", "datetime"]]);
  return calls;
}

export function calqueryCalls(): Call[] {
  const fx = fixture("note-calquery");
  const calls: Call[] = [];
  for (const c of fx.parse) calls.push(["calquery.parse", [c.src, fx.today]]);
  for (const c of fx.filter.cases) calls.push(["calquery.filter", [fx.filter.events, parseCalQuery(c.src, fx.today)]]);
  return calls;
}

export function templateCalls(): Call[] {
  const fx = fixture("note-template");
  const calls: Call[] = [["template.defaults", ["zh"]], ["template.defaults", ["en"]]];
  for (const [fmt] of fx.format) calls.push(["template.format", [fmt, fx.date]]);
  for (const c of fx.render) calls.push(["template.render", [c.tpl, c.title, fx.date]], ["template.stripTypeKeys", [c.tpl]]);
  for (const c of fx.insert) {
    const rendered = renderTemplate(c.rendered, { title: "", date: fx.date });
    // App 那边没有光标时不带 cursor 这个键
    calls.push(["template.insert", [c.current, c.at, rendered]], ["template.insert", [c.current, c.at, { text: rendered.text }]]);
  }
  for (const t of [...defaultTemplates("zh"), ...defaultTemplates("en")]) calls.push(["template.render", [t.content, t.name, fx.date]], ["template.stripTypeKeys", [t.content]]);
  return calls;
}

export function journalCalls(): Call[] {
  const calls: Call[] = [];
  const daily = defaultTemplates("zh")[0].content, dailyEn = defaultTemplates("en")[0].content;
  const pages = [
    "", "# 今天\n", daily, dailyEn,
    "## 随手记\n\n- 09:00 第一条\n  接着写\n- [ ] 待办不算\n\n## 明天\n- 事\n",
    "## Jottings\n\n- 10:00 hi → [[Page]]\n\n## Quick chat\n\n- 10:05 hello\n",
    "## 对话记\n- 08:00 旧名字的小节\n```\n## 随手记\n- 代码块里的不算\n```\n",
  ];
  for (const md of pages) {
    calls.push(["journal.items", [md]], ["journal.withChatSection", [md]]);
    for (const lang of ["zh", "en"]) {
      for (const heading of ["随手记", "随心聊", "Jottings", "Quick chat"]) {
        calls.push(["journal.append", [md, "新的一条\r\n第二行", "12:34", heading, lang]], ["journal.appendItem", [md, "- [ ] 事项 📅 2026-12-10", heading, lang]]);
      }
    }
  }
  for (const t of ["好的", "OK!", "谢谢你", "帮我订明天的机票", "", "  ", "09:15 说过的话 → [[页面]]", "多  个\n空白"]) calls.push(["journal.worthJotting", [t]], ["journal.jotKey", [t]]);
  return calls;
}

export function memoryCalls(): Call[] {
  const fx = fixture("memory-section-hash");
  const calls: Call[] = [];
  for (const c of fx.cases) calls.push(["memory.sectionText", [c.md, c.anchor]], ["memory.sectionHash", [c.md, c.anchor]]);
  return calls;
}

export const allCalls = (): Call[] => [
  ...todoCalls(), ...structureCalls(), ...propertiesCalls(), ...calqueryCalls(), ...templateCalls(), ...journalCalls(), ...memoryCalls(),
];
