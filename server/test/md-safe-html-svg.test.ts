// 安全 HTML 标签与内联 SVG 渲染测试（共享白名单、remarkSafeHtml、编辑器结构块扫描、流式切块、PDF 预处理与 DOCX 导出）
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  extractSvgDimensions,
  normalizeSvgSource,
  parseAlignBlock,
  parseDetailsBlock,
  parseFigureImgBlock,
  parseSafeAnchorOpen,
  parseSafeImgTag,
  parseSvgBlock,
  prepareMermaidPrintSvg,
  safeLinkHref,
  safeMediaHref,
  scanSafeHtmlBlocksInMarkdown,
  svgToDataUrl,
} from "../src/notes/safeHtml";
import { remarkSafeHtml } from "../web/markdown/safeHtml";
import { splitBlocks } from "../web/markdown/split";
import { markdownToDocx } from "../src/notes/export";
import { printableMarkdown } from "../src/notes/print";
import { readZip } from "../src/attach/zip";

const renderMd = (md: string) =>
  renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkSafeHtml] }, md),
  );

test("normalizeSvgSource & parseSvgBlock: handles <figure><svg> and missing xmlns", () => {
  const sample = `<figure>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675" role="img" aria-label="新项目启动数量">
<title>新项目启动数量</title><desc>2019 年 1 月—2026 年 11 月</desc>
<rect width="1200" height="675" fill="#FAF8F2"/>
</svg>
<figcaption>图 1：启动趋势</figcaption>
</figure>`;
  const parsed = parseSvgBlock(sample);
  assert.ok(parsed);
  assert.equal(parsed.title, "新项目启动数量");
  assert.equal(parsed.caption, "图 1：启动趋势");
  assert.match(parsed.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  const noXmlns = normalizeSvgSource(`<svg viewBox="0 0 800 400"><rect width="800" height="400"/></svg>`);
  assert.ok(noXmlns);
  assert.match(noXmlns, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  const fluidDims = extractSvgDimensions(noXmlns);
  assert.equal(fluidDims.fluid, true);
  assert.equal(fluidDims.viewBoxWidth, 800);
  assert.equal(fluidDims.viewBoxHeight, 400);

  const fixedDims = extractSvgDimensions(parsed.svg);
  assert.equal(fixedDims.fluid, false);
  assert.equal(fixedDims.width, 1200);
  assert.equal(fixedDims.height, 675);

  const dataUrl = svgToDataUrl(noXmlns);
  assert.ok(dataUrl.startsWith("data:image/svg+xml;base64,"));
});

test("URL & tag parsers enforce strict security allowlist", () => {
  assert.equal(safeLinkHref("https://example.com/a"), "https://example.com/a");
  assert.equal(safeLinkHref("mailto:hi@example.com"), "mailto:hi@example.com");
  assert.equal(safeLinkHref("javascript:alert(1)"), null);
  assert.equal(safeLinkHref("  java\nscript:alert(1)"), null);
  assert.equal(safeLinkHref("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeLinkHref("//evil.example/x"), null);

  assert.equal(safeMediaHref("https://example.com/a.png"), "https://example.com/a.png");
  assert.equal(safeMediaHref("assets/chart.svg"), "assets/chart.svg");
  assert.equal(safeMediaHref("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(safeMediaHref("data:text/html;base64,PHNjcmlwdD4="), null);
  assert.equal(safeMediaHref("javascript:alert(1)"), null);

  const img = parseSafeImgTag(`<img src="chart.svg" alt="图" width="420" onerror="alert(1)">`);
  assert.deepEqual(img, { src: "chart.svg", alt: "图", width: 420, height: null, align: null });
  assert.equal(parseSafeImgTag(`<img src="javascript:alert(1)">`), null);

  assert.deepEqual(parseSafeAnchorOpen(`<a href="https://example.com" onclick="alert(1)">`), { href: "https://example.com" });
  assert.equal(parseSafeAnchorOpen(`<a href="javascript:alert(1)">`), null);

  const figImg = parseFigureImgBlock(`<figure align="center"><img src="a.png" width="300" alt="示例"><figcaption>说明</figcaption></figure>`);
  assert.ok(figImg);
  assert.equal(figImg.caption, "说明");
  assert.equal(figImg.align, "center");
  assert.equal(figImg.img.width, 300);

  const det = parseDetailsBlock(`<details open><summary>标题</summary>\n正文内容\n</details>`);
  assert.deepEqual(det, { open: true, summary: "标题", body: "正文内容" });

  const aligned = parseAlignBlock(`<div align="center">居中内容</div>`);
  assert.deepEqual(aligned, { tag: "div", align: "center", body: "居中内容" });
  assert.equal(parseAlignBlock(`<div align="justify">不支持</div>`), null);
});

test("remarkSafeHtml renders all allowlisted Tier 1 & Tier 2 tags safely and blocks dangerous HTML", () => {
  const md = [
    `<figure>`,
    `<svg viewBox="0 0 100 50" aria-label="测试图"><rect width="100" height="50"/></svg>`,
    `<figcaption>图表说明</figcaption>`,
    `</figure>`,
    ``,
    `第一行<br>第二行<!-- 隐藏注释 -->`,
    ``,
    `快捷键 <kbd onclick="alert(1)">⌘K</kbd>，H<sub>2</sub>O，x<sup>2</sup>，<u style="position:fixed">下划线</u>，<mark>标记</mark>，<del>删</del>，<ins>增</ins>，<small>小字</small>，<span style="color:red;position:fixed">红字</span>。`,
    ``,
    `链接 <a href="https://example.com" onclick="alert(1)">安全链接</a> 和 <a href="javascript:alert(1)">危险链接</a>。`,
    ``,
    `<details open>`,
    `<summary>展开详情</summary>`,
    ``,
    `- **支持** Markdown 列表`,
    ``,
    `</details>`,
    ``,
    `<div align="center">`,
    ``,
    `居中段落`,
    ``,
    `</div>`,
    ``,
    `<hr/>`,
    ``,
    `<script>alert(1)</script><iframe src="https://evil.com"></iframe><style>body{display:none}</style><form><input/></form>`,
  ].join("\n");

  const out = renderMd(md);
  // SVG 绝不直接落成内联 <svg> DOM，只产出 data-safe-svg 供 <img> 隔离渲染
  assert.match(out, /<figure class="md-svg-figure" data-safe-svg=/);
  assert.match(out, /data-caption="图表说明"/);
  assert.doesNotMatch(out, /<svg\b/);
  // <br> 与注释隐藏
  assert.match(out, /第一行<br\/>\s*第二行/);
  assert.doesNotMatch(out, /隐藏注释/);
  // 纯语义标签保留且剥离属性
  assert.match(out, /<kbd>⌘K<\/kbd>/);
  assert.match(out, /H<sub>2<\/sub>O/);
  assert.match(out, /x<sup>2<\/sup>/);
  assert.match(out, /<u>下划线<\/u>/);
  assert.match(out, /<mark>标记<\/mark>/);
  assert.match(out, /<del>删<\/del>/);
  assert.match(out, /<ins>增<\/ins>/);
  assert.match(out, /<small>小字<\/small>/);
  assert.match(out, /<span style="color:red">红字<\/span>/);
  assert.doesNotMatch(out, /onclick|position:fixed/);
  // 安全链接与危险链接过滤（危险链接必须降级为转义纯文本，绝不生成 <a>）
  assert.match(out, /<a href="https:\/\/example\.com">安全链接<\/a>/);
  assert.doesNotMatch(out, /<a\b[^>]*javascript:/i);
  assert.match(out, /&lt;a href=&quot;javascript:alert\(1\)&quot;&gt;危险链接&lt;\/a&gt;/);
  // <details>、<div align>、<hr>
  assert.match(out, /<details class="md-details" open=""><summary>展开详情<\/summary><ul>\s*<li><strong>支持<\/strong> Markdown 列表<\/li>\s*<\/ul><\/details>/);
  assert.match(out, /<div class="md-align" style="text-align:center"><p>居中段落<\/p><\/div>/);
  assert.match(out, /<hr\/>/);
  // 危险标签严禁渲染
  assert.doesNotMatch(out, /<script|<iframe|<style|<form|<input/);
});

test("scanStructuralBlocks detects safe HTML blocks and ignores HTML inside fenced code blocks", () => {
  const doc = [
    `<figure>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400" viewBox="0 0 800 400">`,
    `<rect width="800" height="400" fill="#fff"/>`,
    `</svg>`,
    `</figure>`,
    ``,
    `<details>`,
    `<summary>折叠表格</summary>`,
    ``,
    `| A | B |`,
    `|---|---|`,
    `| 1 | 2 |`,
    `</details>`,
    ``,
    `<div align="center">`,
    `居中说明`,
    `</div>`,
    ``,
    `<!--`,
    `多行注释`,
    `-->`,
    ``,
    `<hr>`,
    ``,
    "```xml",
    `<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`,
    "```",
  ].join("\n");

  const blocks = scanSafeHtmlBlocksInMarkdown(doc);
  const kinds = blocks.map((b) => b.kind);
  assert.ok(kinds.includes("html-svg"));
  assert.ok(kinds.includes("html-details"));
  assert.ok(kinds.includes("html-align"));
  assert.ok(kinds.includes("html-comment"));
  assert.ok(kinds.includes("html-hr"));
  // 代码围栏里的 <svg> 不应被识别成 html-svg
  assert.equal(blocks.filter((b) => b.kind === "html-svg").length, 1);
});

test("splitBlocks keeps multi-line <figure>, <details> (even with fenced code), and <!-- --> intact", () => {
  const pad = "前置正文用来超过四百字的切块阈值，确保流式切块逻辑真正运行。".repeat(20);
  const doc = [
    pad,
    ``,
    `第二段普通正文。`,
    ``,
    `<details>`,
    `<summary>折叠</summary>`,
    ``,
    "```js",
    `console.log(1);`,
    "```",
    ``,
    `代码块后的说明段落`,
    ``,
    `</details>`,
    ``,
    `<figure>`,
    ``,
    `<svg viewBox="0 0 10 10">`,
    ``,
    `<rect width="10" height="10"/>`,
    `</svg>`,
    ``,
    `</figure>`,
    ``,
    `<!--`,
    `注释第一行`,
    ``,
    `注释第二行`,
    `-->`,
  ].join("\n");
  const parts = splitBlocks(doc);
  assert.ok(parts.length >= 2);
  const detailsPart = parts.find((p) => p.includes("<details>"));
  assert.ok(detailsPart && detailsPart.includes("</details>") && detailsPart.includes("代码块后的说明段落"));
  const figurePart = parts.find((p) => p.includes("<figure>"));
  assert.ok(figurePart && figurePart.includes("</figure>"));
  const commentPart = parts.find((p) => p.includes("<!--"));
  assert.ok(commentPart && commentPart.includes("-->"));
});

test("markdownToDocx handles safe HTML tags & inline SVG cleanly without dumping raw XML", async () => {
  const md = [
    `# 报告`,
    ``,
    `<!-- 不应导出 -->`,
    ``,
    `<figure>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" aria-label="新项目启动数量"><rect width="1200" height="675"/></svg>`,
    `</figure>`,
    ``,
    `<details><summary>数据口径</summary>`,
    `H<sub>2</sub>O 与 x<sup>2</sup>，<u>重点</u>，<mark>高亮</mark>，<kbd>⌘K</kbd>。`,
    `</details>`,
    ``,
    `<div align="center">居中尾注</div>`,
  ].join("\n");

  const zip = markdownToDocx(md, "报告");
  const xml = await readZip(zip).text("word/document.xml");
  assert.ok(xml);
  assert.match(xml, /\[SVG 图：新项目启动数量\]/);
  assert.doesNotMatch(xml, /<rect|不应导出/);
  assert.match(xml, /▸ 数据口径/);
  assert.match(xml, /<w:vertAlign w:val="subscript"\/>/);
  assert.match(xml, /<w:vertAlign w:val="superscript"\/>/);
  assert.match(xml, /<w:u w:val="single"\/>/);
  assert.match(xml, /<w:highlight w:val="yellow"\/>/);
  assert.match(xml, /<w:jc w:val="center"\/>/);
});

test("printableMarkdown preserves inline <svg> contents from Markdown substitutions", async () => {
  const md = `<figure>\n<svg viewBox="0 0 10 10"><text>[[not-a-link]] ==not-highlight==</text></svg>\n</figure>\n\n==高亮==`;
  const out = await printableMarkdown(md, "note.md", {
    paths: ["note.md"],
    today: "2026-12-27",
    read: async () => null,
    image: async () => null,
  });
  assert.match(out, /\[\[not-a-link\]\] ==not-highlight==/);
  assert.match(out, /\*\*高亮\*\*/);
});

test("prepareMermaidPrintSvg sets explicit viewBox width/height, strips inline max-width, and self-closes br/hr for <img> XML", () => {
  const raw = `<svg id="pmmd-1" width="100%" style="max-width: 742.5px; background: transparent;" viewBox="0 0 742.5 1120.25"><style>#pmmd-1 .cluster rect { fill: #f4f4f4; }</style><g><foreignObject><div>第一行<br>第二行<hr class="sep"></div></foreignObject></g></svg>`;
  const out = prepareMermaidPrintSvg(raw);
  assert.ok(out);
  assert.match(out, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(out, /\bwidth="743"/);
  assert.match(out, /\bheight="1121"/);
  assert.doesNotMatch(out, /width="100%"/);
  assert.doesNotMatch(out, /max-width:/);
  assert.match(out, /style="background: transparent"/);
  assert.match(out, /第一行<br\/>第二行<hr class="sep"\/>/);
  const url = svgToDataUrl(out);
  assert.ok(url.startsWith("data:image/svg+xml;base64,"));
  assert.equal(prepareMermaidPrintSvg("not svg"), null);
});

