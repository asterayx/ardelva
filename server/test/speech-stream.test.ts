import { readFileSync } from "node:fs";
import { opusFactory } from "../src/opus";
import { test } from "node:test";
import assert from "node:assert/strict";
import { FixFilter, SeamFilter, StreamDisabled, TagFilter, relaySpeech, resetStreamCache, speechChunkMs, speechMaxUtteranceBytes, speechRealtimeMode, stripTags, type SocketLike, type StreamDeps, type StreamTarget } from "../src/speech-stream";

class FakeSocket implements SocketLike {
  sent: unknown[] = [];
  closed = false;
  private handlers: Record<string, ((e: any) => void)[]> = {};
  send(data: string) { this.sent.push(data); }
  close() { if (this.closed) return; this.closed = true; this.fire("close", {}); }
  addEventListener(type: string, fn: (e: any) => void) { (this.handlers[type] ??= []).push(fn); }
  fire(type: string, e: any) { for (const h of this.handlers[type] ?? []) h(e); }
  msg(obj: unknown) { this.fire("message", { data: JSON.stringify(obj) }); }
  json() { return this.sent.map((s) => JSON.parse(String(s))); }
}

const target: StreamTarget = { key: "k", url: "https://asr.example/v1/realtime", headers: new Headers(), model: "Qwen3-ASR-1.7B", language: "zh", prompt: "以下对话中可能出现这些词：Ardelva。" };

