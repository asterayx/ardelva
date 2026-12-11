// 页面查询块 ```pages 和页面类型：解析条件、筛选排序、this 引用、模板定义类型
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { excerptOf, pageResultText, parentTarget, parsePageQuery, runPageQuery, withParent, type PageEntry } from "../src/notes/pages";
import { pageTypes, stripTypeKeys, typeOf } from "../src/notes/pagetypes";
import { CHAT_HEADING, appendJot, jotSection, withChatSection } from "../src/notes/journal";

const page = (path: string, o: Partial<PageEntry> = {}): PageEntry => ({
  id: path, path, title: path.replace(/\.md$/, "").split("/").pop()!, type: "", props: {}, tags: [], links: [],
  date: "2026-12-01", mtime: 0, created: 0, excerpt: "", ...o,
});

test("parsePageQuery：中英文键、列表、条件、排序、显示", () => {
  const q = parsePageQuery("类型: 会议, 邮件\nfolder: /客户/\ntag: #重要\nlinks: [[甲公司]]\nwhere: 状态 = 草稿\n条件: 来源 包含 书\nsort: title asc\n数量: 5\n显示: 时间线\n列: 状态, 来源\n乱写一行");
  assert.deepEqual(q.types, ["会议", "邮件"]);
  assert.deepEqual(q.folders, ["客户"]);
  assert.deepEqual(q.tags, ["重要"]);
  assert.deepEqual(q.links, ["甲公司"]);
  assert.deepEqual(q.where, [{ key: "状态", op: "=", value: "草稿" }, { key: "来源", op: "包含", value: "书" }]);
  assert.deepEqual(q.sort, { key: "title", desc: false });
  assert.equal(q.limit, 5);
  assert.equal(q.view, "timeline");
  assert.deepEqual(q.fields, ["状态", "来源"]);
  assert.deepEqual(q.errors, ["乱写一行"]);
});

test("runPageQuery：类型、链接到 this、日期范围、排除模板和自己", () => {
  const pages = [
    page("会议/周会.md", { type: "会议", links: ["甲公司"], date: "2026-12-03" }),
    page("会议/旧会.md", { type: "会议", links: ["甲公司"], date: "2026-10-01" }),
    page("邮件/报价.md", { type: "邮件", links: ["甲公司"], date: "2026-12-04" }),
    page("日记/2026-12-02.md", { type: "手帐", links: ["乙公司"], date: "2026-12-02" }),
    page("模板/会议记录.md", { type: "会议", links: ["甲公司"] }),
    page("组织/甲公司.md", { type: "组织", props: { 从: "2026-11-01" }, links: ["甲公司"] }),
  ];
  const self = { path: "组织/甲公司.md", props: { 从: "2026-11-01" } };
  const r = runPageQuery(pages, parsePageQuery("links: this\nfrom: this.从"), { self, today: "2026-12-05", exclude: ["模板"] });
  assert.deepEqual(r.pages.map((p) => p.path), ["邮件/报价.md", "会议/周会.md"]);
  const r2 = runPageQuery(pages, parsePageQuery("type: 会议\ndays: 7"), { today: "2026-12-05", exclude: ["模板"] });
  assert.deepEqual(r2.pages.map((p) => p.path), ["会议/周会.md"]);
  assert.match(pageResultText(r2), /2026-12-03 \[\[会议\/周会\]\]（会议）/);
  assert.equal(pageResultText(runPageQuery(pages, parsePageQuery("type: 不存在"), { today: "2026-12-05" })), "（没有符合条件的页面）");
});

test("runPageQuery：属性条件、列表属性包含、按属性排序、数量", () => {
  const pages = [
    page("a.md", { type: "人", props: { 组织: ["甲公司"], 级别: 3 } }),
    page("b.md", { type: "人", props: { 组织: ["乙公司", "甲公司"], 级别: 5 } }),
    page("c.md", { type: "人", props: { 组织: ["乙公司"], 级别: 1 } }),
  ];
  const r = runPageQuery(pages, parsePageQuery("where: 组织 包含 甲公司\nsort: 级别 desc"), { today: "2026-12-05" });
  assert.deepEqual(r.pages.map((p) => p.path), ["b.md", "a.md"]);
  const r2 = runPageQuery(pages, parsePageQuery("where: 级别 >= 3\nsort: 级别 asc\nlimit: 1"), { today: "2026-12-05" });
  assert.deepEqual(r2.pages.map((p) => p.path), ["a.md"]);
  assert.equal(r2.total, 2);
});

