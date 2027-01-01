// 回复里的 [[笔记]] 渲染成能点的链接（web/markdown/wikilinks.ts）
// 运行：npx tsx --test test/markdown-wikilinks.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkWikiLinks, wikiLabel, wikiTarget } from "../web/markdown/wikilinks";

const html = (md: string) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkWikiLinks] }, md));

test("显示的字和目标", () => {
  assert.equal(wikiLabel("AI Gateway 要不要做语义分析"), "AI Gateway 要不要做语义分析");
  assert.equal(wikiLabel("博客/文章.md"), "文章");
  assert.equal(wikiLabel("文章|看这篇"), "看这篇");
  assert.equal(wikiLabel("文章#第二节"), "文章 › 第二节");
  assert.equal(wikiLabel("文章#^abc123"), "文章 › abc123");
  assert.equal(wikiTarget("博客/文章|看这篇"), "博客/文章");
});

test("列表里的 [[笔记]] 变成链接（截图里的情况）", () => {
  const out = html("- 13:00 你认为 AI Gateway 做语义分析，有价值吗？ → [[AI Gateway 要不要做语义分析]]");
  assert.match(out, /<a href="#note=AI%20Gateway%20%E8%A6%81[^"]*">AI Gateway 要不要做语义分析<\/a>/);
  assert.doesNotMatch(out, /\[\[/);
});

test("一段里多个、带别名、嵌入的附件", () => {
  const out = html("见 [[甲]] 和 [[乙|第二篇]]，图：![[图.png]]");
  assert.match(out, /<a href="#note=%E7%94%B2">甲<\/a>/);
  assert.match(out, /<a href="#note=%E4%B9%99">第二篇<\/a>/);
  assert.match(out, /<a href="#note=%E5%9B%BE.png">图.png<\/a>/);
});

test("代码里的不动", () => {
  const out = html("`[[不是链接]]`\n\n```\n[[也不是]]\n```");
  assert.doesNotMatch(out, /#note=/);
  assert.match(out, /\[\[不是链接\]\]/);
});

test("普通链接、方括号照常", () => {
  const out = html("[普通](https://a.com) 和 [x] 还有 [[]]");
  assert.match(out, /<a href="https:\/\/a.com">普通<\/a>/);
  assert.doesNotMatch(out, /#note=/);
});

test("普通链接的去向：没有地址的不当链接，站内表格在应用里打开（#165）", async () => {
  const { linkKind } = await import("../web/markdown/links");
  const o = "https://app.example.com";
  // 助理把表格名写成了链接，地址是空的、#，或者是渲染时被去掉的自定义协议（react-markdown 把 table:… 变成空）
  for (const href of [undefined, "", " ", "#"]) assert.deepEqual(linkKind(href, o), { kind: "none" });
  assert.match(html("[园区产品清单](table:tb_1)"), /<a href="">/, "自定义协议渲染成空地址");
  for (const href of ["/tables/tb_1", "tables/tb_1", o + "/tables/tb_1"]) assert.deepEqual(linkKind(href, o), { kind: "table", href: "/tables/tb_1" });
  assert.deepEqual(linkKind("/tables/tb_1?view=v2", o), { kind: "table", href: "/tables/tb_1?view=v2" });
  assert.deepEqual(linkKind("/notes/abc", o), { kind: "note", target: "abc" });
  assert.deepEqual(linkKind("研究/复盘.md", o), { kind: "note", target: "研究/复盘" });
  for (const href of ["https://example.com/tables/tb_1", "https://example.com/a", "mailto:a@b.c", "#user-content-fn-1", "/tables/"]) assert.deepEqual(linkKind(href, o), { kind: "external" });
});
