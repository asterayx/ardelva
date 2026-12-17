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

test("对话列表的预览约定：最多 80 个字，超出才加省略号，不切开表情", () => {
  const s = new Store(fakeSql());
  s.init();
  const cases: [string, string][] = [
    ["字".repeat(80), "字".repeat(80)],                                  // 正好 80：不截、不加省略号
    ["字".repeat(81), "字".repeat(80) + "…"],                            // 多一个字：截到 80 加省略号
    ["## 结论\n\n**可以**上线 ~~下周~~ ==本周==", "结论 可以上线 下周 本周"],
    ["a".repeat(79) + "😀后面还有", "a".repeat(79) + "…"],                // 第 80 格是表情的前一半：整个表情不要
    ["a".repeat(78) + "😀后面还有", "a".repeat(78) + "😀…"],
    ["Ünïcödé café — “引号” 한국어 日本語", "Ünïcödé café — “引号” 한국어 日本語"],
    ["", ""],
  ];
  cases.forEach(([text], i) => { s.createConversation("C" + i, "c"); s.upsertMessage("C" + i, newMessage("assistant", { text })); });
  const p = s.previews();
  cases.forEach(([, expected], i) => assert.equal(p.get("C" + i), expected, "第 " + i + " 条"));
});