function setup(connect?: StreamDeps["connect"], utteranceBytes?: number, chunkMs?: number, mode?: string, createOpusDecoder?: StreamDeps["createOpusDecoder"]) {
  resetStreamCache();
  const client = new FakeSocket();
  const up = new FakeSocket();
  const timers: { fn: () => void; ms: number; done: boolean }[] = [];
  const deps: StreamDeps = {
    target: async () => target,
    connect: connect ?? (async () => ({ ws: up })),
    setTimeout: (fn, ms) => { const t = { fn, ms, done: false }; timers.push(t); return t; },
    clearTimeout: (h) => { (h as { done: boolean }).done = true; },
    createOpusDecoder,
    utteranceBytes,
    chunkMs,
    mode,
  };
  relaySpeech(client, deps);
  const runTimers = () => { for (const t of timers.splice(0)) if (!t.done) { t.done = true; t.fn(); } };
  return { client, up, runTimers };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("实时识别：握手、转发声音和文字、说完收尾", async () => {
  const { client, up, runTimers } = setup();
  client.fire("message", { data: new Blob([new Uint8Array([1, 0, 2, 0])]) }); // 握手前的声音先存着（Blob 也行）
  await tick();
  up.msg({ type: "session.created", id: "sess-1", created: 1 });
  assert.deepEqual(up.json(), [
    { type: "session.update", model: "Qwen3-ASR-1.7B", language: "zh", prompt: "以下对话中可能出现这些词：Ardelva。" },
    { type: "input_audio_buffer.commit" },
  ]);
  runTimers(); // 没有被拒绝：开始
  assert.deepEqual(client.json(), [{ type: "ready" }]);
  assert.deepEqual(up.json()[2], { type: "input_audio_buffer.append", audio: Buffer.from([1, 0, 2, 0]).toString("base64") });
  client.fire("message", { data: new Uint8Array([3, 0]) });
  await tick();
  assert.deepEqual(up.json()[3], { type: "input_audio_buffer.append", audio: Buffer.from([3, 0]).toString("base64") });
  up.msg({ type: "transcription.delta", delta: "你好，" });
  up.msg({ type: "transcription.delta", delta: "世界" });
  client.msg({ type: "end" });
  await tick();
  assert.deepEqual(up.json().at(-1), { type: "input_audio_buffer.commit", final: true });
  up.msg({ type: "transcription.done", text: "你好，世界", usage: {} });
  assert.deepEqual(client.json().slice(1), [{ type: "delta", text: "你好，" }, { type: "delta", text: "世界" }, { type: "done", text: "你好，世界" }]);
  assert.ok(client.closed && up.closed);
});

test("实时识别：浏览器说一句说完（commit），马上 commit final；有新声音时才开始下一句，说完时没有开着的句子就直接结束", async () => {
  const { client, up, runTimers } = setup();
  const b64 = (...b: number[]) => Buffer.from(b).toString("base64");
  await tick();
  up.msg({ type: "session.created", id: "s" });
  runTimers();
  const from = up.sent.length;
  const send = async (...b: number[]) => { client.fire("message", { data: new Uint8Array(b) }); await tick(); };
  const say = async (obj: unknown) => { client.msg(obj); await tick(); };
  await send(1, 0);
  await say({ type: "commit" });
  up.msg({ type: "transcription.delta", delta: "第一句。" });
  up.msg({ type: "transcription.done", text: "第一句。" });
  // 静音时什么都不送；再说话时才开始下一句
  assert.deepEqual(up.json().slice(from), [
    { type: "input_audio_buffer.append", audio: b64(1, 0) },
    { type: "input_audio_buffer.commit", final: true },
  ]);
  await send(2, 0);
  await say({ type: "commit" });
  up.msg({ type: "transcription.delta", delta: "第二句。" });
  up.msg({ type: "transcription.done", text: "第二句。" });
  assert.deepEqual(up.json().slice(from + 2), [
    { type: "input_audio_buffer.commit" },
    { type: "input_audio_buffer.append", audio: b64(2, 0) },
    { type: "input_audio_buffer.commit", final: true },
  ]);
  // 说完了：没有开着的句子，不再 commit，直接结束
  const before = up.sent.length;
  await say({ type: "end" });
  assert.equal(up.sent.length, before);
  assert.deepEqual(client.json().slice(1), [
    { type: "delta", text: "第一句" }, { type: "delta", text: "。" }, { type: "delta", text: "第二句" }, { type: "delta", text: "。" }, { type: "done", text: "第一句。第二句。" },
  ]);
  assert.ok(client.closed);
});

test("实时识别：换句时（等 done）又发来 commit 不重复结束", async () => {
  const { client, up, runTimers } = setup();
  await tick();
  up.msg({ type: "session.created", id: "s" });
  runTimers();
  client.fire("message", { data: new Uint8Array([1, 0]) });
  await tick();
  client.msg({ type: "commit" });
  client.msg({ type: "commit" });
  await tick();
  assert.equal(up.json().filter((m) => m.type === "input_audio_buffer.commit" && m.final).length, 1);
});

test("实时识别：设置了分段时长就在 session.update 里带上 chunk_duration_ms", async () => {
  const { up } = setup(undefined, undefined, 2000);
  await tick();
  up.msg({ type: "session.created", id: "s" });
  assert.deepEqual(up.json()[0], { type: "session.update", model: "Qwen3-ASR-1.7B", language: "zh", prompt: "以下对话中可能出现这些词：Ardelva。", chunk_duration_ms: 2000 });
});

test("实时识别：识别服务自己设了分段时长时用它，ready 里告诉浏览器", async () => {
  resetStreamCache();
  const client = new FakeSocket();
  const up = new FakeSocket();
  const timers: (() => void)[] = [];
  relaySpeech(client, {
    target: async () => ({ ...target, chunkMs: 4000 }),
    connect: async () => ({ ws: up }),
    setTimeout: (fn) => { timers.push(fn); return fn; },
    clearTimeout: () => undefined,
    chunkMs: 2000,
  });
  await tick();
  up.msg({ type: "session.created", id: "s" });
  assert.equal(up.json()[0].chunk_duration_ms, 4000);
  timers.at(-1)!();
  assert.deepEqual(client.json(), [{ type: "ready", chunkMs: 4000 }]);
});

test("实时识别：识别服务里关掉了实时识别，回 unavailable 并带 disabled，不记进缓存", async () => {
  resetStreamCache();
  const client = new FakeSocket();
  let connects = 0;
  relaySpeech(client, {
    target: async () => { throw new StreamDisabled("这个识别服务关掉了实时识别"); },
    connect: async () => { connects++; return { error: "x" }; },
    setTimeout: (fn) => fn,
    clearTimeout: () => undefined,
  });
  await tick();
  assert.deepEqual(client.json(), [{ type: "unavailable", reason: "这个识别服务关掉了实时识别", disabled: true }]);
  assert.equal(connects, 0);
});

test("实时识别：SPEECH_REALTIME_CHUNK_MS 默认 2000，0 不发，其他值限制在 1000–5000", () => {
  assert.equal(speechChunkMs(undefined), 2000);
  assert.equal(speechChunkMs(""), 2000);
  assert.equal(speechChunkMs("abc"), 2000);
  assert.equal(speechChunkMs("0"), undefined);
  assert.equal(speechChunkMs("500"), 1000);
  assert.equal(speechChunkMs("3000"), 3000);
  assert.equal(speechChunkMs("9000"), 5000);
});

test("实时识别：设了一句最长（SPEECH_REALTIME_MAX_SEC）时送满就换下一句，换句时的声音不丢，说完照常收尾", async () => {
  const { client, up, runTimers } = setup(undefined, 4);
  const b64 = (...b: number[]) => Buffer.from(b).toString("base64");
  await tick();
  up.msg({ type: "session.created", id: "s" });
  runTimers();
  const from = up.sent.length;
  const send = async (...b: number[]) => { client.fire("message", { data: new Uint8Array(b) }); await tick(); };
  await send(1, 0);
  await send(2, 0); // 满 4 字节：结束这一句
  up.msg({ type: "transcription.delta", delta: "第一句。" });
  await send(3, 0); // 等 done 时的声音先存着
  assert.deepEqual(up.json().slice(from), [
    { type: "input_audio_buffer.append", audio: b64(1, 0) },
    { type: "input_audio_buffer.append", audio: b64(2, 0) },
    { type: "input_audio_buffer.commit", final: true },
  ]);
  up.msg({ type: "transcription.done", text: "第一句。" });
  assert.ok(!client.closed, "换句不结束");
  assert.deepEqual(up.json().slice(from + 3), [
    { type: "input_audio_buffer.commit" },
    { type: "input_audio_buffer.append", audio: b64(3, 0) },
  ]);
  up.msg({ type: "transcription.delta", delta: "第二句" });
  client.msg({ type: "end" });
  await tick();
  assert.deepEqual(up.json().at(-1), { type: "input_audio_buffer.commit", final: true });
  up.msg({ type: "transcription.done", text: "第二句" });
  assert.deepEqual(client.json().slice(1), [{ type: "delta", text: "第一句" }, { type: "delta", text: "。" }, { type: "delta", text: "第二句" }, { type: "done", text: "第一句。第二句" }]);
  assert.ok(client.closed);
});

test("实时识别：换句时说完了，等上一句的 done 再收尾", async () => {
  const { client, up, runTimers } = setup(undefined, 2);
  await tick();
  up.msg({ type: "session.created", id: "s" });
  runTimers();
  client.fire("message", { data: new Uint8Array([1, 0]) });
  await tick();
  client.msg({ type: "end" });
  await tick();
  assert.equal(up.json().filter((m) => m.final).length, 1, "只结束一次");
  up.msg({ type: "transcription.delta", delta: "好" });
  up.msg({ type: "transcription.done", text: "好" });
  assert.deepEqual(client.json().at(-1), { type: "done", text: "好" });
  assert.ok(client.closed);
});

test("实时识别：去掉 Qwen3-ASR 每段前面的语言标记（可能被拆开）", () => {
  const f = new TagFilter();
  const out = ["lang", "uage Chi", "nese<asr", "_text>今天天气", "不错。language None<asr_text>", "language Chinese<asr_text>明天", "见"].map((d) => f.push(d)).join("");
  assert.equal(out + f.flush(), "今天天气不错。明天见");
  const g = new TagFilter();
  assert.equal(g.push("language model is great") + g.flush(), "language model is great");
  const h = new TagFilter();
  assert.equal(h.push("I feel"), "I fee"); // 末尾的 l 可能是标记开头，先留着
  assert.equal(h.push(" fine"), "l fine");
});

test("实时识别：不是 vLLM 的实时接口就回 unavailable，并记住", async () => {
  const { client } = setup(async () => ({ error: "HTTP 404" }));
  await tick();
  assert.deepEqual(client.json(), [{ type: "unavailable", reason: "HTTP 404" }]);
  // 再连一次：直接回缓存的结果，不再连上游
  let tried = false;
  const client2 = new FakeSocket();
  relaySpeech(client2, { target: async () => target, connect: async () => { tried = true; return { error: "x" }; }, setTimeout: () => 0, clearTimeout: () => undefined });
  await tick();
  assert.equal(tried, false);
  assert.deepEqual(client2.json(), [{ type: "unavailable", reason: "cached: HTTP 404" }]);
});

test("实时识别：OpenAI Realtime 的 session.created 不算", async () => {
  const { client, up } = setup();
  await tick();
  up.msg({ type: "session.created", session: { id: "x" } });
  assert.equal(client.json()[0].type, "unavailable");
});

test("实时识别：模型名被拒绝算 unavailable，开始后出错算 error", async () => {
  const a = setup();
  await tick();
  a.up.msg({ type: "session.created", id: "s" });
  a.up.msg({ type: "error", error: "The model `x` does not exist.", code: "model_not_found" });
  assert.deepEqual(a.client.json(), [{ type: "unavailable", reason: "The model `x` does not exist." }]);

  const b = setup();
  await tick();
  b.up.msg({ type: "session.created", id: "s" });
  b.runTimers();
  b.up.msg({ type: "error", error: "processing_error" });
  assert.deepEqual(b.client.json(), [{ type: "ready" }, { type: "error", message: "processing_error" }]);
});

test("实时识别：浏览器断开时关掉上游", async () => {
  const { client, up } = setup();
  await tick();
  up.msg({ type: "session.created", id: "s" });
  client.close();
  assert.ok(up.closed);
});

test("实时识别：按识别纠错替换（错误写法可能被拆开）", () => {
  const f = new FixFilter([{ wrong: "阿德尔瓦", right: "Ardelva" }, { wrong: "AI", right: "人工智能" }]);
  const out = ["我在用阿", "德", "尔瓦写", "笔记，阿姨", "说 AI 和 MAIL"].map((d) => f.push(d)).join("") + f.flush();
  assert.equal(out, "我在用Ardelva写笔记，阿姨说 人工智能 和 MAIL");
  assert.equal(new FixFilter([]).push("原样"), "原样");
});

test("实时识别：纠错用在转发的文字和全文上", async () => {
  resetStreamCache();
  const client = new FakeSocket();
  const up = new FakeSocket();
  const timers: (() => void)[] = [];
  relaySpeech(client, { target: async () => ({ ...target, fixes: [{ wrong: "阿德尔瓦", right: "Ardelva" }] }), connect: async () => ({ ws: up }), setTimeout: (fn) => { timers.push(fn); return 0; }, clearTimeout: () => undefined });
  await tick();
  up.msg({ type: "session.created", id: "s" });
  timers.at(-1)!(); // 发完 session.update 后的等待到了（第一个是握手超时，不触发）
  up.msg({ type: "transcription.delta", delta: "打开阿德" });
  up.msg({ type: "transcription.delta", delta: "尔瓦" });
  up.msg({ type: "transcription.done", text: "" });
  assert.deepEqual(client.json(), [{ type: "ready" }, { type: "delta", text: "打开" }, { type: "delta", text: "Ardelva" }, { type: "done", text: "打开Ardelva" }]);
});

test("实时识别：一句最长默认不限制，设了至少 10 秒", () => {
  assert.equal(speechMaxUtteranceBytes(undefined), undefined);
  assert.equal(speechMaxUtteranceBytes(""), undefined);
  assert.equal(speechMaxUtteranceBytes("0"), undefined);
  assert.equal(speechMaxUtteranceBytes("abc"), undefined);
  assert.equal(speechMaxUtteranceBytes("50"), 16000 * 2 * 50);
  assert.equal(speechMaxUtteranceBytes("3"), 16000 * 2 * 10);
});

/// 按识别服务的 delta（一个字一个字地来）喂进去，最后一句说完
function seamRun(deltas: string[]): string {
  const f = new SeamFilter();
  let out = "";
  for (const d of deltas) out += f.push(d);
  return out + f.end();
}
const chars = (s: string) => [...s];

test("灰字清理：块尾补的「。」去掉，下一块开头重复的字去掉，真说完的句号留着", () => {
  // 真机日志里的样子
  assert.equal(seamRun(chars("惊涛拍岸，卷起千。千堆雪，江山如画。")), "惊涛拍岸，卷起千堆雪，江山如画。");
  assert.equal(seamRun(chars("望长城。内外，惟余莽莽")), "望长城内外，惟余莽莽");
  assert.equal(seamRun(["遥想", "公瑾", "，", "当", "。", "当年", "，", "小", "乔"]), "遥想公瑾，当年，小乔");
  assert.equal(seamRun(chars("一。射天狼。射天狼。")), "一射天狼。");
  assert.equal(seamRun(["与尔同销万", "。", "万古愁"]), "与尔同销万古愁");
  // 重复到一半不重复了：照原样
  assert.equal(seamRun(chars("乱石穿空。穿越")), "乱石穿空穿越");
  assert.equal(seamRun(chars("乱石穿空。空中")), "乱石穿空中");
  assert.equal(seamRun(chars("看天狼。天空")), "看天狼天空");
  // 没有块尾标点的地方不动；逗号不动
  assert.equal(seamRun(chars("大江东去，浪淘尽")), "大江东去，浪淘尽");
  // 句尾的「。」「？」等到说完才发
  const f = new SeamFilter();
  assert.equal(f.push("好吗？"), "好吗");
  assert.equal(f.end(), "？");
  assert.equal(f.all, "好吗？");
});

test("灰字清理：一句说完后重新比对，下一句开头和上一句结尾一样的字不去掉", () => {
  const f = new SeamFilter();
  let out = "";
  for (const d of chars("我们走吧。")) out += f.push(d);
  out += f.end();
  for (const d of chars("吧台见。")) out += f.push(d);
  out += f.end();
  assert.equal(out, "我们走吧。吧台见。");
});

test("灰字清理：转发时一句里的块尾「。」不发，换句时发句号", async () => {
  const { client, up, runTimers } = setup();
  await tick();
  up.msg({ type: "session.created", id: "s" });
  runTimers();
  client.fire("message", { data: new Uint8Array([1, 0]) });
  await tick();
  for (const d of chars("卷起千。千堆雪。")) up.msg({ type: "transcription.delta", delta: d });
  client.msg({ type: "end" });
  await tick();
  up.msg({ type: "transcription.done", text: "卷起千。千堆雪。" });
  const sent = client.json().slice(1);
  assert.equal(sent.filter((m: any) => m.type === "delta").map((m: any) => m.text).join(""), "卷起千堆雪。");
  assert.deepEqual(sent.at(-1), { type: "done", text: "卷起千堆雪。" });
});

/// 握手完、开始送声音（rolling 模式的识别服务）
async function rollingSetup(hello: boolean) {
  const r = setup(undefined, undefined, undefined, "rolling");
  if (hello) client(r).msg({ type: "hello", partial: true });
  await tick();
  r.up.msg({ type: "session.created", id: "s" });
  assert.deepEqual(r.up.json()[0], { type: "session.update", model: "Qwen3-ASR-1.7B", language: "zh", prompt: "以下对话中可能出现这些词：Ardelva。", transcription_mode: "rolling" });
  r.up.msg({ type: "session.updated", transcription_mode: "rolling" });
  assert.deepEqual(r.client.json()[0], { type: "ready", mode: "rolling" });
  r.client.fire("message", { data: new Uint8Array([1, 0]) });
  await tick();
  return r;
}
const client = (r: { client: FakeSocket }) => r.client;

test("实时识别 rolling：认 partial 的浏览器收每句的最新全文，旧的 revision 不要，换句从头算", async () => {
  const r = await rollingSetup(true);
  const { up } = r;
  up.msg({ type: "transcription.partial", revision: 1, text: "language Chinese<asr_text>大江东去，浪淘尽，千古。" });
  up.msg({ type: "transcription.delta", delta: "不该用" }); // rolling 时以 partial 为准
  up.msg({ type: "transcription.partial", revision: 3, text: "大江东去，浪淘尽，千古风流人物。" });
  up.msg({ type: "transcription.partial", revision: 2, text: "过时的" });
  r.client.msg({ type: "commit" });
  await tick();
  up.msg({ type: "transcription.done", text: "大江东去，浪淘尽，千古风流人物。" });
  r.client.fire("message", { data: new Uint8Array([2, 0]) });
  await tick();
  up.msg({ type: "transcription.partial", revision: 1, text: "故垒西边" });
  r.client.msg({ type: "end" });
  await tick();
  up.msg({ type: "transcription.done", text: "故垒西边，人道是。" });
  assert.deepEqual(r.client.json().slice(1), [
    { type: "partial", sentence: 0, text: "大江东去，浪淘尽，千古。" },
    { type: "partial", sentence: 0, text: "大江东去，浪淘尽，千古风流人物。" },
    { type: "partial", sentence: 1, text: "故垒西边" },
    { type: "partial", sentence: 1, text: "故垒西边，人道是。" },
    { type: "done", text: "大江东去，浪淘尽，千古风流人物。故垒西边，人道是。" },
  ]);
});

test("实时识别 rolling：旧版浏览器（没说认 partial）只收接得上的追加部分", async () => {
  const r = await rollingSetup(false);
  const { up } = r;
  up.msg({ type: "transcription.partial", revision: 1, text: "大江东去，浪淘尽" });
  up.msg({ type: "transcription.partial", revision: 2, text: "大江东去，浪淘尽，千古。" });
  up.msg({ type: "transcription.partial", revision: 3, text: "大江东去，浪淘尽，千古风流人物。" }); // 改了前面（去掉句号）：接不上，先不发
  r.client.msg({ type: "end" });
  await tick();
  up.msg({ type: "transcription.done", text: "大江东去，浪淘尽，千古风流人物。" });
  assert.deepEqual(r.client.json().slice(1), [
    { type: "delta", text: "大江东去，浪淘尽" },
    { type: "delta", text: "，千古。" },
    { type: "done", text: "大江东去，浪淘尽，千古风流人物。" },
  ]);
});

test("实时识别：认 partial 的浏览器遇到只会追加的识别服务，也按句收全文（分块处的毛病照样清理）", async () => {
  const { client: c, up, runTimers } = setup();
  c.msg({ type: "hello", partial: true });
  await tick();
  up.msg({ type: "session.created", id: "s" });
  assert.equal(up.json()[0].transcription_mode, undefined, "显式使用旧版协议时不发");
  runTimers();
  c.fire("message", { data: new Uint8Array([1, 0]) });
  await tick();
  for (const d of chars("卷起千。千堆雪。")) up.msg({ type: "transcription.delta", delta: d });
  c.msg({ type: "end" });
  await tick();
  up.msg({ type: "transcription.done", text: "卷起千。千堆雪。" });
  const got = c.json().slice(1);
  assert.deepEqual(got.at(-2), { type: "partial", sentence: 0, text: "卷起千堆雪。" });
  assert.deepEqual(got.at(-1), { type: "done", text: "卷起千堆雪。" });
  assert.ok(got.every((m: any) => m.type !== "delta"));
});

test("实时识别：SPEECH_REALTIME_MODE、去掉语言标记", () => {
  assert.equal(speechRealtimeMode(undefined), "auto");
  assert.equal(speechRealtimeMode(""), "auto");
  assert.equal(speechRealtimeMode(" Rolling "), "rolling");
  assert.equal(speechRealtimeMode("delta"), undefined);
  assert.equal(speechRealtimeMode("off"), undefined);
  assert.equal(stripTags("language Chinese<asr_text>你好language English<asr_text>hi", true), "你好hi");
  assert.equal(stripTags("你好language Chi", false), "你好");
  assert.equal(stripTags("你好language Chi", true), "你好language Chi");
});

/// 每次连接给一个新的假识别服务
function multiSetup(mode?: string) {
  resetStreamCache();
  const client = new FakeSocket();
  const ups: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; done: boolean }[] = [];
  const deps: StreamDeps = {
    target: async () => target,
    connect: async () => { const u = new FakeSocket(); ups.push(u); return { ws: u }; },
    setTimeout: (fn, ms) => { const t = { fn, ms, done: false }; timers.push(t); return t; },
    clearTimeout: (h) => { (h as { done: boolean }).done = true; },
    mode,
  };
  const start = () => relaySpeech(client, deps);
  const runTimers = () => { for (const t of timers.splice(0)) if (!t.done) { t.done = true; t.fn(); } };
  return { client, ups, runTimers, start, deps };
}

