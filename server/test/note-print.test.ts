// 导出 PDF 的 Markdown 整理（src/notes/print.ts）：待办、列表按编辑器里看到的那样一行一项。
// 用排版页同一套 react-markdown + remark-gfm 渲染成 HTML 检查（web/ui/PrintNote.tsx）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { listLines, printableMarkdown } from "../src/notes/print";

const html = async (md: string) => {
  const out = await printableMarkdown(md, "a.md", { paths: [], read: async () => null, image: async () => null, today: "2026-12-07" });
  return renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, out));
};
const tasks = (h: string) => [...h.matchAll(/<li class="task-list-item"><input type="checkbox" disabled=""( checked="")?\/> ?([^<]*)/g)].map((m) => `${m[1] ? "x" : " "} ${m[2].trim()}`);

test("连着写的待办各占一行、都有复选框", async () => {
  assert.deepEqual(tasks(await html("- [ ] 甲 📅 2026-12-10\n- [x] 乙 ✅ 2026-12-06\n- [ ] 丙")), ["  甲 📅 2026-12-10", "x 乙 ✅ 2026-12-06", "  丙"]);
  assert.deepEqual(tasks(await html("今天要做：\n- [ ] 甲\n- [ ] 乙")), ["  甲", "  乙"]);
});

test("段落后面缩进的待办不再挤进段落", async () => {
  for (const md of ["今天要做：\n\t- [ ] 甲\n\t- [ ] 乙", "今天要做：\n    - [ ] 甲\n    - [ ] 乙"]) {
    const h = await html(md);
    assert.match(h, /<p>今天要做：<\/p>/);
    assert.deepEqual(tasks(h), ["  甲", "  乙"]);
  }
  // 标题后面缩进 4 列：不变成代码块；子待办保留层级
  const h = await html("## 本周\n\t- [ ] 甲\n\t\t- [ ] 甲一\n\t- [ ] 乙");
  assert.ok(!h.includes("<pre>"));
  assert.deepEqual(tasks(h), ["  甲", "  甲一", "  乙"]);
  assert.match(h, /甲\n<ul class="contains-task-list">\n<li class="task-list-item"><input type="checkbox" disabled=""\/> 甲一/);
});

test("段落后面从 2. 开始的有序待办、其他状态、空待办", async () => {
  assert.deepEqual(tasks(await html("接着：\n2. [ ] 甲\n3. [ ] 乙")), ["  甲", "  乙"]);
  assert.deepEqual(tasks(await html("- [/] 进行中\n- [-] 取消\n- [ ]\n- [ ] 不换行空格")), ["  进行中", "x ", "  ", "  不换行空格"]);
  assert.match(await html("- [-] 取消"), /<del>取消<\/del>/);
});

test("listLines 不动代码块、分隔线、列表里的续行", () => {
  for (const md of ["```\n段落\n\t- [ ] 甲\n```", "段落\n---\n- 甲", "- 甲\n\n  续\n\n后", "- 甲\n  ```\n  code\n  ```\n- 乙", "甲\n- - -\n乙", "$$\n- x\n$$"]) {
    assert.equal(listLines(md), md);
  }
});
