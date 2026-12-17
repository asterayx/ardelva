// Markdown 表格每一列怎么排（web/markdown/tableCells.ts）：短内容不折行、长文字给宽度、数字右对齐、行数写在表格上
import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { columnKind, isNumeric, rehypeTableCells, textWidth } from "../web/markdown/tableCells";

const html = (md: string) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeTableCells] }, md));

test("宽度：汉字算 2，其余算 1", () => {
  assert.equal(textWidth("2026-02-11"), 10);
  assert.equal(textWidth("华北"), 4);
  assert.equal(textWidth("客户A"), 5);
});

test("数字：金额、百分比、带千分位的都算", () => {
  for (const s of ["12", "-3.5", "1,234.50", "¥86.5", "45%", "3 万", "−2"]) assert.ok(isNumeric(s), s);
  for (const s of ["2026-02-11", "A12", "12 个月以内", ""]) assert.ok(!isNumeric(s), s);
});

test("一列按最宽的一格分三种", () => {
  assert.equal(columnKind(10), "nw");
  assert.equal(columnKind(12), "nw");
  assert.equal(columnKind(22), "mid");
  assert.equal(columnKind(60), "wide");
});

test("表格：每列标上排法，数字列右对齐，行数写在表格上", () => {
  const out = html([
    "| 客户 | 金额 | 下一步 | 备注 | 说明 |",
    "|---|---|---|---|:---|",
    "| 甲公司 | 12.5 | 约下周三演示新版本 | 这是一段很长很长的说明文字，用来看长文字的列是不是给了宽度的上下限 | 1 |",
    "| 乙公司 | 300 | 等回复 | | 2 |",
  ].join("\n"));
  assert.match(out, /<table data-rows="2" class="sticky">/);
  // 表头不折行
  assert.match(out, /<th class="nw">下一步<\/th>/);
  // 四列以上：第一列固定在左边，限宽换行
  assert.match(out, /<th class="pin" style="min-width:min\(4em, 9em, 36vw\)">客户<\/th>/);
  assert.match(out, /<td class="pin" style="min-width:min\(4em, 9em, 36vw\)">甲公司<\/td>/);
  // 整列是数字：右对齐（表头也是）
  assert.match(out, /<th class="nw num">金额<\/th>/);
  assert.match(out, /<td class="nw num">12.5<\/td>/);
  assert.match(out, /<td class="mid" style="min-width:10em">约下周三演示新版本<\/td>/);
  assert.match(out, /<td class="wide">这是一段/);
  // 作者自己写了对齐的列，不改
  assert.match(out, /<td[^>]*class="nw"[^>]*>1<\/td>/);
});

test("列少、或者第一列是长文字时不固定第一列", () => {
  assert.match(html("| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n"), /<table data-rows="1">/);
  assert.match(html("| 说明 | a | b | c |\n|---|---|---|---|\n| 这是一段很长很长的说明文字，长到不适合固定在左边占住半个屏幕 | 1 | 2 | 3 |\n"), /<table data-rows="1">/);
});

test("表格：第一列稍长也固定（限宽换行，不截断），是长文字就不固定", () => {
  const long = html("| 客户 | 地区 | 阶段 | 金额 |\n|---|---|---|---|\n| 东方航空配件有限公司 | 华东 | 报价 | 3 |");
  assert.match(long, /class="sticky"/);
  assert.match(long, /<td class="pin" style="min-width:min\(11em, 9em, 36vw\)">东方航空配件有限公司<\/td>/);
  const prose = html("| 说明 | 地区 | 阶段 | 金额 |\n|---|---|---|---|\n| 这是一段很长很长的说明文字，用来看长文字的第一列是不是不固定、不截断 | 华东 | 报价 | 3 |");
  assert.doesNotMatch(prose, /sticky|pin/);
  const few = html("| 客户 | 地区 | 金额 |\n|---|---|---|\n| 甲 | 华东 | 3 |");
  assert.doesNotMatch(few, /sticky|pin/);
});