test("实时识别 rolling：识别服务没确认（超时）就重连、照旧版来，之后一阵子直接照旧版连", async () => {
  const m = multiSetup("rolling");
  m.start();
  m.client.fire("message", { data: new Uint8Array([1, 0]) });
  await tick();
  m.ups[0].msg({ type: "session.created", id: "s" });
  assert.equal(m.ups[0].json()[0].transcription_mode, "rolling");
  assert.equal(m.ups[0].json().length, 1, "确认前不送声音");
  m.runTimers(); // 等确认超时
  await tick();
  assert.ok(m.ups[0].closed);
  m.ups[1].msg({ type: "session.created", id: "s2" });
  assert.equal(m.ups[1].json()[0].transcription_mode, undefined, "重连时不带 transcription_mode");
  m.runTimers(); // 没被拒绝：开始
  assert.deepEqual(m.ups[1].json().slice(1), [
    { type: "input_audio_buffer.commit" },
    { type: "input_audio_buffer.append", audio: Buffer.from([1, 0]).toString("base64") },
  ], "之前的声音一点不丢");
  assert.deepEqual(m.client.json(), [{ type: "ready" }]);
  // 下一次听写：直接照旧版连
  const c2 = new FakeSocket();
  relaySpeech(c2, m.deps);
  await tick();
  m.ups[2].msg({ type: "session.created", id: "s3" });
  assert.equal(m.ups[2].json()[0].transcription_mode, undefined);
});

