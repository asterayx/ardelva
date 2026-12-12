import { test } from "node:test";
import assert from "node:assert/strict";
import { joinDelta, applyDeltas } from "../web/lib/joinDelta";

test("流式输出：按偏移接上、跳过重复、漏了一段不接", () => {
  assert.equal(joinDelta("", "ab", 0), "ab");
  assert.equal(joinDelta("ab", "cd", 2), "abcd");
  assert.equal(joinDelta("abcd", "cd", 2), "abcd");    // 重复收到
  assert.equal(joinDelta("abc", "cde", 2), "abcde");   // 部分重叠
  assert.equal(joinDelta("", "cd", 2), "");             // 中途连上：开头缺了，等完整消息
  assert.equal(joinDelta("ab", "cd", undefined), "abcd"); // 旧服务器没有偏移
});


test("同帧多个会话的增量按偏移合并，原消息和未变化的列表保持不变", () => {
  const original = { id: "m", text: "a" } as import("../src/protocol").ChatMessage;
  const messages = { a: [original], b: [original], c: [original] };
  const delta = { convId: "a", messageId: "m", text: "b", at: 1 };
  const result = applyDeltas(messages, [
    delta, delta, { ...delta, convId: "b", text: "", reasoning: "思考", at: 0 },
    { ...delta, text: "c", at: 2 }, { ...delta, convId: "missing" },
  ]);
  assert.equal(result.a[0].text, "abc");
  assert.equal(result.b[0].reasoning, "思考");
  assert.equal(original.text, "a");
  assert.equal(result.c, messages.c);
  assert.equal(applyDeltas(result, [delta]), result);
});
