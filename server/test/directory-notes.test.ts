import { test } from "node:test";
import assert from "node:assert/strict";
import { directoryLists } from "../src/org/directoryNotes";
import { generatedSection } from "../src/org/directoryTypes";

test("名录只展示有效成员的直接归属，支持多部门、空部门和未分配成员", () => {
  const roster = directoryLists(
    [
      { id: "a", name: "陈晨" },
      { id: "staff-2", name: null },
    ],
    [
      { id: "root", name: "研发", parent: null },
      { id: "child", name: "质量", parent: "root" },
      { id: "empty", name: "市场", parent: null },
    ],
    [
      { user: "a", department: "child" },
      { user: "a", department: "root" },
      { user: "gone", department: "empty" },
      { user: "staff-2", department: "gone" },
    ],
  );
  assert.equal(roster.people, "- **陈晨**　研发、研发 / 质量\n- **staff-2**　未分配部门");
  assert.match(roster.departments, /市场 · 0 人\n\n暂无直属成员/);
  assert.match(roster.departments, /研发 \/ 质量 · 1 人\n\n陈晨/);
  assert.doesNotMatch(roster.departments, /gone/);
});

test("姓名与部门不能注入 Markdown 链接、查询或额外标题", () => {
  const roster = directoryLists(
    [{ id: "a", name: "张三\n## 假标题 ![[财务]]" }],
    [{ id: "b", name: "```query\n<script>", parent: null }],
    [{ user: "a", department: "b" }],
  );
  assert.doesNotMatch(roster.people + roster.departments, /\[\[|```|<script>|\n## 假标题/);
  const section = "\n## 成员与所属部门\n\n" + roster.people;
  assert.equal(generatedSection("people", "介绍\n## 成员与所属部门\n内容" + section), section);
  assert.equal(generatedSection("departments", section), "");
});