test("实时识别 rolling：确认时报错也重连照旧版", async () => {
  const m = multiSetup("rolling");
  m.start();
  await tick();
  m.ups[0].msg({ type: "session.created", id: "s" });
  m.ups[0].msg({ type: "error", error: "unknown field transcription_mode" });
  await tick();
  assert.equal(m.ups.length, 2);
  assert.ok(!m.client.closed);
});

test("实时识别：握手期间、换句时浏览器的 commit 按顺序排着，句子序号和浏览器发的 commit 一一对应", async () => {
  const m = multiSetup("rolling");
  m.start();
  m.client.msg({ type: "hello", partial: true });
  const audio = async (b: number) => { m.client.fire("message", { data: new Uint8Array([b, 0]) }); await tick(); };
  await audio(1);
  m.client.msg({ type: "commit" }); // 第 0 句说完（还在握手）
  await audio(2);
  m.client.msg({ type: "commit" }); // 第 1 句说完
  await audio(3);
  await tick();
  const up = m.ups[0];
  up.msg({ type: "session.created", id: "s" });
  up.msg({ type: "session.updated", transcription_mode: "rolling" });
  const b64 = (b: number) => Buffer.from([b, 0]).toString("base64");
  // 第 0 句送完就结束，等 done 时后面的排着
  assert.deepEqual(up.json().slice(1), [
    { type: "input_audio_buffer.commit" },
    { type: "input_audio_buffer.append", audio: b64(1) },
    { type: "input_audio_buffer.commit", final: true },
  ]);
  up.msg({ type: "transcription.partial", revision: 1, text: "第一句。" });
  up.msg({ type: "transcription.done", text: "第一句。" });
  assert.deepEqual(up.json().slice(4), [
    { type: "input_audio_buffer.commit" },
    { type: "input_audio_buffer.append", audio: b64(2) },
    { type: "input_audio_buffer.commit", final: true },
  ]);
  up.msg({ type: "transcription.partial", revision: 1, text: "第二句。" });
  up.msg({ type: "transcription.done", text: "第二句。" });
  up.msg({ type: "transcription.partial", revision: 1, text: "第三" });
  m.client.msg({ type: "commit" }); // 第 2 句说完
  m.client.msg({ type: "commit" }); // 第 3 句：没有声音（序号也要占上）
  await audio(4);
  await tick();
  up.msg({ type: "transcription.done", text: "第三句。" });
  up.msg({ type: "transcription.partial", revision: 1, text: "第五句" });
  m.client.msg({ type: "end" });
  await tick();
  up.msg({ type: "transcription.done", text: "第五句。" });
  const parts = m.client.json().filter((x: any) => x.type === "partial").map((x: any) => `${x.sentence}:${x.text}`);
  assert.deepEqual(parts, ["0:第一句。", "1:第二句。", "2:第三", "2:第三句。", "4:第五句", "4:第五句。"]);
  assert.deepEqual(m.client.json().at(-1), { type: "done", text: "第一句。第二句。第三句。第五句。" });
});

