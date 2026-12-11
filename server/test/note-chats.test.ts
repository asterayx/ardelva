import { test } from "node:test";
import assert from "node:assert/strict";
import { isNoteChat, noteChatRetentionDays, staleNoteChats } from "../src/noteChats";

const DAY = 86400_000;
const now = 100 * DAY;
const note = (id: string, daysAgo: number, via: "note" | "home" | null = "note") =>
  ({ id, updatedAt: now - daysAgo * DAY, subject: { kind: "note" as const, id: "n1", path: "a.md", via } });

test("只算笔记助理栏里开始的对话", () => {
  assert.equal(isNoteChat(note("a", 0)), true);
  assert.equal(isNoteChat(note("a", 0, null)), true);
  assert.equal(isNoteChat(note("a", 0, "home")), false);
  assert.equal(isNoteChat({ subject: { kind: "table", id: "t", path: "表" } }), false);
  assert.equal(isNoteChat({}), false);
});

test("超过天数的删掉，其余给出下一个到期时间", () => {
  const convs = [note("old", 8), note("edge", 7), note("new", 2), note("home", 30, "home"), { id: "plain", updatedAt: 0 }];
  const r = staleNoteChats(convs, now, 7);
  assert.deepEqual(r.due, ["old", "edge"]);
  assert.equal(r.next, now + 5 * DAY);
});

test("正在运行的先不删，一小时后再看", () => {
  const r = staleNoteChats([note("busy", 10)], now, 7, (id) => id === "busy");
  assert.deepEqual(r.due, []);
  assert.equal(r.next, now + 3600_000);
});

test("0 天表示不自动删除", () => {
  assert.deepEqual(staleNoteChats([note("old", 100)], now, 0), { due: [], next: null });
});

test("天数配置", () => {
  assert.equal(noteChatRetentionDays({}), 7);
  assert.equal(noteChatRetentionDays({ NOTE_CHAT_RETENTION_DAYS: "" }), 7);
  assert.equal(noteChatRetentionDays({ NOTE_CHAT_RETENTION_DAYS: "30" }), 30);
  assert.equal(noteChatRetentionDays({ NOTE_CHAT_RETENTION_DAYS: "0" }), 0);
  assert.equal(noteChatRetentionDays({ NOTE_CHAT_RETENTION_DAYS: "abc" }), 7);
});
