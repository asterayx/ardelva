import assert from "node:assert/strict";
import test from "node:test";
import { fetchWithRetry } from "../src/llm/core";
import { OpenAIClient } from "../src/llm/openai";
import { AnthropicClient } from "../src/llm/anthropic";
import { newMessage, type Provider } from "../src/types";

for (const format of ["openai", "anthropic"] as const) {
  test(format + " rejects before first send", async t => {
    const provider = {format, model:"test", baseURL:"https://example.org", extraHeaders:""} as Provider;
    const client = new (format === "openai" ? OpenAIClient : AnthropicClient)(provider, "");
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
    const beforeSend = t.mock.fn(async () => { throw Error("revoked"); });
    await assert.rejects(client.complete({system:"test", messages:[newMessage("user",{text:"test"})], tools:[], beforeSend}), /revoked/);
    assert.equal(beforeSend.mock.callCount(), 1);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test("retry reauthorizes after backoff, never retries a rejected authorization", async t => {
  const calls:string[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    calls.push("fetch");
    return new Response("busy", {status:429, headers:{"retry-after":"0.001"}});
  });
  await assert.rejects(fetchWithRetry("https://example.org", {}, undefined, 4, async () => {
    calls.push("verify");
    if (calls.length > 1) throw Error("revoked");
  }), /revoked/);
  assert.deepEqual(calls,["verify","fetch","verify"]);
});

test("a verified endpoint cannot redirect the body to another provider", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.redirect("https://other.example.org", 307));
  await assert.rejects(fetchWithRetry("https://example.org", {method:"POST",body:"test"}, undefined, 4, async()=>{}), /307/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("retries start with fresh headers and cannot reuse a removed key", async t => {
  const sent: (string | null)[] = [];
  t.mock.method(globalThis,"fetch",async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("authorization"));
    return sent.length === 1
      ? new Response("busy", {status:429,headers:{"retry-after":"0.001"}})
      : Response.json({});
  });
  await fetchWithRetry("https://example.org", {}, undefined, 2, async headers => {
    if (!sent.length) headers.set("authorization","Bearer first");
  });
  assert.deepEqual(sent, ["Bearer first", null]);
});
