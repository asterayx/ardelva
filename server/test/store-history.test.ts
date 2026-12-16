import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store";
import { newMessage } from "../src/types";
import { fakeSql } from "./memory-helpers";

test("旧库升级保留数据，重复初始化、摘要边界和对话内更新正确", () => {
  const sql = fakeSql();
  sql.exec("CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, created INTEGER, updated INTEGER, summary TEXT, summary_upto INTEGER DEFAULT 0)");
  sql.exec("INSERT INTO conversations(id,title,created,updated) VALUES ('A','saved',1,2)");
  sql.exec("CREATE TABLE devices(token TEXT PRIMARY KEY, environment TEXT, updated INTEGER)");
  const s = new Store(sql);
  s.init();
  s.init();
  assert.equal(s.conversation("A")?.title, "saved");
  s.createConversation("B", "other");
  const user = newMessage("user", { text: "question" });
  s.upsertMessage("A", user);
  s.upsertMessage("A", newMessage("assistant", { text: "answer" }));
  s.upsertMessage("A", newMessage("user", { text: "note", isNote: true }));
  s.upsertMessage("A", { ...user, text: "revised" });
  s.upsertMessage("B", { ...user, text: "wrong" });
  assert.equal(s.message("B", user.id), null);
  assert.equal(s.lastUserMessage("A")?.text, "revised");
  assert.deepEqual(s.indexedMessages("A", 1).map(r => r.message.text), ["answer", "note"]);
});

test("对话列表的预览去掉 Markdown 标记，只留开头一段文字", () => {
  const s = new Store(fakeSql());
  s.init();
  s.createConversation("A", "a");
  s.upsertMessage("A", newMessage("assistant", { text: "好，直接写给你：\n\n**怎样开好周会**\n\n- 见 [[周会模板|模板]] 和 [说明](https://example.com)\n" + "正文".repeat(200) }));
  s.createConversation("B", "b");
  s.upsertMessage("B", newMessage("user", { text: "你好" }));
  const p = s.previews();
  assert.ok(p.get("A")!.startsWith("好，直接写给你： 怎样开好周会 见 模板 和 说明 正文"));
  assert.equal(p.get("A")!.length, 81);
  assert.equal(p.get("B"), "你好");
  assert.deepEqual([...s.previews(["B"]).keys()], ["B"]);
});
