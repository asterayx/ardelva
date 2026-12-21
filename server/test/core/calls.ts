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
  calls.push(["todo.mailTarget", ["邮件/邮件待办.md", "回复 [[邮件/询价|详情]]"]],
    ["todo.finishMailTasks", ["邮件/邮件待办.md", "- [ ] 回复 [[邮件/询价|详情]]", "邮件/询价.md", today]]);
  calls.push(["todo.listed", ["- [ ] 买菜 📅 2026-12-20\n- [ ]\n- [ ]   \n* [x] \n- [ ] 📅 2026-12-20\n  - [ ] 子项"]], ["todo.listed", [""]]);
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
  for (const t of [...defaultTemplates("zh"), ...defaultTemplates("en")]) calls.push(["template.render", [t.content, t.name, fx.date,"12223333-8888-4000-8000-000000000001"]], ["template.stripTypeKeys", [t.content]]);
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

/// 识别纠错替换：中文原样、英文整词、长的先换、换上去的不再被换
export function speechCalls(): Call[] {
  const fixes = [{ wrong: "华南医疗", right: "华澜医疗" }, { wrong: "阿德尔瓦", right: "Ardelva" }, { wrong: "AI", right: "A.I." }, { wrong: "华澜", right: "不该再换" }];
  return ["和华南医疗开会", "阿德尔瓦的MAIL里说 AI 很好", "", "没有要换的"].map((t): Call => ["speech.applyFixes", [t, fixes]])
    .concat([["speech.applyFixes", ["华南医疗", []]]]);
}

/// 本机的 /api/notes/…（core/local.ts）：对着假的笔记库（test/core/jsc.ts 的 HOST_JS）依次请求，后面的请求看得到前面的修改
export function localCalls(): Call[] {
  const fx = fixture("local-vault");
  const req = (method: string, path: string, body?: unknown): Call =>
    ["local.request", [{ method, path, body: body === undefined ? null : JSON.stringify(body), now: fx.now, settings: fx.settings }]];
  const daily = "日记/2026-12-09.md", project = "项目/官网改版.md";
  return [
    req("GET", "/notes?since=0"),
    req("GET", "/notes/tasks?all=1"),
    req("GET", "/notes/tasks"),
    req("GET", "/notes/pages"),
    req("GET", "/notes/types"),
    req("POST", "/notes/pages/query", { source: "type: 项目", path: daily }),
    req("GET", `/notes/file?id=${encodeURIComponent(project)}`),
    req("GET", "/notes/file?id=" + encodeURIComponent("附件/图.png")),
    req("GET", "/notes/file?id=nope.md"),
    req("POST", "/notes/tasks/toggle", { id: project, line: 10, raw: "- [ ] 定稿首页 📅 2026-12-08 ⏫" }),
    // 行号不对但原文对得上；原文也对不上
    req("POST", "/notes/tasks/toggle", { id: daily, line: 0, raw: "- [ ] 每周例会 🔁 every week 📅 2026-12-11" }),
    req("POST", "/notes/tasks/toggle", { id: daily, line: 5, raw: "- [ ] 已经不是这样了" }),
    req("POST", "/notes/tasks/date", { id: project, line: 11, raw: "- [ ] 没有日期的事", field: "due", value: "2026-12-20" }),
    req("POST", "/notes/tasks/date", { id: project, line: 11, field: "due", value: "明天" }),
    req("POST", "/notes/tasks/add", { text: "给李四回电话 @明天" }),
    req("POST", "/notes/tasks/add", { text: "周五前交方案" }),
    req("POST", "/notes/tasks/add", { text: "没写日期", defaultDue: "2026-12-10" }),
    req("POST", "/notes/tasks/add", { text: "   " }),
    req("POST", "/notes/today"),
    req("POST", "/notes/journal", { text: "随手记一条" }),
    // #174 内置日程与 GTD：纽约每周五 10:00（跨 3 月夏令时），在北京显示；同一 requestId 重试只建一篇
    ...((): Call[] => {
      const start = Date.parse("2027-03-05T10:00:00-05:00"), from = Date.parse("2027-03-01T00:00:00Z"), to = from + 30 * 86400000;
      const event = { title: "周会", reminder: 30, start, end: start + 3600000, tzid: "America/New_York", rrule: "FREQ=WEEKLY;COUNT=3", requestId: "1B2C3D4E-0000-4000-8000-000000000174" };
      const range = `/notes/_events?from=${from}&to=${to}&tz=Asia%2FShanghai`;
      return [
        req("POST", "/notes/_events?tz=Asia%2FShanghai", event),
        req("POST", "/notes/_events?tz=Asia%2FShanghai", event),
        req("GET", range),
        req("GET", `/notes/_plan-alerts?now=${from}&tz=Asia%2FShanghai`),
        req("GET", "/notes/_events?from=1&to=0"),
        req("POST", "/notes/_events?tz=Asia%2FShanghai", { ...event, requestId: "1B2C3D4E-0000-4000-8000-000000000175", rrule: "", start: Date.parse("2027-03-14T01:30:00-05:00"), end: Date.parse("2027-03-14T03:30:00-04:00") }),
        req("POST", "/notes/tasks/organize", { block: "jsc1", text: "周五前交报价" }),
        req("POST", "/notes/tasks/organize", { block: "jsc1", text: "周五前交报价" }),
        req("POST", "/notes/tasks/organize", { block: "bad id!", text: "x" }),
      ];
    })(),
    req("PUT", "/notes/file", { path: "新建/一篇.md", baseRev: 0, content: "# 一篇\n\n- [ ] 新待办\n" }),
    req("PUT", "/notes/file", { path: "../x.md", content: "" }),
    req("GET", "/notes?since=7"),
    req("GET", "/notes/tasks?all=1"),
    req("GET", "/nope"),
    ["local.request", [{ method: "POST", path: "/notes/today", now: fx.now, settings: { language: "en" } }]],
  ];
}

