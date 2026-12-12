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
