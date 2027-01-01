import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanSpeechNoise, isRepetitionHallucination, isSpeechNoise } from "../src/speech-noise";
import { isPermanentUnavailable, relaySpeech, resetStreamCache, type SocketLike, type StreamTarget } from "../src/speech-stream";
import { hintPrompt, resetSpeechPromptCache, speechStreamTarget, transcribe, type AssistDeps } from "../src/assist";
import { Downsampler } from "../web/lib/speechstream";
import type { ServiceConfig, UserConfig } from "../src/types";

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
const tick = () => new Promise((r) => setTimeout(r, 0));

test("speech-noise：拦截中英日静音套话与异常 N-gram 复读，保留正常短口语强调", () => {
  for (const noise of [
    "",
    "   。。。  ",
    "谢谢观看。",
    "字幕由某志愿者提供",
    "Thanks for watching!",
    "ご視聴ありがとうございました",
    "的的的的的的的的的的",
    "谢谢谢谢谢谢谢谢谢谢谢谢",
    "嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯",
  ]) {
    assert.equal(isSpeechNoise(noise), true, `应拦截噪声：${noise}`);
    assert.equal(cleanSpeechNoise(noise), "");
  }
  assert.equal(isRepetitionHallucination("好的好的好的好的好的好的"), true);
  for (const real of ["好好好", "对对对", "哈哈哈，这个方案不错", "请帮我总结今天的会议纪要"]) {
    assert.equal(isSpeechNoise(real), false, `不应误杀正常话语：${real}`);
    assert.equal(cleanSpeechNoise(real), real);
  }
});

test("ElevenLabs 实时短句：未先收到 partial_transcript 直接返回 committed_transcript 不丢字", async () => {
  resetStreamCache();
  const client = new FakeSocket();
  const up = new FakeSocket();
  const target: StreamTarget = {
    protocol: "eleven",
    key: "eleven-short",
    url: "https://api.elevenlabs.io/v1/speech-to-text/realtime",
    headers: new Headers(),
    model: "scribe_v3_live",
    language: "zh",
    prompt: null,
  };
  relaySpeech(client, {
    target: async () => target,
    connect: async () => ({ ws: up }),
    setTimeout: () => 1,
    clearTimeout: () => undefined,
  });
  await tick();
  up.msg({ message_type: "session_started" });
  client.fire("message", { data: new Uint8Array([1, 0, 2, 0]) });
  client.msg({ type: "end" });
  await tick();
  // 没有 partial_transcript，直接收到 committed_transcript
  up.msg({ message_type: "committed_transcript", text: "好的" });
  const msgs = client.json();
  assert.equal(msgs.at(-1)?.type, "done");
  assert.equal(msgs.at(-1)?.text, "好的");
});

test("speech-stream：瞬时超时/502 不记入 10 分钟 unavailable 缓存，永久 404 才缓存", async () => {
  assert.equal(isPermanentUnavailable("timeout"), false);
  assert.equal(isPermanentUnavailable("closed"), false);
  assert.equal(isPermanentUnavailable("HTTP 502 Bad Gateway"), false);
  assert.equal(isPermanentUnavailable("HTTP 429 Too Many Requests"), false);
  assert.equal(isPermanentUnavailable("HTTP 404"), true);
  assert.equal(isPermanentUnavailable("session.created"), true);

  resetStreamCache();
  const target: StreamTarget = {
    key: "transient-key",
    url: "https://asr.example/v1/realtime",
    headers: new Headers(),
    model: "Qwen3-ASR-1.7B",
    language: "zh",
    prompt: null,
  };
  let attempts = 0;
  const c1 = new FakeSocket();
  relaySpeech(c1, {
    target: async () => target,
    connect: async () => { attempts++; return { error: "HTTP 502" }; },
    setTimeout: () => 1,
    clearTimeout: () => undefined,
  });
  await tick();
  assert.deepEqual(c1.json(), [{ type: "unavailable", reason: "HTTP 502", transient: true }]);
  assert.equal(attempts, 1);

  // 下一次连接不应命中缓存，继续尝试连接上游
  const c2 = new FakeSocket();
  const up2 = new FakeSocket();
  relaySpeech(c2, {
    target: async () => target,
    connect: async () => { attempts++; return { ws: up2 }; },
    setTimeout: () => 1,
    clearTimeout: () => undefined,
  });
  await tick();
  assert.equal(attempts, 2);
});