test("excerptOf 去掉属性、标题、代码块和标记", () => {
  assert.equal(excerptOf("---\ntype: 文章\n---\n# 标题\n\n```pages\ntype: 会议\n```\n**重点**是 [[甲公司|甲]] 的 [报价](http://x)。"), "重点是 甲 的 报价。");
});

test("模板定义类型：覆盖内置、自定义类型、去掉定义用的属性", () => {
  const types = pageTypes([
    { path: "模板/客户拜访.md", content: "---\ntype: 拜访\n大类: 记录\n助理: 按拜访记录整理\n快捷指令:\n  - 整理要点\n  - 写跟进\n输出: 回答\ndate: {{date}}\n---\n" },
    { path: "模板/项目.md", content: "---\ntype: 项目\n快捷指令: [看进展]\n---\n" },
  ]);
  const visit = types.find((t) => t.type === "拜访")!;
  assert.equal(visit.category, "记录");
  assert.deepEqual(visit.actions, ["整理要点", "写跟进"]);
  assert.equal(visit.output, "answer");
  const proj = types.find((t) => t.type === "项目")!;
  assert.deepEqual(proj.actions, ["看进展"]);
  assert.equal(proj.category, "实体");
  assert.equal(proj.template, "模板/项目.md");
  assert.equal(typeOf("---\ntype: 拜访\n---\n", types).instructions, "按拜访记录整理");
  assert.equal(typeOf("没有属性", types).type, "");
  assert.equal(stripTypeKeys("---\ntype: 拜访\n大类: 记录\n快捷指令:\n  - a\n标签: x\n---\n正文"), "---\ntype: 拜访\n标签: x\n---\n正文");
});

test("随手记：加在「随手记」一节末尾；没有这一节就在「明天」前面新建；代码块里的 # 不算标题", () => {
  assert.equal(appendJot("# 今天\n\n## 随手记\n\n## 明天\n", "想法", "09:10"), "# 今天\n\n## 随手记\n\n- 09:10 想法\n\n## 明天\n");
  assert.equal(appendJot("## 随手记\n- 08:00 旧\n\n## 明天\n", "a\nb", "10:00"), "## 随手记\n- 08:00 旧\n- 10:00 a\n  b\n\n## 明天\n");
  assert.equal(appendJot("## 随手记\n说明文字\n", "a", "1"), "## 随手记\n说明文字\n\n- 1 a\n");
  assert.equal(appendJot("# x\n\n## 明天\n", "a", "1"), "# x\n\n## 随手记\n\n- 1 a\n\n## 明天\n");
  assert.equal(appendJot("# x", "a", "1"), "# x\n\n## 随手记\n\n- 1 a\n");
  assert.equal(appendJot("## 随手记\n```\n# 不是标题\n```\n\n### 小节\n- 1 x\n", "a", "2"), "## 随手记\n```\n# 不是标题\n```\n\n### 小节\n- 1 x\n- 2 a\n");
  assert.deepEqual(jotSection("没有"), null);
});

test("随心聊：首页的随心聊在「随心聊」，不动「随手记」；没有这一节就放在随手记后面", () => {
  const day = "# 今天\n\n## 随手记\n\n自己写的\n\n## 随心聊\n\n## 明天\n";
  assert.equal(appendJot(day, "问天气", "09:10", CHAT_HEADING), "# 今天\n\n## 随手记\n\n自己写的\n\n## 随心聊\n\n- 09:10 问天气\n\n## 明天\n");
  assert.equal(appendJot("# 今天\n\n## 随手记\n\n- 08:00 旧\n\n## 明天\n", "问", "1", CHAT_HEADING), "# 今天\n\n## 随手记\n\n- 08:00 旧\n\n## 随心聊\n\n- 1 问\n\n## 明天\n");
  assert.equal(appendJot("# 今天\n\n## 随手记\n", "问", "1", CHAT_HEADING), "# 今天\n\n## 随手记\n\n## 随心聊\n\n- 1 问\n");
  assert.equal(appendJot("# x\n\n## 明天\n", "问", "1", CHAT_HEADING), "# x\n\n## 随心聊\n\n- 1 问\n\n## 明天\n");
  // 以前叫「对话记」：接着往里记，不再新建一节
  assert.equal(appendJot("## 随手记\n\n## 对话记\n\n- 1 旧\n", "新", "2", CHAT_HEADING), "## 随手记\n\n## 对话记\n\n- 1 旧\n- 2 新\n");
});

