import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNoteIcon, withNoteIcon } from "../src/notes/icons";
import { parseIconProp } from "../src/notes/paths";

test("笔记图标：解析 emoji、内置名字和空值", () => {
  assert.deepEqual(parseNoteIcon("star"), { kind: "icon", name: "star" });
  assert.deepEqual(parseNoteIcon(" Star "), { kind: "icon", name: "star" });
  assert.deepEqual(parseNoteIcon("🚀"), { kind: "emoji", text: "🚀" });
  assert.deepEqual(parseNoteIcon("🧑‍💻 多余"), { kind: "emoji", text: "🧑‍💻" });
  assert.deepEqual(parseNoteIcon('"📌"'), { kind: "emoji", text: "📌" });
  assert.equal(parseNoteIcon(""), null);
  assert.equal(parseNoteIcon(null), null);
});

test("笔记图标：写进 frontmatter，只动 icon 这一行", () => {
  assert.equal(withNoteIcon("# 标题\n", "🚀"), "---\nicon: 🚀\n---\n\n# 标题\n");
  const md = "---\ntype: 项目\ntags: [a]\n---\n\n正文\n";
  const set = withNoteIcon(md, "star");
  assert.equal(set, "---\nicon: star\ntype: 项目\ntags: [a]\n---\n\n正文\n");
  assert.equal(parseIconProp(set), "star");
  assert.equal(withNoteIcon(set, "📌"), "---\nicon: 📌\ntype: 项目\ntags: [a]\n---\n\n正文\n");
  assert.equal(withNoteIcon(set, null), md);
  // 只有 icon：去掉后连 frontmatter 一起去掉
  assert.equal(withNoteIcon(withNoteIcon("正文\n", "🚀"), null), "正文\n");
  // 不是 emoji 也不是名字的特殊字符要加引号
  assert.equal(withNoteIcon("x", "#"), '---\nicon: "#"\n---\n\nx');
  assert.equal(parseIconProp('---\nicon: "#"\n---\n\nx'), "#");
  // 没有 icon 时去掉不改内容
  assert.equal(withNoteIcon(md, null), md);
  assert.equal(withNoteIcon("---\n---\n正文", "star"), "---\nicon: star\n---\n正文");
});
