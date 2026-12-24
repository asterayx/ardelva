import test from "node:test";
import assert from "node:assert/strict";
import { fetchWithRetry, HEADER_TIMEOUT, readSSE } from "../src/llm/core";

function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
  }));
  return { response, send: (text: string) => controller.enqueue(new TextEncoder().encode(text)) };
}

test("SSE comments and ignored pings cannot extend the idle deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { response, send } = stream();
  const finished = readSSE(response, () => "ignore", 100);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(30);
    send(': keepalive\n\ndata: {"type":"ping"}\n\n');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  t.mock.timers.tick(11);
  await assert.rejects(finished, /没有输出/);
});

test("SSE progress renews deadline and terminal event finishes without EOF", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { response, send } = stream();
  const seen: string[] = [];
  const finished = readSSE(response, (data) => {
    if (data === "[DONE]") return "done";
    seen.push(data);
  }, 100);
  for (const part of ["data: one\r\nda", "ta: two\n", "data: [DONE]\n"]) {
    t.mock.timers.tick(80);
    send(part);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await finished;
  assert.deepEqual(seen, ["one", "two"]);
});

test("a model header timeout ends the request without another three-minute attempt", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const fetchMock = t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
  const request = fetchWithRetry("https://example.com/model", {});
  t.mock.timers.tick(HEADER_TIMEOUT);
  await assert.rejects(request, /没有响应/);
  assert.equal(fetchMock.mock.callCount(), 1);
});
