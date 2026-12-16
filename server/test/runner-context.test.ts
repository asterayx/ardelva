// 发给模型的历史：以前各轮的工具结果截短，当前这一轮保持不变（服务商的前缀缓存才能命中）
// 运行：npx tsx --test test/runner-context.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { shrinkOldToolResults } from "../src/runner";
import { stepRetryable, LLMError } from "../src/llm/core";
import { newMessage, type ChatMessage } from "../src/protocol";

const long = (tag: string) => tag + "数".repeat(5000);
const user = (text: string) => newMessage("user", { text });
const call = (id: string) => newMessage("assistant", { toolCalls: [{ id, name: "fetch_webpage", arguments: "{}" }] });
const result = (id: string) => newMessage("tool", { text: long(id), toolCallId: id, toolName: "fetch_webpage" });

test("同一轮里已经发出的工具结果不再改写", () => {
  const history: ChatMessage[] = [user("上一轮"), call("a"), result("a"), newMessage("assistant", { text: "好了" }), user("这一轮")];
  const sent: string[][] = [];
  for (const id of ["b", "c", "d", "e"]) {
    history.push(call(id), result(id));
    sent.push(shrinkOldToolResults(history).map((m) => m.text));
  }
  // 每一步发出的内容都是下一步的前缀
  for (let i = 1; i < sent.length; i++) assert.deepEqual(sent[i].slice(0, sent[i - 1].length), sent[i - 1]);
  // 以前那一轮的结果截短，当前这一轮的完整
  assert.ok(sent[3][2].length < 2100 && sent[3][2].includes("已截断"));
  assert.equal(sent[3][6].length, long("b").length);
});

test("当前这一轮自己就超出预算时，只完整保留最近两步", () => {
  const history: ChatMessage[] = [user("这一轮")];
  for (const id of ["a", "b", "c", "d"]) history.push(call(id), result(id));
  const out = shrinkOldToolResults(history, 12000);
  assert.deepEqual(out.filter((m) => m.role === "tool").map((m) => m.text.length > 2100), [false, false, true, true]);
});

test("整步重发只用于输出途中断开和服务过载", () => {
  assert.equal(stepRetryable(new LLMError("过载", 0, true), false), true);
  assert.equal(stepRetryable(new LLMError("HTTP 400", 400, false), true), false);
  assert.equal(stepRetryable(new TypeError("terminated"), true), true);
  assert.equal(stepRetryable(new TypeError("还没开始输出"), false), false);
  // 发请求时已经重试过几次的不再整步重发
  assert.equal(stepRetryable(Object.assign(new LLMError("HTTP 503", 503, true), { exhausted: true }), false), false);
});
