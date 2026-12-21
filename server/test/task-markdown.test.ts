import { parseTaskLine, toggleTask } from "../src/notes/todo";
import { test } from "node:test";
import assert from "node:assert/strict";
import { memberMention, taskDocument, taskMetadata, updateTaskDocument } from "../src/org/taskMarkdown";
const people = [{ id: "a", name: "米安" }, { id: "b", name: "小王" }];
test("legacy task becomes an inline checkbox with the personal library date syntax", () => {
  const md = taskDocument("抽查权限。", { title: "海棠/上线检查", assignee: "a", due: "2026-12-18" }, people);
  assert.equal(md, "- [ ] 上线检查 @米安 📅 2026-12-18\n\n抽查权限。");
  assert.equal(taskDocument(md, { title: "ignored" }, people), md);
  assert.deepEqual(taskMetadata(md.replace("[ ]", "[x]"), people, "b"), { assignee: "a", due: "2026-12-18", done: true });
});
test("body edits determine task metadata without treating email or code as assignments", () => {
  assert.deepEqual(taskMetadata("```md\n- [ ] example @小王\n```\n- [ ] Email a@b.com @米安 ⏳ 2026-12-16 📅 2026-12-18\n- [ ] 子任务 @小王", people, "b"), { assignee: "a", due: "2026-12-18", done: false });
  assert.deepEqual(taskMetadata("- [ ] 无日期", people, "a"), { assignee: "a", due: "", done: false });
  assert.throws(() => taskMetadata("正文", people, "a"));
  assert.throws(() => taskMetadata("- [ ] 检查 @未知", people, "a"));
  assert.throws(() => taskMetadata("- [ ] 检查 @米安 @小王", people, "a"));
});
test("legacy API updates preserve checklist, dates, and block identifiers", () => {
  const md = "- [ ] 检查 @米安 ⏳ 2026-12-16 📅 2026-12-18 ^check\n\n说明\n- [ ] 子任务 @米安";
  const next = updateTaskDocument(md, { title: "检查", assignee: "b", due: "2026-12-20", done: true }, people);
  assert.deepEqual(taskMetadata(next, people, "a"), { assignee: "b", due: "2026-12-20", done: true });
  assert.match(next, /⏳ 2026-12-16/);
  assert.match(next, /\^check\n\n说明\n- \[ \] 子任务 @米安$/);
  assert.match(next, /^- \[x\] @小王/);
});
test("ambiguous names require a stable member ID", () => {
  const same = [{ id: "a", name: "米安" }, { id: "b", name: "米安" }];
  assert.equal(memberMention(same[0], same), "@a");
  assert.throws(() => taskMetadata("- [ ] 检查 @米安", same, "a"));
  assert.equal(taskMetadata("- [ ] 检查 @b", same, "a").assignee, "b");
});

test("space task saves enforce permissions and keep the legacy API and Markdown in sync", async () => {
  const { fakeSql } = await import("./memory-helpers");
  const { Spaces } = await import("../src/org/spaces");
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('a','米安','active'),('b','小王','active'),('reader','只读','active')");
  const spaces = new Spaces(db, () => {});
  db.exec("INSERT INTO spaces VALUES('s','空间','a',0,1)");
  db.exec("INSERT INTO space_grants VALUES('s','u:b','editor'),('s','u:reader','reader')");
  const call = (actor: string, op: string, body = {}, method = "POST") => spaces.run(actor, method, ["spaces", "s", ...op.split("/")], body) as any;
  const { id } = call("a", "create", { title: "检查", kind: "task", assignee: "a", due: "2026-12-18" });
  assert.equal(call("a", "detail/" + id, {}, "GET").text, "- [ ] 检查 @米安 📅 2026-12-18");
  call("a", "save/" + id, { rev: 1, text: "- [x] 检查 @小王 📅 2026-12-20" });
  const saved = call("a", "detail/" + id, {}, "GET");
  assert.equal(saved.assignee, "b");
  assert.equal(saved.due, "2026-12-20");
  assert.equal(saved.done, true);
  assert.throws(() => call("a", "save/" + id, { rev: 1, text: "- [ ] stale" }), { status: 409 });
  assert.throws(() => call("reader", "save/" + id, { rev: 2, text: "- [ ] forbidden" }), { status: 403 });
  assert.throws(() => call("a", "save/" + id, { rev: 2, text: "- [ ] forbidden @只读" }), { status: 400 });
  call("a", "task/" + id, { rev: 2, assignee: "a", due: "", done: false });
  const reopened = call("a", "detail/" + id, {}, "GET");
  assert.equal(reopened.done, false);
  assert.equal(taskMetadata(reopened.text, people, "b").assignee, "a");
  assert.ok(!reopened.text.includes("📅"));
  // Legacy bodies may already contain a checklist: preserve it below the document task.
  db.exec("UPDATE space_items SET extra=? WHERE id=?", JSON.stringify({assignee:"b",due:"2026-12-19",done:true}), id);
  db.exec("UPDATE space_versions SET text=? WHERE item=? AND rev=3", "- [ ] 原有检查清单", id);
  const legacy = call("a", "detail/" + id, {}, "GET");
  assert.equal(legacy.text, "- [x] 检查 @小王 📅 2026-12-19\n\n- [ ] 原有检查清单");
  assert.equal(call("a", "version/" + id + "/3", {}, "GET").text, "- [ ] 原有检查清单");
  call("a", "save/" + id, {rev:3,text:legacy.text});
  assert.equal(call("a", "detail/" + id, {}, "GET").text, legacy.text);
});

test("member IDs with dots and inline code survive reassignment", () => {
  const members = [{id:"lt-first.last",name:"First Last"}];
  assert.equal(taskMetadata("- [ ] 检查 `@示例` @lt-first.last", members, "other").assignee, "lt-first.last");
  const md = updateTaskDocument("- [ ] 检查 `@示例` @lt-first.last 🔁 every week", {title:"检查",assignee:"lt-first.last"}, members);
  assert.match(md, /`@示例`/);
  assert.equal(taskMetadata(md, members, "other").assignee, "lt-first.last");
});

test("a member after recurrence does not become part of the repeat rule", () => {
  const md = "- [ ] 检查 🔁 every week @米安 📅 2026-12-18";
  assert.equal(parseTaskLine(md)?.recurrence, "every week");
  const next = toggleTask(md, 0, "2026-12-18")!;
  assert.equal(next.inserted, 1);
  assert.match(next.text, /📅 2026-12-25/);
  assert.equal(taskMetadata(next.text, people, "b").assignee, "a");
});
