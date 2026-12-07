// 运行：npx tsx --test test/note-lists.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { bulletGlyph, indentList, listLevel, parseListLine, renumber, toggleList, verbatimLines } from "../src/notes/lists";

const L = (s: string) => s.split("\n");
const J = (a: string[] | null) => a?.join("\n") ?? null;

test("解析列表行", () => {
  assert.deepEqual(parseListLine("- a"), { indent: 0, kind: "bullet", bullet: "-", num: null, delim: "", task: null, markEnd: 2, contentCol: 2 });
  assert.equal(parseListLine("  12) x")?.contentCol, 6);
  assert.equal(parseListLine("  12) x")?.num, 12);
  assert.equal(parseListLine("- [x] done")?.kind, "todo");
  assert.equal(parseListLine("- [x] done")?.task, "x");
  assert.equal(parseListLine("1. [ ] t")?.kind, "todo");
  assert.equal(parseListLine("\t- a")?.indent, 4);
  assert.equal(parseListLine("---"), null);
  assert.equal(parseListLine("* * *"), null);
  assert.equal(parseListLine("-a"), null);
  assert.equal(parseListLine("plain"), null);
});

test("多行切换成列表、再切回来", () => {
  const src = L("a\nb\n\nc");
  const bul = toggleList(src, 0, 3, "bullet");
  assert.equal(J(bul), "- a\n- b\n\n- c");
  assert.equal(J(toggleList(bul!, 0, 3, "bullet")), "a\nb\n\nc");
  // 混合的：全部换成编号
  assert.equal(J(toggleList(L("- a\nb\n- [ ] c"), 0, 2, "ordered")), "1. a\n2. b\n3. c");
  assert.equal(J(toggleList(L("1. a\n2. b"), 0, 1, "ordered")), "a\nb");
  // 待办：已经是待办的保留勾选状态
  assert.equal(J(toggleList(L("- [x] a\nb"), 0, 1, "todo")), "- [x] a\n- [ ] b");
  assert.equal(J(toggleList(L("- [x] a\n- [ ] b"), 0, 1, "todo")), "a\nb");
  assert.equal(J(toggleList(L("- [ ] a\n- b"), 0, 1, "bullet")), "- a\n- b");
  // 保留缩进
  assert.equal(J(toggleList(L("x\n  y"), 0, 1, "bullet")), "- x\n  - y");
  assert.equal(J(toggleList(L("- x\n  - y"), 0, 1, "bullet")), "x\n  y");
  // 空行（单独一行）加标记
  assert.equal(J(toggleList(L("a\n"), 1, 1, "todo")), "a\n- [ ] ");
  // 代码块里不动
  assert.equal(toggleList(L("```\ncode\n```"), 0, 2, "bullet"), null);
});

test("切换编号时整组重新编号", () => {
  // 中间一项去掉编号：后面的从头接着编
  assert.equal(J(toggleList(L("1. a\n2. b\n3. c\n4. d"), 1, 1, "ordered")), "1. a\nb\n1. c\n2. d");
  // 接在已有编号后面
  assert.equal(J(toggleList(L("1. a\n2. b\nc\nd"), 2, 3, "ordered")), "1. a\n2. b\n3. c\n4. d");
  // 从 5 开始的列表保留开头
  assert.equal(J(toggleList(L("5. a\n6. b\nc"), 2, 2, "ordered")), "5. a\n6. b\n7. c");
});

test("Tab 缩进列表项、Shift+Tab 退回", () => {
  assert.equal(J(indentList(L("- a\n- b\n- c"), 1, 1, 1)), "- a\n  - b\n- c");
  assert.equal(J(indentList(L("- a\n  - b\n- c"), 1, 1, -1)), "- a\n- b\n- c");
  // 子项跟着走
  assert.equal(J(indentList(L("- a\n- b\n  - b1\n- c"), 1, 1, 1)), "- a\n  - b\n    - b1\n- c");
  // 已有子项：对齐子项
  assert.equal(J(indentList(L("- a\n    - x\n- b"), 2, 2, 1)), "- a\n    - x\n    - b");
  // 多行一起缩进
  assert.equal(J(indentList(L("- a\n- b\n- c\n- d"), 1, 2, 1)), "- a\n  - b\n  - c\n- d");
  // 顶层不能再退
  assert.equal(J(indentList(L("- a"), 0, 0, -1)), "- a");
  // 不是列表：交给普通 Tab
  assert.equal(indentList(L("text"), 0, 0, 1), null);
  // 代码块里的「- x」不算
  assert.equal(indentList(L("```\n- x\n```"), 1, 1, 1), null);
});

test("缩进编号列表时重新编号", () => {
  assert.equal(J(indentList(L("1. a\n2. b\n3. c\n4. d"), 1, 1, 1)), "1. a\n   1. b\n2. c\n3. d");
  assert.equal(J(indentList(L("1. a\n2. b\n3. c\n4. d"), 1, 2, 1)), "1. a\n   1. b\n   2. c\n2. d");
  assert.equal(J(indentList(L("1. a\n   1. b\n   2. c\n2. d"), 1, 1, -1)), "1. a\n2. b\n   1. c\n3. d");
  assert.equal(J(indentList(L("1. a\n   1. b\n   2. c\n2. d"), 1, 2, -1)), "1. a\n2. b\n3. c\n4. d");
  // 编号宽度不同：缩进到正文那一列
  assert.equal(J(indentList(L("10. a\n11. b"), 1, 1, 1)), "10. a\n    1. b");
  // 混在无序列表下面
  assert.equal(J(indentList(L("- a\n1. b\n2. c"), 2, 2, 1)), "- a\n1. b\n   1. c");
});

test("重新编号只动碰到的组", () => {
  const lines = L("1. a\n1. b\n\ntext\n\n1. x\n1. y");
  renumber(lines, 0, 0, () => null);
  assert.equal(lines.join("\n"), "1. a\n2. b\n\ntext\n\n1. x\n1. y");
});

test("层级和圆点", () => {
  const lines = L("- a\n  - b\n    - c\n      - d\n- e\n1. f\n   - g");
  assert.deepEqual(lines.map((_, i) => listLevel(lines, i)), [1, 2, 3, 4, 1, 1, 2]);
  assert.deepEqual([1, 2, 3, 4, 5].map(bulletGlyph), ["●", "○", "■", "●", "○"]);
});

test("属性块和代码块不算列表", () => {
  assert.deepEqual(verbatimLines(L("---\ntags:\n  - a\n---\n- b\n```\n- c\n```")), [true, true, true, true, false, true, true, true]);
});
