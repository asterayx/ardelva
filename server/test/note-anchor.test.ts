// 「写到这里」把回答插到光标处：不能把标题、列表、表格等变成普通文字
import { test } from "node:test";
import assert from "node:assert/strict";
import { placeText } from "../web/lib/noteAnchor";

const DOC = "# 春季发布计划\n\n正文第一段。\n\n- 准备发布说明\n\n| 模块 | 负责人 |\n|---|---|\n";

test("一句话插在普通段落中间：直接插进去", () => {
  const at = DOC.indexOf("第一段");
  assert.equal(placeText(DOC, at, at, "（草稿）"), DOC.replace("第一段", "（草稿）第一段"));
});

test("一句话插在标题行首：单独成一段，标题保持不变", () => {
  assert.equal(placeText(DOC, 0, 0, "这一页讲发布安排。"), "这一页讲发布安排。\n\n" + DOC);
});

test("一句话插在标题行尾：另起一段", () => {
  const at = DOC.indexOf("\n");
  assert.equal(placeText(DOC, at, at, "补充说明"), "# 春季发布计划\n\n补充说明\n\n正文第一段。" + DOC.slice(DOC.indexOf("\n\n正文第一段。") + "\n\n正文第一段。".length));
});

test("一句话插在列表项、表格行的行首：单独成一段", () => {
  const li = DOC.indexOf("- 准备");
  assert.equal(placeText(DOC, li, li, "注意"), DOC.slice(0, li) + "注意\n\n" + DOC.slice(li));
  const row = DOC.indexOf("| 模块");
  assert.equal(placeText(DOC, row, row, "注意"), DOC.slice(0, row) + "注意\n\n" + DOC.slice(row));
});

test("一句话插在列表项行尾：接在这一项后面", () => {
  const at = DOC.indexOf("发布说明") + "发布说明".length;
  assert.equal(placeText(DOC, at, at, "（周五前）"), DOC.replace("发布说明", "发布说明（周五前）"));
});

test("多行内容：前后各空一行", () => {
  const at = DOC.indexOf("第一段。") + "第一段。".length;
  assert.equal(placeText(DOC, at, at, "- 甲\n- 乙"), DOC.replace("正文第一段。", "正文第一段。\n\n- 甲\n- 乙"));
});

test("替换选中的文字：保留选区首尾的空白", () => {
  const from = DOC.indexOf("正文第一段。"), to = from + "正文第一段。\n".length;
  assert.equal(placeText(DOC, from, to, "改写后的一段。"), DOC.replace("正文第一段。\n", "改写后的一段。\n"));
});
