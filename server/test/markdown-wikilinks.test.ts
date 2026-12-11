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
