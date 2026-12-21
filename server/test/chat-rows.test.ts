import test from "node:test";
import assert from "node:assert/strict";
import { newMessage } from "../src/protocol";
import { chatRows } from "../web/lib/chatRows";

test("一轮只显示一个过程入口，流式更新不替换入口，表格、正文和暂停提示留在外面", () => {
  const user = newMessage("user", { text: "搜索整理成表" });
  const start = newMessage("assistant", { reasoning: "准备搜索" });
  const first = chatRows([user, start]);
  const table = newMessage("tool", { createdTable: { id: "t1", name: "结果" } });
  const answer = newMessage("assistant", { reasoning: "检查", text: "已整理" });
  const pause = newMessage("assistant", { isNote: true, noteKind: "max_steps" });
  const messages = [
    user, { ...start, reasoning: "准备搜索资料", toolCalls: [{ id: "s", name: "search_web", arguments: "{}" }] },
    newMessage("tool", { toolCallId: "s", text: "搜索结果" }), table, answer, pause,
  ];
  const { rows, currentProcess } = chatRows(messages);
  assert.equal(currentProcess, start.id);
  assert.equal(first.currentProcess, currentProcess);
  assert.deepEqual(rows.map((r) => r.kind === "message" ? r.message.id : r.steps.length), [user.id, 4, table.id, answer.id, pause.id]);
  const next = [...messages, newMessage("user", { text: "继续" })];
  assert.equal(chatRows(next).currentProcess, undefined);
  assert.equal(chatRows([...next, newMessage("assistant", { reasoning: "继续整理" })]).rows.filter((r) => r.kind === "process").length, 2);
});

test("纯文字回答不显示空的思考过程", () => {
  const m = newMessage("assistant", { text: "你好" });
  assert.deepEqual(chatRows([m]).rows, [{ kind: "message", message: m }]);
});
