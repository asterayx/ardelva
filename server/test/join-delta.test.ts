import { test } from "node:test";
import assert from "node:assert/strict";
import { joinDelta } from "../web/lib/joinDelta";

test("流式输出：按偏移接上、跳过重复、漏了一段不接", () => {
  assert.equal(joinDelta("", "ab", 0), "ab");
  assert.equal(joinDelta("ab", "cd", 2), "abcd");
  assert.equal(joinDelta("abcd", "cd", 2), "abcd");    // 重复收到
  assert.equal(joinDelta("abc", "cde", 2), "abcde");   // 部分重叠
  assert.equal(joinDelta("", "cd", 2), "");             // 中途连上：开头缺了，等完整消息
  assert.equal(joinDelta("ab", "cd", undefined), "abcd"); // 旧服务器没有偏移
});
