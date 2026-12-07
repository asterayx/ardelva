// 笔记里的 <span style>：只放行安全的样式（web/lib/inlineStyle.ts），导出 PDF 时渲染（web/markdown/styledSpans.ts）
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { safeStyle, SPAN_RE } from "../web/lib/inlineStyle";
import { remarkStyledSpans } from "../web/markdown/styledSpans";

const html = (md: string) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkStyledSpans] }, md));

test("safeStyle keeps layout and color, drops resources and positioning", () => {
  assert.equal(safeStyle("display:inline-block;width:12px;background:#D4E2F4;vertical-align:-1px"), "display:inline-block;width:12px;background:#D4E2F4;vertical-align:-1px");
  assert.equal(safeStyle("color:red;background:url(https://x/y.png)"), "color:red");
  assert.equal(safeStyle("position:fixed;top:0"), null);
  assert.equal(safeStyle("display:block"), null);
  assert.equal(safeStyle("color:expression(alert(1))"), null);
});

test("color swatch and styled text render; other HTML stays text", () => {
  const out = html(`冰蓝 <span style="display:inline-block;width:12px;height:12px;background:#D4E2F4"></span> #D4E2F4，<span style="color:red">红 **粗**</span> <b>x</b>`);
  assert.match(out, /<span style="display:inline-block;width:12px;height:12px;background:#D4E2F4"><\/span>/);
  assert.match(out, /<span style="color:red">红 <strong>粗<\/strong><\/span>/);
  assert.doesNotMatch(out, /<b>/);
});

test("editor regex finds one-line spans", () => {
  const m = [...`a <span style="color:red">x</span> b <span style='width:1px'></span>`.matchAll(SPAN_RE)];
  assert.deepEqual(m.map((x) => [x[2], x[3]]), [["color:red", "x"], ["width:1px", ""]]);
});