test("子页面：属性「上级」指向这篇（children: this），写上级、读上级；类型的默认文件夹", () => {
  const pages = [
    page("项目/华东机械改造.md", { type: "项目" }),
    page("文档/方案 v1.md", { type: "文档", props: { 上级: "[[华东机械改造]]" } }),
    page("会议/启动会.md", { type: "会议", props: { 上级: ["[[项目/华东机械改造|改造]]"] }, links: ["华东机械改造"] }),
    page("会议/别的.md", { type: "会议", links: ["华东机械改造"] }),
  ];
  const self = { path: "项目/华东机械改造.md", props: {} };
  const r = runPageQuery(pages, parsePageQuery("子页面: this\nsort: title asc"), { self, today: "2026-12-05" });
  assert.deepEqual(r.pages.map((p) => p.path), ["文档/方案 v1.md", "会议/启动会.md"]); // 按拼音：方 < 启
  assert.equal(runPageQuery(pages, parsePageQuery("children: [[华东机械改造]]\ntype: 文档"), { today: "2026-12-05" }).pages.length, 1);
  assert.equal(parentTarget({ 上级: "[[a/b#x|y]]" }), "a/b");
  assert.equal(parentTarget({}), null);
  assert.equal(withParent("# x\n", "甲"), '---\n上级: "[[甲]]"\n---\n# x\n');
  assert.equal(withParent("---\ntype: 人\n上级: 乙\n---\n正文", "甲"), '---\ntype: 人\n上级: "[[甲]]"\n---\n正文');
  const types = pageTypes([{ path: "模板/客户.md", content: "---\ntype: 客户\n文件夹: /客户/\n---\n" }]);
  assert.equal(types.find((t) => t.type === "客户")!.folder, "客户");
  assert.equal(types.find((t) => t.type === "人")!.folder, "人");
  assert.equal(types.find((t) => t.type === "手帐")!.folder, null);
  assert.equal(stripTypeKeys("---\ntype: 客户\n文件夹: 客户\n---\n"), "---\ntype: 客户\n---\n");
});

test("旧的日记模板补上「随心聊」：放在随手记后面；已经有了（或旧名对话记）、没有随手记都不动", () => {
  assert.equal(withChatSection("# {{date}}\n\n## 随手记\n\n## 明天\n"), "# {{date}}\n\n## 随手记\n\n## 随心聊\n\n## 明天\n");
  assert.equal(withChatSection("# x\n\n## 随手记\n"), "# x\n\n## 随手记\n\n## 随心聊\n");
  for (const md of ["# x\n\n## 随手记\n\n## 随心聊\n", "# x\n\n## 随手记\n\n## 对话记\n", "# x\n\n## 明天\n"]) assert.equal(withChatSection(md), md);
});

test("where: 组织 包含 this：文字、[[链接]]、别名、多个组织都认", () => {
  const pages = [
    page("人/张三.md", { type: "人", props: { 组织: "[[华东机械]]" } }),
    page("人/李四.md", { type: "人", props: { 组织: "华东, 云帆" } }),
    page("人/王五.md", { type: "人", props: { 组织: ["[[组织/华东机械|华东]]"] } }),
    page("人/赵六.md", { type: "人", props: { 组织: "华东机械厂" } }),
  ];
  const self = { path: "组织/华东机械.md", props: { aliases: ["华东"] } };
  const run = (src: string) => runPageQuery(pages, parsePageQuery(src), { self, today: "2026-12-05" }).pages.map((p) => p.path);
  assert.deepEqual(run("type: 人\nwhere: 组织 包含 this").sort(), ["人/张三.md", "人/李四.md", "人/王五.md"].sort());
  assert.deepEqual(run("type: 人\nwhere: 组织 != this"), ["人/赵六.md"]);
});

// 和 iOS 共用的用例（fixtures/note-pages.json）
const FX = JSON.parse(readFileSync(new URL("./fixtures/note-pages.json", import.meta.url), "utf8"));

test("共用用例：解析、筛选排序、上级、摘要", () => {
  for (const c of FX.parse) {
    const q = parsePageQuery(c.src) as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(c.expected)) assert.deepEqual(q[k], v, `${c.src} · ${k}`);
  }
  for (const g of FX.run) {
    const pages = g.pages.map((p: Partial<PageEntry> & { path: string }) => page(p.path, p));
    for (const c of g.queries) {
      const r = runPageQuery(pages, parsePageQuery(c.src), { self: c.self, today: FX.today, exclude: c.exclude });
      assert.deepEqual(r.pages.map((p) => p.path), c.expected, `${g.name} · ${c.src}`);
      assert.equal(r.total, c.total, `${g.name} · ${c.src}`);
    }
  }
  for (const c of FX.parentTarget) assert.equal(parentTarget(c.props), c.expected);
  for (const c of FX.withParent) assert.equal(withParent(c.md, c.name), c.expected);
  for (const c of FX.excerpt) assert.equal(excerptOf(c.md), c.expected);
});
