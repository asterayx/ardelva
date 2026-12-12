// 输出达到长度上限、工具参数没写完时给模型的结果（src/runner.ts truncatedResults）
import { test } from "node:test";
import assert from "node:assert/strict";
import { truncatedResults } from "../src/runner";

const cut = { id: "c1", name: "create_file", arguments: '{"content":"# HOW TO USE GAME THEORY' };
const whole = { id: "c2", name: "search_web", arguments: '{"query":"x"}' };

test("被截断的 create_file：不执行，告诉模型分段写", () => {
  for (const stopReason of ["max_tokens", "length"]) {
    const r = truncatedResults({ stopReason, toolCalls: [whole, cut] });
    assert.deepEqual(Object.keys(r), ["c1"]);
    assert.equal(r.c1.isError, true);
    assert.match(r.c1.text, /^TRUNCATED：/);
    assert.match(r.c1.text, /more: true/);
    assert.ok(!r.c1.text.includes("GAME THEORY"), "不把没写完的参数再抄一遍");
  }
});

test("其他工具给一般的办法；不是截断时不处理", () => {
  const r = truncatedResults({ stopReason: "max_tokens", toolCalls: [{ ...cut, name: "note_create" }] });
  assert.match(r.c1.text, /note_append 依次追加/);
  assert.match(truncatedResults({ stopReason: "length", toolCalls: [{ ...cut, name: "http_request" }] }).c1.text, /分成几次较短的调用/);
  assert.deepEqual(truncatedResults({ stopReason: "tool_use", toolCalls: [cut] }), {});
  assert.deepEqual(truncatedResults({ stopReason: "max_tokens", toolCalls: [whole] }), {});
});

test("追加笔记被截断时保留原笔记", () => {
  const r = truncatedResults({ stopReason: "length", toolCalls: [{ id: "a", name: "note_append", arguments: "{" }] });
  assert.match(r.a.text, /同一篇笔记/);
  assert.doesNotMatch(r.a.text, /note_create/);
});