const createDecoder = opusFactory(new WebAssembly.Module(readFileSync(new URL("../node_modules/@evan/opus/wasm/opus.wasm", import.meta.url))));
// Opus 静音包，前 20 ms 扣除 104 个预读样本，尾包只取余下的 104 个样本。
const silence = [0, 3, 0xf8, 0xff, 0xfe];

test("实时识别 preview：Qwen3-ASR 自动协商，上游定分段，Opus 解码后发送 PCM16", async () => {
  const { client, up } = setup(undefined, undefined, 2000, speechRealtimeMode(undefined), createDecoder);
  client.msg({ type: "hello", partial: true });
  await tick();
  up.msg({ type: "session.created" });
  assert.deepEqual(up.json(), [{
    type: "session.update", model: target.model, language: target.language, prompt: target.prompt,
    transcription_mode: "preview", input_audio_format: "pcm16",
  }]);
  up.msg({ type: "session.updated", transcription_mode: "preview", chunk_duration_ms: 5000 });
  assert.deepEqual(client.json(), [{ type: "ready", opus: true, mode: "preview", chunkMs: 5000 }]);
  client.msg({ type: "opus" });
  client.fire("message", { data: Uint8Array.of(1, 64, ...silence, ...silence) });
  await tick();
  assert.equal(Buffer.from(up.json()[2].audio, "base64").length, 640);
  up.msg({ type: "transcription.delta", delta: "忽略" });
  up.msg({ type: "transcription.partial", revision: 1, text: "嗯。", stable_chars: 0 });
  up.msg({ type: "transcription.partial", revision: 2, text: "你好", stable_chars: 0 });
  up.msg({ type: "transcription.partial", revision: 3, text: "你好", stable_chars: 1 });
  up.msg({ type: "transcription.partial", revision: 1, text: "过时" });
  client.msg({ type: "commit" });
  client.fire("message", { data: Uint8Array.of(1, 64, ...silence, ...silence) });
  await tick();
  up.msg({ type: "transcription.done", text: "你好。" });
  client.msg({ type: "end" });
  await tick();
  // 很短的一句可能没有 partial，done 中的语气词也要保留。
  up.msg({ type: "transcription.done", text: "嗯。" });
  assert.deepEqual(client.json().slice(1), [
    { type: "partial", sentence: 0, text: "你好", revision: 2, stable_chars: 0, provisional: true },
    { type: "partial", sentence: 0, text: "你好", revision: 3, stable_chars: 1 },
    { type: "partial", sentence: 0, text: "你好。", revision: 4, stable_chars: 3, final: true },
    { type: "partial", sentence: 1, text: "嗯。", revision: 0, stable_chars: 2, final: true },
    { type: "done", text: "你好。嗯。" },
  ]);
});