/// 合并和同步（core/sync.ts）。同步的各种情况在 test/note-sync.test.ts 里对着服务器测，这里只走几步，看两个引擎一致
export function syncCalls(): Call[] {
  const base = "# 稿\n\n开头\n\n中间\n\n结尾\n";
  const meta = (id: string, path: string, kind: string) =>
    ({ id, path, kind, rev: 1, seq: 1, hash: "x", size: 0, mtime: 0, deleted: false, title: "", tags: [] });
  return [
    ["merge.merge3", [base, base.replace("开头", "开头（甲）"), base.replace("结尾", "结尾（乙）")]],
    ["merge.merge3", [base, base.replace("中间", "甲"), base.replace("中间", "乙")]],
    ["merge.merge3", [base, base, base + "多一行\n"]],
    ["merge.diff", [base.split("\n"), base.replace("中间", "改了").split("\n")]],
    ["merge.diff", [[], ["a"]]],
    ["merge.absorbCopies", ["# 稿\n\n第一句\n", [{ path: "稿（冲突副本 手机 12-10 0930）.md", content: "# 稿\n\n第一句，写完了\n\n多的一句\n" }]]],
    ["merge.absorbCopies", ["一样\n", [{ path: "a.md", content: "一样\n" }]]],
    // 服务器报错：带着状态码结束
    ["sync.start", [{ state: { seq: 0, entries: {} } }]],
    ["sync.resume", [{ status: 401, body: JSON.stringify({ error: "登录已过期" }) }]],
    // 拉到一个文件夹和一篇笔记，下载那一篇时取消：已经做了的留在状态里
    ["sync.start", [{ state: { seq: 0, entries: {} }, allowMassDelete: true }]],
    ["sync.resume", [{ status: 200, body: JSON.stringify({ seq: 2, changes: [meta("D1", "新文件夹", "dir"), meta("N1", "新文件夹/一篇.md", "md")] }) }]],
    ["sync.resume", [{ cancelled: true }]],
    ["sync.forgetMissing", [{ seq: 9, entries: { A: { id: "A", path: "人/张三.md", kind: "md", rev: 1, hash: "h" }, B: { id: "B", path: "不在了.md", kind: "md", rev: 1, hash: "h" } } }]],
  ];
}

export function brandCalls(): Call[] {
  const company = {id:"o-"+"a".repeat(20),publication:{rev:1,allowPersonal:true,required:false,brand:{enabled:true,company:"Team"}}};
  const candidates = [company];
  const calls:Call[] = [];
  for (const settings of [{}, {defaultBrand:"none"}, {defaultBrand:"personal",brand:{enabled:false,company:"Personal"}}, {defaultBrand:company.id}, {brand:{enabled:true,company:"Personal"}}]) {
    calls.push(["brand.lookup",[settings]], ["brand.selectPersonal",[settings,candidates]], ["brand.selectPersonal",[settings,[]]]);
  }
  calls.push(["brand.selectPersonal",[{},[company,{...company,id:"o-"+"b".repeat(20)}]]]);
  return calls;
}

export const allCalls = (): Call[] => [
  ...brandCalls(), ...todoCalls(), ...structureCalls(), ...propertiesCalls(), ...calqueryCalls(), ...templateCalls(), ...journalCalls(), ...memoryCalls(), ...speechCalls(), ...localCalls(), ...syncCalls(),
];
