// 运行：npx tsx --test test/note-aiedit.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAIEdits, markedNote, parseAIEdits, CURSOR, SEL_START, SEL_END } from "../src/notes/aiedit";

const block = (a: string, b: string) => `<<<<<<< 原文\n${a}\n=======\n${b}\n>>>>>>> 修改`;

test("markedNote 标出光标和选区", () => {
  assert.equal(markedNote("abc", 1), `a${CURSOR}bc`);
  assert.equal(markedNote("abc", 1, 3), `a${SEL_START}bc${SEL_END}`);
  assert.equal(markedNote("abc", null), "abc");
  assert.equal(markedNote("abc", 9, 99), `abc${CURSOR}`);
});

test("parseAIEdits 解析多块和说明", () => {
  const out = "```\n" + block("甲方", "客户") + "\n\n" + block("", "") + "\n```\n把甲方换成了客户。";
  const r = parseAIEdits(out);
  assert.deepEqual(r.edits, [{ search: "甲方", replace: "客户" }, { search: "", replace: "" }]);
  assert.equal(r.summary, "把甲方换成了客户。");
  assert.deepEqual(parseAIEdits(block("a\nb", "")).edits, [{ search: "a\nb", replace: "" }]);
});

test("在光标处插入表格", () => {
  const doc = "# 标题\n\n\n\n结尾";
  const m = markedNote(doc, 6);
  const r = applyAIEdits(m, parseAIEdits(block(CURSOR, "| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 3 |")).edits);
  assert.equal(r.content, "# 标题\n\n| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 3 |\n\n结尾");
  // 原文留空也插在光标处
  assert.equal(applyAIEdits(m, [{ search: "", replace: "X" }]).content, "# 标题\n\nX\n\n结尾");
});

test("改写选中的文字，标记可写可不写", () => {
  const doc = "第一段。\n\n第二段很长。";
  const m = markedNote(doc, 6, 12);
  assert.equal(applyAIEdits(m, [{ search: `${SEL_START}第二段很长。${SEL_END}`, replace: "第二段。" }]).content, "第一段。\n\n第二段。");
  assert.equal(applyAIEdits(m, [{ search: "第二段很长。", replace: "第二段。" }]).content, "第一段。\n\n第二段。");
});

test("多处出现时取离选区最近的一处", () => {
  const doc = "苹果\n\n香蕉\n\n苹果";
  const m = markedNote(doc, 8);
  assert.equal(applyAIEdits(m, [{ search: "苹果", replace: "梨" }]).content, "苹果\n\n香蕉\n\n梨");
});

test("修改表格单元格；行尾空白不一致也能对上", () => {
  const doc = "| 名称 | 数量 |  \n| --- | --- |\n| 苹果 | 3 |\n| 香蕉 | =B2*2 |";
  const r = applyAIEdits(doc, [{ search: "| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 3 |\n", replace: "| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 5 |\n" }]);
  assert.equal(r.content, "| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 5 |\n| 香蕉 | =B2*2 |");
  assert.equal(r.applied, 1);
});

test("对不上的修改记下来，其余照样套用", () => {
  const r = applyAIEdits("甲方和乙方", [{ search: "丙方", replace: "x" }, { search: "乙方", replace: "供应商" }]);
  assert.equal(r.content, "甲方和供应商");
  assert.deepEqual(r.failed, ["丙方"]);
});

test("改后的文字里的标记被去掉", () => {
  assert.equal(applyAIEdits(`a${CURSOR}b`, [{ search: CURSOR, replace: `x${CURSOR}` }]).content, "axb");
});

test("在空行上插入时补空行，不和上下粘在一起", () => {
  const doc = "段落。\n\n| a |\n| - |\n| 1 |";
  const m = markedNote(doc, 4); // 两行之间的空行
  const r = applyAIEdits(m, [{ search: CURSOR, replace: "| x |\n| - |\n| 2 |" }]);
  assert.equal(r.content, "段落。\n\n| x |\n| - |\n| 2 |\n\n| a |\n| - |\n| 1 |");
  // 行内的光标不补
  assert.equal(applyAIEdits(markedNote("ab", 1), [{ search: CURSOR, replace: "X" }]).content, "aXb");
});
