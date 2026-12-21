// 流式输出中途停住：已经开始输出以后按较短的时限中断（可重试），还没开始时按较长的时限等
// 运行：npx tsx --test test/llm-stream-stall.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readSSE, LLMError } from "../src/llm/core";

/** 先发 chunks，然后一直不再发数据（连接卡住） */
function stuck(chunks: string[]): Response {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); } }));
}

test("开始输出以后停住：按 stallMs 中断，错误可以整步重发", async () => {
  const got: string[] = [];
  const t0 = Date.now();
  const err = await readSSE(stuck(['data: {"a":1}\n\n']), (p) => { got.push(p); }, 5_000, 50).catch((e) => e);
  assert.ok(err instanceof LLMError, String(err));
  assert.equal(err.retryable, true);
  assert.ok(Date.now() - t0 < 2_000, "应该在 stallMs 后中断，不等 idleMs");
  assert.deepEqual(got, ['{"a":1}']);
});

test("还没有任何输出：按 idleMs 等，不用 stallMs", async () => {
  const t0 = Date.now();
  const err = await readSSE(stuck([]), () => undefined, 300, 50).catch((e) => e);
  assert.ok(err instanceof LLMError);
  assert.ok(Date.now() - t0 >= 250, "没开始输出时不该按 stallMs 提前中断");
});

test("正常结束不受影响", async () => {
  const enc = new TextEncoder();
  const resp = new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('data: {"x":1}\n\ndata: [DONE]\n\n')); c.close(); } }));
  const got: string[] = [];
  await readSSE(resp, (p) => { got.push(p); }, 300, 50);
  assert.deepEqual(got, ['{"x":1}', "[DONE]"]);
});

test("说完了（ending）以后不发 [DONE]、连接也不关：等 graceMs 就当正常结束", async () => {
  const got: string[] = [];
  const t0 = Date.now();
  await readSSE(stuck(['data: {"finish":1}\n\n']), (p) => { got.push(p); return "ending"; }, 5_000, 5_000, 50);
  assert.ok(Date.now() - t0 < 2_000, "应该在 graceMs 后结束");
  assert.deepEqual(got, ['{"finish":1}']);
});

test("OpenAI 格式：finish_reason 之后不发 [DONE]、连接不关，也能拿到完整回复和用量", async () => {
  const { OpenAIClient } = await import("../src/llm/openai");
  const enc = new TextEncoder();
  const chunks = [
    'data: {"choices":[{"index":0,"delta":{"content":"你好"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); } }),
    { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
  try {
    const client = new OpenAIClient({ id: "p", name: "t", format: "openai", baseURL: "https://example.com/v1", model: "m", stream: true } as any, "k");
    const t0 = Date.now();
    const r = await client.complete({ system: "", messages: [], tools: [] } as any);
    assert.equal(r.text, "你好");
    assert.equal(r.stopReason, "stop");
    assert.equal(r.usage?.output, 2);
    assert.ok(Date.now() - t0 < 15_000);
  } finally { globalThis.fetch = realFetch; }
});