test("hintPrompt：支持跨段上文续接（中英文及无热词仅上文场景）", () => {
  assert.equal(hintPrompt([], "zh", "我们刚才讨论了 Cohere 模型的部署"), "上文：我们刚才讨论了 Cohere 模型的部署");
  assert.equal(hintPrompt(["Ardelva"], "zh", "下一项议程是"), "以下对话中可能出现这些词：Ardelva。 上文：下一项议程是");
  assert.equal(hintPrompt(["Ardelva"], "en", "Next agenda item"), "The following terms may come up in this conversation: Ardelva. Previous transcript: Next agenda item");
  assert.equal(hintPrompt([], "zh", "   "), null);
});

test("transcribe：自建 vLLM Cohere 拒绝 prompt 时自动去掉重试并记住；无关 400 不污染缓存；ElevenLabs 保留 extraHeaders 与模型名", async () => {
  resetSpeechPromptCache();
  const origFetch = globalThis.fetch;
  const seenPrompts: (string | null)[] = [];
  const seenHeaders: Record<string, string | null>[] = [];
  try {
    const vllmService: ServiceConfig = {
      id: "svc-cohere",
      name: "vLLM Cohere",
      kind: "openaiTranscription",
      baseURL: "https://asr.example/v1",
      model: "CohereLabs/cohere-transcribe-2.0",
      language: "zh",
      extraHeaders: "X-Custom-Auth: custom-1",
    };
    const makeDeps = (svc: ServiceConfig, secretVal = "sk-1"): AssistDeps => ({
      config: () => ({
        providers: [],
        selectedProviderID: null,
        services: [svc],
        selectedServices: { speech: svc.id },
        settings: {},
      } as unknown as UserConfig),
      secret: async () => secretVal,
      readBlob: async () => null,
      speechHints: () => ["Ardelva"],
      speechFixes: () => [],
      lang: () => "zh",
    });

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const form = init?.body as FormData;
      const p = form?.get("prompt");
      seenPrompts.push(typeof p === "string" ? p : null);
      const h = new Headers(init?.headers);
      seenHeaders.push({ custom: h.get("x-custom-auth"), xi: h.get("xi-api-key") });
      if (p) {
        return new Response(JSON.stringify({ error: { message: "Extra inputs are not permitted: prompt" } }), { status: 422, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ text: "测试识别结果" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const audio = new Uint8Array([1, 2, 3, 4]);
    const text1 = await transcribe(makeDeps(vllmService), audio, "audio/wav", null, new AbortController().signal, "上一段话");
    assert.equal(text1, "测试识别结果");
    assert.equal(seenPrompts.length, 2);
    assert.ok(seenPrompts[0]?.includes("Ardelva") && seenPrompts[0]?.includes("上一段话"));
    assert.equal(seenPrompts[1], null);

    // 第二次调用直接跳过 prompt，一次请求完成
    const text2 = await transcribe(makeDeps(vllmService), audio, "audio/wav", null, new AbortController().signal, "第二段上文");
    assert.equal(text2, "测试识别结果");
    assert.equal(seenPrompts.length, 3);
    assert.equal(seenPrompts[2], null);

    // 无关 400（如音频格式错误）不得降级重试，也不污染 prompt 缓存
    const badAudioSvc: ServiceConfig = { ...vllmService, id: "svc-vllm-2", model: "Qwen/Qwen3-ASR" };
    let badAudioCalls = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      badAudioCalls++;
      const form = init?.body as FormData;
      const p = form?.get("prompt");
      seenPrompts.push(typeof p === "string" ? p : null);
      if (badAudioCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "audio format not supported" } }), { status: 400, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ text: "恢复成功" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    await assert.rejects(() => transcribe(makeDeps(badAudioSvc), audio, "audio/wav", null, new AbortController().signal, "上文"));
    assert.equal(badAudioCalls, 1, "无关 400 不应去掉 prompt 重试");
    const recovered = await transcribe(makeDeps(badAudioSvc), audio, "audio/wav", null, new AbortController().signal, "上文");
    assert.equal(recovered, "恢复成功");
    assert.ok(seenPrompts[seenPrompts.length - 1]?.includes("上文"), "无关 400 后下一次调用仍应保留 prompt");

    // 恢复主 mock 测 ElevenLabs
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenHeaders.push({ custom: h.get("x-custom-auth"), xi: h.get("xi-api-key") });
      return new Response(JSON.stringify({ text: "测试识别结果" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    // ElevenLabs 整段与实时均保留 extraHeaders，且缓存键随 key 变更失效
    const elevenSvc: ServiceConfig = {
      id: "svc-eleven",
      name: "ElevenLabs",
      kind: "openaiTranscription",
      baseURL: "https://api.elevenlabs.io/v1",
      model: "scribe_v3_live_custom",
      extraHeaders: "X-Custom-Auth: eleven-extra",
    };
    seenHeaders.length = 0;
    const text3 = await transcribe(makeDeps(elevenSvc, "key-a"), audio, "audio/wav", null, new AbortController().signal);
    assert.equal(text3, "测试识别结果");
    assert.deepEqual(seenHeaders[0], { custom: "eleven-extra", xi: "key-a" });

    const targetA = await speechStreamTarget(makeDeps(elevenSvc, "key-a"), null);
    const targetB = await speechStreamTarget(makeDeps(elevenSvc, "key-b"), null);
    assert.equal(targetA.headers.get("x-custom-auth"), "eleven-extra");
    assert.equal(targetA.headers.get("xi-api-key"), "key-a");
    assert.equal(targetA.model, "scribe_v3_live_custom");
    assert.notEqual(targetA.key, targetB.key, "修改 API Key 后缓存键必须变化");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Downsampler：48 kHz → 16 kHz 抗混叠滤波保留 1 kHz 语音频段并显著衰减 14 kHz 帯外高频", () => {
  const inRate = 48000;
  const n = inRate / 2; // 0.5 秒
  const rmsOf = (pcm: Int16Array) => {
    // 跳过滤波器最初的瞬态启动段
    const start = Math.min(200, Math.floor(pcm.length / 4));
    let sum = 0;
    for (let i = start; i < pcm.length; i++) sum += pcm[i] * pcm[i];
    return Math.sqrt(sum / Math.max(1, pcm.length - start));
  };
  const makeSine = (freq: number) => {
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / inRate);
    return f;
  };
  const passBand = new Downsampler(inRate).push(makeSine(1000));
  const stopBand = new Downsampler(inRate).push(makeSine(14000));
  assert.ok(Math.abs(passBand.length - 8000) <= 2, `期望约 8000 样本，实际 ${passBand.length}`);
  const passRms = rmsOf(passBand);
  const stopRms = rmsOf(stopBand);
  assert.ok(passRms > 10000, `1 kHz 语音频段应保持高电平，实际 RMS=${passRms}`);
  assert.ok(stopRms < passRms * 0.28, `14 kHz 带外高频应被显著衰减，pass=${passRms}, stop=${stopRms}`);

  // 16 kHz 直通路径
  const directIn = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const directOut = new Downsampler(16000).push(directIn);
  assert.equal(directOut.length, 5);
  assert.equal(directOut[3], 32767);
  assert.equal(directOut[4], -32768);
});
