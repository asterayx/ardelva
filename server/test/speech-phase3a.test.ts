import test from "node:test";
import assert from "node:assert/strict";
import { tidyDictation, type AssistDeps } from "../src/assist";
import type { Provider, UserConfig } from "../src/types";

function makeDeps(provider: Provider): AssistDeps {
  return {
    config: () => ({
      providers: [provider],
      selectedProviderID: provider.id,
      services: [],
      selectedServices: {},
      settings: {},
    } as unknown as UserConfig),
    secret: async () => "sk-test",
    readBlob: async () => null,
    speechHints: () => ["Ardelva"],
    speechFixes: () => [],
    timeZone: () => "Asia/Shanghai",
    lang: () => "zh",
  };
}

test("tidyDictation：OpenAI 高思考强度主模型优先走 effort=none，不支持时自动降级 low", async () => {
  const origFetch = globalThis.fetch;
  const seenBodies: any[] = [];
  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      seenBodies.push(body);
      if (body.reasoning_effort === "none") {
        return new Response(JSON.stringify({ error: { message: "Invalid value for reasoning_effort: none" } }), {
          status: 400, headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: "整理后的正文。" } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const p: Provider = {
      id: "p-oai",
      name: "Custom",
      format: "openai",
      baseURL: "https://llm.example/v1",
      model: "custom-reasoning-model",
      effort: "high",
      stream: false,
    };
    const out = await tidyDictation(makeDeps(p), { text: "嗯 整理后的正文" }, new AbortController().signal);
    assert.equal(out, "整理后的正文。");
    assert.equal(seenBodies.length, 2);
    assert.equal(seenBodies[0].reasoning_effort, "none", "首次尝试必须强制走非推理 effort=none");
    assert.notEqual(seenBodies[1].reasoning_effort, "none", "被拒绝后自动回退到配置的档位");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("tidyDictation：Anthropic 开启 thinkingSummary 时跳过 adaptive thinking 与高强度 effort", async () => {
  const origFetch = globalThis.fetch;
  const seenBodies: any[] = [];
  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      seenBodies.push(body);
      return new Response(JSON.stringify({
        content: [{ type: "text", text: "整理后的正文。" }],
        stop_reason: "end_turn",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const p: Provider = {
      id: "p-ant",
      name: "Claude",
      format: "anthropic",
      baseURL: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-6",
      effort: "high",
      thinkingSummary: true,
      stream: false,
    };
    const out = await tidyDictation(makeDeps(p), { text: "嗯 整理后的正文" }, new AbortController().signal);
    assert.equal(out, "整理后的正文。");
    assert.equal(seenBodies.length, 1);
    assert.equal(seenBodies[0].thinking, undefined, "effort=none 时不得开启 adaptive thinking");
    assert.equal(seenBodies[0].output_config?.effort, undefined, "effort=none 时不得传高强度 effort");
  } finally {
    globalThis.fetch = origFetch;
  }
});
