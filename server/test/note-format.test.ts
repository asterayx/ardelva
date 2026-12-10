// 编辑器的格式命令：标题、加粗等标记的开关、链接、插入独立的块（web/ui/notes/format.ts）
// 运行：npx tsx --test test/note-format.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { blockSpec, headingLevel, headingSpec, linkSpec, toggleMarkSpec } from "../web/ui/notes/format";

/// 文字里的「|」是光标，「[ ]」括起来的是选区
function st(src: string) {
  const a = src.indexOf("["), b = src.indexOf("]");
  if (a >= 0 && b > a && !src.includes("|")) {
    const doc = src.slice(0, a) + src.slice(a + 1, b) + src.slice(b + 1);
    return EditorState.create({ doc, selection: EditorSelection.single(a, b - 1) });
  }
  const at = src.indexOf("|");
  return EditorState.create({ doc: src.replace("|", ""), selection: { anchor: Math.max(at, 0) } });
}
function run(s: EditorState, spec: TransactionSpec) {
  const tr = s.update(spec);
  const r = tr.state.selection.main;
  return { doc: tr.state.doc.toString(), sel: tr.state.sliceDoc(r.from, r.to), head: r.head };
}

test("headingLevel", () => {
  assert.equal(headingLevel("# a"), 1);
  assert.equal(headingLevel("### a"), 3);
  assert.equal(headingLevel("#tag"), 0);
  assert.equal(headingLevel("a"), 0);
  assert.equal(headingLevel("##"), 2);
});

test("标题：换级别而不是叠加，同一级再点变回正文", () => {
  assert.equal(run(st("小节|"), headingSpec(st("小节|"), 2)).doc, "## 小节");
  assert.equal(run(st("### 小节|"), headingSpec(st("### 小节|"), 2)).doc, "## 小节");
  assert.equal(run(st("## 小节|"), headingSpec(st("## 小节|"), 2)).doc, "小节");
  assert.equal(run(st("## 小节|"), headingSpec(st("## 小节|"), 0)).doc, "小节");
  // 列表、待办的标记换掉
  assert.equal(run(st("- 文字|"), headingSpec(st("- 文字|"), 1)).doc, "# 文字");
  assert.equal(run(st("1. 文字|"), headingSpec(st("1. 文字|"), 1)).doc, "# 文字");
  assert.equal(run(st("- [ ] 文字|"), headingSpec(st("- [ ] 文字|"), 3)).doc, "### 文字");
  // 光标留在原来的文字后面
  const r = run(st("### 小节|"), headingSpec(st("### 小节|"), 1));
  assert.equal(r.head, "# 小节".length);
});

test("标题：选中多行，空行跳过；都已经是这一级时一起变回正文", () => {
  const s = EditorState.create({ doc: "甲\n\n乙", selection: EditorSelection.single(0, 4) });
  assert.equal(run(s, headingSpec(s, 2)).doc, "## 甲\n\n## 乙");
  const s2 = EditorState.create({ doc: "## 甲\n## 乙", selection: EditorSelection.single(0, 9) });
  assert.equal(run(s2, headingSpec(s2, 2)).doc, "甲\n乙");
});

test("加粗：包上，再点去掉（标记在选区外或选区里都认）", () => {
  const on = run(st("a [bold] b"), toggleMarkSpec(st("a [bold] b"), "**"));
  assert.equal(on.doc, "a **bold** b");
  assert.equal(on.sel, "bold");
  const s = EditorState.create({ doc: "a **bold** b", selection: EditorSelection.single(4, 8) });
  const off = run(s, toggleMarkSpec(s, "**"));
  assert.equal(off.doc, "a bold b");
  assert.equal(off.sel, "bold");
  const s2 = EditorState.create({ doc: "a **bold** b", selection: EditorSelection.single(2, 10) });
  const off2 = run(s2, toggleMarkSpec(s2, "**"));
  assert.equal(off2.doc, "a bold b");
  assert.equal(off2.sel, "bold");
});

test("斜体和加粗互不干扰", () => {
  // 加粗的文字加斜体 → ***x***
  const s = EditorState.create({ doc: "**x**", selection: EditorSelection.single(2, 3) });
  assert.equal(run(s, toggleMarkSpec(s, "*")).doc, "***x***");
  // ***x*** 去掉斜体 → **x**，去掉加粗 → *x*
  const s2 = EditorState.create({ doc: "***x***", selection: EditorSelection.single(3, 4) });
  assert.equal(run(s2, toggleMarkSpec(s2, "*")).doc, "**x**");
  assert.equal(run(s2, toggleMarkSpec(s2, "**")).doc, "*x*");
  // 斜体的文字加粗
  const s3 = EditorState.create({ doc: "*x*", selection: EditorSelection.single(1, 2) });
  assert.equal(run(s3, toggleMarkSpec(s3, "**")).doc, "***x***");
});

test("删除线、高亮、行内代码", () => {
  for (const m of ["~~", "==", "`"]) {
    const on = run(st("[x]"), toggleMarkSpec(st("[x]"), m));
    assert.equal(on.doc, `${m}x${m}`);
    const s = EditorState.create({ doc: on.doc, selection: EditorSelection.single(m.length, m.length + 1) });
    assert.equal(run(s, toggleMarkSpec(s, m)).doc, "x");
  }
});

test("没有选区：插入一对标记，光标在中间；在空的一对中间再按一次去掉", () => {
  const r = run(st("a |"), toggleMarkSpec(st("a |"), "**"));
  assert.equal(r.doc, "a ****");
  assert.equal(r.head, 4);
  const s = EditorState.create({ doc: "a ****", selection: { anchor: 4 } });
  assert.equal(run(s, toggleMarkSpec(s, "**")).doc, "a ");
});

test("链接", () => {
  const r = run(st("[文字]"), linkSpec(st("[文字]")));
  assert.equal(r.doc, "[文字]()");
  assert.equal(r.head, "[文字](".length);
  const s = EditorState.create({ doc: "https://a.com/x", selection: EditorSelection.single(0, 15) });
  const r2 = run(s, linkSpec(s));
  assert.equal(r2.doc, "[](https://a.com/x)");
  assert.equal(r2.head, 1);
});

test("插入独立的块：空行占这一行，前一行有字时空一行；行里有别的字时放到下面", () => {
  // 「/」命令在空行上
  const s = EditorState.create({ doc: "上面\n/fgx\n下面", selection: { anchor: 8 } });
  const r = run(s, blockSpec(s, 3, 7, "---\n", 4));
  assert.equal(r.doc, "上面\n\n---\n\n下面");
  // 文档开头
  const s2 = EditorState.create({ doc: "/bg", selection: { anchor: 3 } });
  assert.equal(run(s2, blockSpec(s2, 0, 3, "$$\n\n$$", 3)).doc, "$$\n\n$$");
  assert.equal(run(s2, blockSpec(s2, 0, 3, "$$\n\n$$", 3)).head, 3);
  // 行里还有别的字
  const s3 = EditorState.create({ doc: "一段话 /gs", selection: { anchor: 7 } });
  const r3 = run(s3, blockSpec(s3, 4, 7, "$$\n\n$$", 3));
  assert.equal(r3.doc, "一段话 \n\n$$\n\n$$");
  assert.equal(r3.head, "一段话 \n\n$$\n".length);
});
