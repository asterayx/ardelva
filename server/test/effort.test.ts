// 按问题自动选择思考强度
// 运行：npx tsx --test test/effort.test.ts
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { autoEffort, classifyEffort, effortChoices, nearestEffort, resolveEffort } from "../src/llm/effort";
import { OpenAIClient } from "../src/llm/openai";
import { AnthropicClient } from "../src/llm/anthropic";
import type { Provider } from "../src/protocol";

const cases: [string, string, ("image" | "pdf")[]?][] = [
  // 简单：low
  ["你好", "low"], ["谢谢！", "low"], ["好的", "low"], ["现在几点了", "low"], ["北京今天天气怎么样", "low"],
  ["帮我设个明天早上 8 点的闹钟", "low"], ["法国的首都是哪里？", "low"], ["What's the capital of Japan?", "low"],
  ["简单说一下量子计算是什么", "low"], ["一句话解释通货膨胀", "low"],
  // 一般：medium
  ["继续", "medium"], ["分析一下", "medium"], ["这张图里是什么", "medium", ["image"]],
  ["我下周要去东京出差三天，住在新宿附近，你觉得晚上有什么值得去的地方，最好离地铁站近一点，人不要太多", "medium"],
  ["这份文件讲了什么", "medium", ["pdf"]],
  // 复杂：high
  ["帮我分析一下这两家公司的财报，哪家更值得投资", "high"], ["写一个 Python 脚本，批量重命名文件夹里的照片", "high"],
  ["证明根号 2 是无理数", "high"], ["帮我规划一下下个月去日本的 10 天行程，预算 2 万", "high"],
  ["这段代码为什么报错\n```js\nconst a = b.c;\n```", "high"], ["仔细想想，这个方案有什么问题", "high"],
  ["Compare PostgreSQL and MySQL for a high-write workload", "high"], ["把 $\\int_0^1 x^2 dx$ 算出来", "high"],
  ["请根据这份合同，逐条列出对我方不利的条款，并给出修改建议和理由", "high", ["pdf"]],
];

test("按问题选择思考强度", () => {
  const wrong = cases.map(([text, want, kinds]) => [text, want, classifyEffort({ text, attachments: kinds?.map((kind) => ({ kind })) })])
    .filter(([, want, got]) => want !== got);
  assert.deepEqual(wrong, [], "判断不符：" + wrong.map(([t, w, g]) => `「${t.slice(0, 20)}」期望 ${w} 实际 ${g}`).join("；"));
});

test("定时任务至少 medium", () => {
  assert.equal(classifyEffort({ text: "今天的新闻", scheduled: true }), "medium");
});

const provider = (p: Partial<Provider>): Provider => ({
  id: "P", name: "x", format: "openai", baseURL: "https://api.example.com/v1", model: "m", maxTokens: 100, stream: false,
  extraHeaders: "", anthropicVersion: "2023-06-01", authStyle: "bearer", thinkingSummary: false, effort: "",
  refusalFallback: false, serverWebSearch: false, ...p,
});

test("哪些服务商自动选择", () => {
  assert.equal(autoEffort(provider({ effort: "auto" })), true);
  assert.equal(autoEffort(provider({ model: "inkling-2-small" })), true, "Inkling 没设时自动（它默认按 high 思考）");
  assert.equal(autoEffort(provider({ model: "accounts/fireworks/models/inkling-2-small", effort: "high" })), false, "设了固定值就用固定值");
  assert.equal(autoEffort(provider({ model: "gpt-x" })), false, "其他模型没设时不传");
  assert.equal(resolveEffort(provider({ effort: "auto" }), () => "low"), "low");
  assert.equal(resolveEffort(provider({ effort: "max" }), () => "low"), "max");
  assert.equal(resolveEffort(provider({}), () => "low"), null);
});

// 请求体：OpenAI 格式发 reasoning_effort，Anthropic 格式发 output_config.effort
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function capture(reply: unknown) {
  const bodies: any[] = [];
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return bodies;
}
const msg = [{ id: "1", role: "user" as const, text: "hi", toolCalls: [], isError: false, isNote: false, createdAt: 0 }];

test("OpenAI 格式：reasoning_effort", async () => {
  const bodies = capture({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  const c = new OpenAIClient(provider({ model: "inkling-2-small" }), "k");
  await c.complete({ system: "", messages: msg, tools: [], effort: "low" });
  await c.complete({ system: "", messages: msg, tools: [] });
  await new OpenAIClient(provider({ effort: "high" }), "k").complete({ system: "", messages: msg, tools: [] });
  await new OpenAIClient(provider({ effort: "auto" }), "k").complete({ system: "", messages: msg, tools: [] });
  assert.deepEqual(bodies.map((b) => b.reasoning_effort), ["low", undefined, "high", undefined]);
});

test("Anthropic 格式：output_config.effort", async () => {
  const bodies = capture({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: {} });
  await new AnthropicClient(provider({ format: "anthropic", effort: "auto" }), "k").complete({ system: "", messages: msg, tools: [], effort: "medium" });
  await new AnthropicClient(provider({ format: "anthropic", effort: "auto" }), "k").complete({ system: "", messages: msg, tools: [] });
  assert.deepEqual(bodies.map((b) => b.output_config), [{ effort: "medium" }, undefined]);
});

for (const stream of [false, true]) test(`medium 不受支持时按接口允许的 high 重试（stream=${stream}）`, async () => {
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.length === 1) return new Response(JSON.stringify({ error: {
      message: "reasoning_effort should be one of ['low', 'high', 'max'].",
    } }), { status: 400 });
    return stream
      ? new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
  }) as typeof fetch;
  const deltas: string[] = [];
  const p = provider({ stream, effort: "medium", model: `no-medium-${stream}` });
  const result = await new OpenAIClient(p, "k")
    .complete({ system: "", messages: msg, tools: [], onDelta: (d) => deltas.push(d.text) });
  assert.equal(result.text, "ok");
  assert.deepEqual(bodies.map((b) => b.reasoning_effort), ["medium", "high"]);
  assert.deepEqual(bodies[1], { ...bodies[0], reasoning_effort: "high" });
  if (stream) assert.deepEqual(deltas, ["ok"]);
  // 记住了：同一个服务的下一次请求直接发 high，不再先被拒一次
  await new OpenAIClient(p, "k").complete({ system: "", messages: msg, tools: [] });
  assert.deepEqual(bodies.map((b) => b.reasoning_effort), ["medium", "high", "high"]);
});

