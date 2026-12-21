// 中文里的加粗：**「…」**、**"…"** 紧挨着汉字时，CommonMark 原规则不认，星号会原样显示
// （助理回答「发票抬头为**"青岚科技有限公司"**，」就是这样）。用 remark-cjk-friendly 修正。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";

const html = (md: string) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkCjkFriendly] }, md));

test("加粗紧挨中文标点时也能识别", () => {
  for (const md of ['发票抬头为**"青岚科技有限公司"**，税号填写完整。', "请看**「出差标准」**一节", "金额**（含税）**为准", "**注意：**先审批"]) {
    const out = html(md);
    assert.match(out, /<strong>/, md);
    assert.doesNotMatch(out, /\*\*/, md);
  }
});

test("英文和普通写法不受影响", () => {
  assert.equal(html("a **b** c"), "<p>a <strong>b</strong> c</p>");
  assert.equal(html("2**3"), "<p>2**3</p>");
});

test("网页里每处 Markdown 渲染都带上这个插件", () => {
  const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : []; });
  const bad = files(join(import.meta.dirname, "../web")).filter((f) => {
    const s = readFileSync(f, "utf8");
    return /remarkPlugins|const REMARK =/.test(s) && !s.includes("remarkCjkFriendly");
  });
  assert.deepEqual(bad, []);
});
