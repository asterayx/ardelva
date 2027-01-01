// 批量 issue 修复的纯函数回归测试（#189 #254 #257 #264 #415）
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProperties, splitFrontmatterBlock } from "../src/notes/properties";
import { plainMarkdownTitle } from "../src/notes/paths";
import { inboxDir, isInboxDir } from "../src/notes/documentBrief";
import { people } from "../src/calendar/planning";
import type { PageEntry } from "../src/notes/pages";

test("parseProperties：支持模板占位符 {{date}} 等且不破坏属性面板 (#415)", () => {
  const md = "---\ntype: 日记\ndate: {{date}}\ntags: []\n---\n\n正文";
  const block = splitFrontmatterBlock(md);
  assert.ok(block);
  const props = parseProperties(block.fm);
  assert.ok(props);
  assert.equal(props.find((p) => p.key === "date")?.value, "{{date}}");
  assert.equal(props.find((p) => p.key === "type")?.value, "日记");
});

test("plainMarkdownTitle：去除 Markdown 语法并按码点截断 (#254)", () => {
  assert.equal(plainMarkdownTitle("## **季度复盘** 与 [计划](https://example.com)"), "季度复盘 与 计划");
  assert.equal(plainMarkdownTitle("🎉".repeat(45), 40), "🎉".repeat(40));
  assert.equal(plainMarkdownTitle("> - `代码` [[目标页|别名]]"), "代码 别名");
});

test("inboxDir 与 isInboxDir：按语言返回本地化默认整理目录 (#257)", () => {
  assert.equal(inboxDir("zh"), "待整理");
  assert.equal(inboxDir("en"), "Unsorted");
  assert.equal(isInboxDir("待整理"), true);
  assert.equal(isInboxDir("Unsorted"), true);
  assert.equal(isInboxDir("工作"), false);
});

test("people：过滤模板占位符与排除目录，支持 MO..SU 与中文星期 (#189 #264)", () => {
  const pages: PageEntry[] = [
    {
      id: "tpl", path: "模板/人.md", title: "人", type: "人",
      props: { name: "{{title}}", timezone: "Asia/Shanghai", working_days: ["MO", "TU"] },
      tags: [], excerpt: "", updatedAt: 0,
    },
    {
      id: "p1", path: "人/Alice.md", title: "Alice", type: "Person",
      props: { name: "Alice", timezone: "America/New_York", working_hours: "09:00-18:00", working_days: ["MO", "TU", "Wed", "周四", 5] },
      tags: [], excerpt: "", updatedAt: 0,
    },
  ];
  const res = people(pages, ["模板"]);
  assert.equal(res.length, 1);
  assert.equal(res[0].name, "Alice");
  assert.deepEqual(res[0].week, [1, 2, 3, 4, 5]);
});