test("实时识别 preview：稳定前缀按码点计，跨标签、纠错和硬切段后仍只允许改写尾部", async () => {
  const m = multiSetup("preview");
  m.deps.target = async () => ({ ...target, fixes: [{ wrong: "阿德", right: "Ardelva" }] });
  m.deps.utteranceBytes = 4;
  m.start();
  m.client.msg({ type: "hello", partial: true });
  await tick();
  const up = m.ups[0];
  up.msg({ type: "session.created" });
  up.msg({ type: "session.updated", transcription_mode: "preview" });
  m.client.fire("message", { data: new Uint8Array(6) });
  await tick();
  const tag = "language Chinese<asr_text>";
  const send = (revision: number, text: string, stable_chars: number) =>
    up.msg({ type: "transcription.partial", revision, text: tag + text, stable_chars: tag.length + stable_chars });
  send(1, "🌏阿德来了", 2);
  send(2, "🌏阿德来了", 3);
  send(3, "🌏阿德来了", 4);
  send(4, "🌏阿德变了", 5);
  send(3, "🌏阿德来过", 5);
  send(5, "🌏阿德来", 1);
  send(6, "🌏阿德来啦", 99);
  send(7, "🌏阿德来吧", 4.5);
  up.msg({ type: "transcription.done", text: "🌏阿德到。" });
  await tick();
  send(1, "下一段", 1);
  assert.deepEqual(m.client.json().slice(1).map(({ revision, text, stable_chars }) => [revision, text, stable_chars]), [
    [1, "🌏Ardelva来了", 1], [2, "🌏Ardelva来了", 8], [3, "🌏Ardelva来了", 9],
    [5, "🌏Ardelva来", 9], [6, "🌏Ardelva来啦", 9], [7, "🌏Ardelva来吧", 9],
    [8, "🌏Ardelva到。", 10], [9, "🌏Ardelva到。下一段", 11],
  ]);
});

