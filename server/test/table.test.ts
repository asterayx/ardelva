// Markdown 表格的解析、生成和行列操作（所见即所得的表格编辑用）
import { test } from "node:test";
import assert from "node:assert/strict";
import { deleteCol, deleteRow, insertCol, insertRow, newTable, parseTable, setAlign, setCell, tableMarkdown } from "../src/notes/table";

test("解析和生成：对齐、转义的 |、行内代码里的 |、列数补齐", () => {
  const t = parseTable("| 名称 | 价格 |\n| :--- | ---: |\n| a\\|b | `x|y` |\n| 只有一格 |");
  assert.deepEqual(t.aligns, ["left", "right"]);
  assert.deepEqual(t.rows, [["名称", "价格"], ["a|b", "`x|y`"], ["只有一格", ""]]);
  assert.equal(tableMarkdown(t), "| 名称 | 价格 |\n| :--- | ---: |\n| a\\|b | `x\\|y` |\n| 只有一格 |  |");
});

test("改单元格：换行变空格", () => {
  const t = setCell(parseTable(newTable(2, 1)), 1, 1, "第一行\n第二行");
  assert.equal(t.rows[1][1], "第一行 第二行");
  assert.equal(tableMarkdown(t), "| 列 1 | 列 2 |\n| --- | --- |\n|  | 第一行 第二行 |");
});

test("插入、删除行列，改对齐", () => {
  let t = parseTable(newTable(2, 1));
  t = insertRow(t, 0); // 表头上面不能插：插到第 1 行
  assert.equal(t.rows.length, 3);
  t = deleteRow(t, 0); // 表头不能删
  assert.equal(t.rows.length, 3);
  t = deleteRow(deleteRow(t, 1), 1); // 删到只剩表头时留一个空行
  assert.equal(t.rows.length, 2);
  t = insertCol(t, 1);
  assert.deepEqual(t.rows[0], ["列 1", "", "列 2"]);
  t = setAlign(t, 2, "center");
  assert.equal(tableMarkdown(t).split("\n")[1], "| --- | --- | :---: |");
  t = deleteCol(deleteCol(deleteCol(t, 0), 0), 0); // 至少留一列
  assert.equal(t.aligns.length, 1);
});
