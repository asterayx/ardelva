import { test } from "node:test";
import assert from "node:assert/strict";
import {
  completeStructured,
  currentStructuredContext,
  extractJson,
  getStructuredMetrics,
  parseJsonValue,
  resetStructuredMetrics,
} from "../src/llm/structured";
import { OpenAIClient, resetLearnedResponseFormatForTest } from "../src/llm/openai";
import { AnthropicClient, resetLearnedAnthropicFormatForTest } from "../src/llm/anthropic";
import { newMessage, type Provider } from "../src/types";

test("parseJsonValue / extractJson：引号感知平衡扫描，跳过前后说明文字与伪括号", () => {
  // Prose before & after JSON containing `{placeholder}` and `{note}` (where greedy /\{[\s\S]*\}/ fails)
  const messyObj = '说明：格式参考 {示例}。\n{"formula": "IF({单价}>0, \\"含}和{括号\\", \\"\\")", "name": "折后价"}\n备注：{完成}';
  const parsed = parseJsonValue<{ formula: string; name: string }>(messyObj, "object");
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.name, "折后价");
    assert.equal(parsed.value.formula, 'IF({单价}>0, "含}和{括号", "")');
  }

  // Fenced JSON array with footnote `[1]` in preamble
  const messyArr = '分析如下[1]：\n```json\n[{"i": 1, "track": true, "note": "包含[中括号]和\\"引号\\""}]\n```\n参考[2]。';
  const arr = parseJsonValue<Array<{ i: number; track: boolean; note: string }>>(messyArr, "array");
  assert.equal(arr.ok, true);
  if (arr.ok) {
    assert.equal(arr.value.length, 1);
    assert.equal(arr.value[0].i, 1);
    assert.equal(arr.value[0].note, '包含[中括号]和"引号"');
  }

  assert.equal(extractJson("完全没有 JSON 的回复", "object"), null);
  assert.equal(parseJsonValue('{"a": 1}', "array").ok, false);
});

test("completeStructured：传播 noStream/responseFormat，首轮校验失败自动回喂修复 1 次并统计指标", async () => {
  resetStructuredMetrics();
  const seenContexts: Array<{ attempt: number; noStream: boolean; rf?: string }> = [];
  const prompts: string[] = [];

  const res = await completeStructured({
    label: "测试任务",
    system: "return json",
    user: "请提取阶段",
    expected: "object",
    responseFormat: { type: "json_object" },
    call: async (_sys, usr) => {
      prompts.push(usr);
      const ctx = currentStructuredContext();
      seenContexts.push({ attempt: ctx?.attempt ?? -1, noStream: !!ctx?.noStream, rf: ctx?.responseFormat?.type });
      if (prompts.length === 1) return '{"stage": "invalid_stage"}';
      return '{"stage": "next"}';
    },
    validate: (raw) => {
      const stage = (raw as { stage?: string }).stage;
      if (stage !== "next") throw new Error("stage 必须是 next");
      return { stage };
    },
  });

  assert.deepEqual(res.value, { stage: "next" });
  assert.equal(res.repaired, true);
  assert.equal(res.attempts, 2);
  assert.deepEqual(seenContexts, [
    { attempt: 0, noStream: true, rf: "json_object" },
    { attempt: 1, noStream: true, rf: "json_object" },
  ]);
  assert.match(prompts[1], /stage 必须是 next/);
  assert.deepEqual(getStructuredMetrics()["测试任务"], { ok: 0, repaired: 1, failed: 0 });
});