test("实时识别 preview：只隐藏稳定句末后临时多出的句号，定稿可覆盖前缀", async () => {
  const { client, up } = setup(undefined, undefined, undefined, "preview");
  client.msg({ type: "hello", partial: true });
  await tick();
  up.msg({ type: "session.created" });
  up.msg({ type: "session.updated", transcription_mode: "preview" });
  up.msg({ type: "transcription.partial", revision: 1, text: "结束。", stable_chars: 3 });
  up.msg({ type: "transcription.partial", revision: 2, text: "结束。。", stable_chars: 3 });
  up.msg({ type: "transcription.partial", revision: 3, text: "结束。继续", stable_chars: 3 });
  up.msg({ type: "transcription.done", text: "结束，继续。" });
  assert.deepEqual(client.json().filter(x => x.type === "partial").map(x => x.text), ["结束。", "结束。继续", "结束，继续。"]);
});

test("实时识别 preview：不支持时恢复 rolling 分段，按模式缓存并且只回放一次", async () => {
  const m = multiSetup(speechRealtimeMode(" Preview "));
  m.deps.chunkMs = 2000;
  m.start();
  m.client.fire("message", { data: new Uint8Array([1, 0]) });
  m.client.msg({ type: "commit" });
  await tick();
  m.ups[0].msg({ type: "session.created" });
  assert.equal(m.ups[0].json()[0].transcription_mode, "preview");
  m.ups[0].msg({ type: "error", error: "unsupported mode" });
  await tick();
  assert.ok(m.ups[0].closed);
  m.ups[1].msg({ type: "session.created" });
  const update = m.ups[1].json()[0];
  assert.equal(update.transcription_mode, "rolling");
  assert.equal(update.chunk_duration_ms, 2000);
  assert.ok(!("input_audio_format" in update));
  m.ups[1].msg({ type: "session.updated", session: { transcription_mode: "rolling" } });
  assert.deepEqual(m.ups[1].json().slice(1), [
    { type: "input_audio_buffer.commit" },
    { type: "input_audio_buffer.append", audio: "AQA=" },
    { type: "input_audio_buffer.commit", final: true },
  ]);
  assert.deepEqual(m.client.json(), [{ type: "ready", mode: "rolling", chunkMs: 2000 }]);
  relaySpeech(new FakeSocket(), m.deps);
  await tick();
  m.ups[2].msg({ type: "session.created" });
  assert.deepEqual(m.ups[2].json(), [update]);
  m.runTimers();
  await tick();
  m.ups[3].msg({ type: "session.created" });
  assert.equal(m.ups[3].json()[0].transcription_mode, undefined);
  assert.equal(m.ups[3].json()[0].input_audio_format, undefined);
});

