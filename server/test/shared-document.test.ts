// 分享阅读页：页面上已经有标题，正文第一行同样的一级标题不再重复显示
import { test } from "node:test";
import assert from "node:assert/strict";
import { withoutTitle } from "../web/lib/sharedDocument";

test("第一行是同名一级标题：去掉", () => {
  assert.equal(withoutTitle("# 分享测试\n\n公开的一段。\n", "分享测试"), "公开的一段。\n");
  assert.equal(withoutTitle("\n#  分享测试 #\n正文", "分享测试"), "正文");
  assert.equal(withoutTitle("# 分享测试", "分享测试"), "");
});

test("标题不同、不是一级标题、不在第一行：保留", () => {
  for (const text of ["# 另一个标题\n\n正文", "## 分享测试\n\n正文", "前言\n\n# 分享测试\n", "#分享测试\n正文"]) assert.equal(withoutTitle(text, "分享测试"), text);
  assert.equal(withoutTitle("# 分享测试\n正文", undefined), "# 分享测试\n正文");
});