test("completeStructured：shouldRepair 返回 false 时立即抛出，不浪费重试；支持 timeoutMs", async () => {
  resetStructuredMetrics();
  let calls = 0;
  await assert.rejects(
    completeStructured({
      label: "语义拒绝",
      system: "sys",
      user: "usr",
      call: async () => {
        calls++;
        return '{"ok": false}';
      },
      validate: () => {
        throw Object.assign(new Error("缺少日期"), { status: 422 });
      },
      shouldRepair: (err) => (err as { status?: number }).status !== 422,
    }),
    /缺少日期/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(getStructuredMetrics()["语义拒绝"], { ok: 0, repaired: 0, failed: 1 });

  await assert.rejects(
    completeStructured({
      label: "超时任务",
      system: "sys",
      user: "usr",
      timeoutMs: 30,
      call: (_sys, _usr, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      validate: (x) => x,
    }),
  );
});

test("OpenAIClient response_format：支持 json_schema 遇到 400 自动降级为 json_object 再降级为无格式并缓存", async () => {
  resetLearnedResponseFormatForTest();
  const seenRF: unknown[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { response_format?: { type?: string } };
    seenRF.push(body.response_format ?? null);
    if (body.response_format?.type === "json_schema") {
      return new Response(JSON.stringify({ error: { message: "json_schema is not supported by this model" } }), { status: 400 });
    }
    if (body.response_format?.type === "json_object") {
      return new Response(JSON.stringify({ error: { message: "response_format json_object unsupported" } }), { status: 400 });
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const provider: Provider = {
      id: "p-test",
      name: "Test",
      format: "openai",
      baseURL: "https://mock-gateway.example/v1",
      model: "legacy-model",
      maxTokens: 512,
      effort: "",
      stream: false,
    };
    const client = new OpenAIClient(provider, "sk-test");
    const rf = {
      type: "json_schema" as const,
      name: "demo",
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
    };

    const r1 = await client.complete({
      system: "sys",
      messages: [newMessage("user", { text: "hi" })],
      tools: [],
      noStream: true,
      responseFormat: rf,
    });
    assert.equal(r1.text, '{"ok":true}');
    // First call tried json_schema -> json_object -> omitted
    assert.equal(seenRF.length, 3);
    assert.equal((seenRF[0] as { type?: string }).type, "json_schema");
    assert.equal((seenRF[1] as { type?: string }).type, "json_object");
    assert.equal(seenRF[2], null);

    // Second call uses cached fallback directly without extra 400 round-trips
    const r2 = await client.complete({
      system: "sys",
      messages: [newMessage("user", { text: "hi again" })],
      tools: [],
      noStream: true,
      responseFormat: rf,
    });
    assert.equal(r2.text, '{"ok":true}');
    assert.equal(seenRF.length, 4);
    assert.equal(seenRF[3], null);
  } finally {
    globalThis.fetch = origFetch;
    resetLearnedResponseFormatForTest();
  }
});

test("AnthropicClient output_config.format：400 不支持时剥离 format 保留 effort 并缓存降级", async () => {
  resetLearnedAnthropicFormatForTest();
  const seenOutputConfigs: unknown[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { output_config?: { effort?: string; format?: unknown } };
    seenOutputConfigs.push(body.output_config ?? null);
    if (body.output_config?.format) {
      return new Response(JSON.stringify({ error: { message: "output_config.format json_schema not supported" } }), { status: 400 });
    }
    return new Response(JSON.stringify({
      content: [{ type: "text", text: '{"ok":true}' }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const provider: Provider = {
      id: "p-anth",
      name: "Anth",
      format: "anthropic",
      baseURL: "https://mock-anthropic.example/v1",
      model: "claude-proxy-model",
      maxTokens: 512,
      effort: "low",
      stream: false,
    };
    const client = new AnthropicClient(provider, "sk-test");
    const rf = {
      type: "json_schema" as const,
      name: "demo",
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
    };

    const r1 = await client.complete({
      system: "sys",
      messages: [newMessage("user", { text: "hi" })],
      tools: [],
      noStream: true,
      responseFormat: rf,
    });
    assert.equal(r1.text, '{"ok":true}');
    assert.equal(seenOutputConfigs.length, 2);
    assert.ok((seenOutputConfigs[0] as { format?: unknown }).format);
    assert.deepEqual(seenOutputConfigs[1], { effort: "low" });

    // Second call skips format immediately while retaining effort
    const r2 = await client.complete({
      system: "sys",
      messages: [newMessage("user", { text: "hi2" })],
      tools: [],
      noStream: true,
      responseFormat: rf,
    });
    assert.equal(r2.text, '{"ok":true}');
    assert.equal(seenOutputConfigs.length, 3);
    assert.deepEqual(seenOutputConfigs[2], { effort: "low" });
  } finally {
    globalThis.fetch = origFetch;
    resetLearnedAnthropicFormatForTest();
  }
});