test("只在报错列出了接受的档位、而且不含这次的档位时换一档重试一次", async () => {
  for (const [effort, message, expectedCalls] of [
    ["medium", "invalid messages", 1],
    ["medium", "reasoning_effort should be one of ['low', 'medium', 'high']", 1],
    ["medium", "reasoning_effort should be one of ['low', 'max']", 2],
    ["low", "reasoning_effort should be one of ['high', 'max']", 2],
    ["medium", "reasoning_effort should be one of ['low', 'high', 'max']", 2],
  ] as const) {
    const model = `once-${effort}-${message}`;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message } }), { status: 400 });
    }) as typeof fetch;
    await assert.rejects(new OpenAIClient(provider({ effort: "auto", model }), "k")
      .complete({ system: "", messages: msg, tools: [], effort }), { status: 400 });
    assert.equal(calls, expectedCalls, message);
  }
});

test("用户手动选的档位优先；服务商不支持思考强度时忽略", async () => {
  const { effortSelectable } = await import("../src/llm/effort");
  assert.equal(resolveEffort(provider({ model: "inkling-2-small" }), () => "low", "high"), "high");
  assert.equal(resolveEffort(provider({ effort: "max" }), () => "low", "low"), "low", "固定档位的服务商也可以临时改");
  assert.equal(resolveEffort(provider({}), () => "low", "high"), null, "非推理模型不传，免得 400");
  assert.equal(resolveEffort(provider({ effort: "auto" }), () => "medium", "xhigh"), "medium", "只接受 low / medium / high");
  assert.equal(resolveEffort(provider({ effort: "auto" }), () => "medium", null), "medium");
  assert.equal(effortSelectable(provider({ model: "inkling-2-small" })), true);
  assert.equal(effortSelectable(provider({})), false);
});

// Inkling 只接受 low / high / max（实测 medium、none、minimal、xhigh 都返回 400）：一开始就按它接受的发，不先被拒
test("Inkling：思考强度换成它接受的 low / high / max，一次 400 也没有", async () => {
  const bodies = capture({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  const c = new OpenAIClient(provider({ model: "inkling-2-small", baseURL: "https://inkling.example/v1" }), "k");
  for (const effort of ["medium", "none", "minimal", "low", "high", "xhigh", "max"])
    await c.complete({ system: "", messages: msg, tools: [], effort });
  await c.complete({ system: "", messages: msg, tools: [] });
  assert.deepEqual(bodies.map((b) => b.reasoning_effort), ["high", "low", "low", "low", "high", "max", "max", undefined]);
  // 别家托管的 Inkling 也一样；设了固定的 medium 也按 high 发
  await new OpenAIClient(provider({ model: "accounts/fireworks/models/inkling-2-small", effort: "medium" }), "k")
    .complete({ system: "", messages: msg, tools: [] });
  assert.equal(bodies.at(-1).reasoning_effort, "high");
});

test("Inkling：自动选档、手动选档都落在 low / high / max", () => {
  const inkling = provider({ model: "inkling-2-small" });
  assert.equal(resolveEffort(inkling, () => "medium"), "high", "自动选到「均衡」按 high");
  assert.equal(resolveEffort(inkling, () => "low"), "low");
  assert.equal(resolveEffort(inkling, () => "low", "max"), "max", "可以手动选 max");
  assert.equal(resolveEffort(inkling, () => "low", "medium"), "high", "别的设备记的「均衡」按 high");
  assert.equal(resolveEffort(provider({ model: "inkling-2-small", effort: "medium" }), () => "low"), "high");
  assert.deepEqual(effortChoices(inkling), ["low", "high", "max"]);
  assert.deepEqual(effortChoices(provider({ effort: "auto" })), ["low", "medium", "high"]);
  assert.equal(resolveEffort(provider({ effort: "auto" }), () => "medium"), "medium", "其他服务照常发 medium");
});

test("nearestEffort：同档优先，没有就往高找一档，再没有往低找", () => {
  const allowed = ["low", "high", "max"];
  assert.deepEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"].map((e) => nearestEffort(e, allowed)),
    ["low", "low", "low", "high", "high", "max", "max"]);
  assert.equal(nearestEffort("max", ["low", "medium"]), "medium");
  assert.equal(nearestEffort("weird", allowed), "weird");
});
