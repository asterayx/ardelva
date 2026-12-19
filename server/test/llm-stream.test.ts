import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAIClient } from "../src/llm/openai";
import { AnthropicClient } from "../src/llm/anthropic";
import type { Provider } from "../src/types";

for (const format of ["openai", "anthropic"] as const) {
  test(`${format} 收到结束标记就释放连接，保留工具调用和用量`, async (t) => {
    const events = format === "openai" ? [
      { choices: [{ delta: { tool_calls: [{ id: "a", function: { name: "lookup", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } },
      "[DONE]",
    ] : [
      { type: "message_start", message: { usage: { input_tokens: 5 } } },
      { type: "content_block_start", content_block: { type: "tool_use", id: "a", name: "lookup" } },
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ];
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
      start(controller) {
        for (const event of events) {
          const data = typeof event === "string" ? event : JSON.stringify(event);
          controller.enqueue(new TextEncoder().encode(`data: ${data}\r\n\r\n`));
        }
        // 模拟回复已完成但上游未关闭。超时才关闭，避免回归时测试挂住。
        timer = setTimeout(() => controller.close(), 500);
      },
      cancel() { clearTimeout(timer); cancelled = true; },
    })));
    const Client = format === "openai" ? OpenAIClient : AnthropicClient;
    const client = new Client({ format, baseURL: "https://example.com/v1", model: "test", stream: true } as Provider, "");
    const result = await client.complete({ system: "", messages: [], tools: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(cancelled);
    assert.equal(result.toolCalls[0].name, "lookup");
    assert.equal(result.usage?.output, 3);
  });
}