test("流式 Opus：每句独立裁预读和填充，连接之间不共用状态", () => {
  const a = createDecoder(), b = createDecoder();
  const packet = (count: number) => Uint8Array.of(count >> 8, count & 255, ...silence);
  try {
    assert.equal(a.decode(packet(216)).length, 432);
    assert.equal(a.decode(packet(320)).length, 640);
    assert.throws(() => b.decode(packet(320)), /truncated/);
    b.reset();
    assert.throws(() => b.decode(Uint8Array.of(6, 64, ...silence)), /size/);
    a.reset();
    assert.equal(a.decode(Uint8Array.of(1, 64, ...silence, ...silence)).length, 640);
    assert.throws(() => a.decode(Uint8Array.of(0, 1, 0, 10, 1)), /packet/);
    assert.throws(() => a.decode(Uint8Array.of(255, 255)), /size/);
  } finally { a.close(); b.close(); }
  assert.throws(() => a.decode(packet(216)));
});

test("流式 Opus：显式选择后服务器解码再转发，损坏的包不能作为 PCM 发送", async () => {
  const { client, up, runTimers } = setup(undefined, undefined, undefined, undefined, createDecoder);
  await tick();
  up.msg({ type: "session.created" });
  runTimers();
  assert.equal(client.json()[0].opus, true);
  client.msg({ type: "opus" });
  client.fire("message", { data: Uint8Array.of(1, 64, ...silence, ...silence) });
  client.msg({ type: "commit" });
  await tick();
  const out = up.json();
  assert.equal(Buffer.from(out.find(x => x.audio).audio, "base64").length, 640);
  assert.equal(out.at(-1).final, true);
  client.fire("message", { data: new Uint8Array([1, 2, 3]) });
  await tick();
  assert.deepEqual(client.json().at(-1), { type: "error", message: "opus" });
  assert.ok(client.closed && up.closed);
});

test("流式 Opus：旧客户端不选择时保持 PCM，禁止中途切换", async () => {
  const { client, up, runTimers } = setup(undefined, undefined, undefined, undefined, createDecoder);
  await tick();
  up.msg({ type: "session.created" });
  runTimers();
  const pcm = Uint8Array.of(0, 1, 2, 3);
  client.fire("message", { data: pcm });
  client.msg({ type: "opus" });
  await tick();
  assert.equal(up.json().find(x => x.audio).audio, Buffer.from(pcm).toString("base64"));
  assert.equal(client.json().at(-1).message, "opus");
});

test("ElevenLabs uses manual commit and accepts partial and committed transcripts",async()=>{
  resetStreamCache();
  const client=new FakeSocket(),up=new FakeSocket();
  relaySpeech(client,{target:async()=>({...target,protocol:"eleven"}),connect:async()=>({ws:up}),setTimeout:()=>1,clearTimeout:()=>{}});
  await tick();
  up.msg({message_type:"session_started"});
  client.fire("message",{data:new Uint8Array([1,0,2,0])});
  await tick();
  assert.deepEqual(up.json()[0],{message_type:"input_audio_chunk",sample_rate:16000,audio_base_64:"AQACAA==",commit:false});
  up.msg({message_type:"partial_transcript",text:"你好"});
  client.msg({type:"end"});
  await tick();
  assert.equal(up.json().at(-1).commit,true);
  up.msg({message_type:"committed_transcript",text:"你好世界"});
  assert.equal(client.json().at(-1).text,"你好世界");
});
