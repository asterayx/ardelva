import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { opusFactory } from "../src/opus";
import { relaySpeech, resetStreamCache, type SocketLike, type StreamDeps } from "../src/speech-stream";
import { API } from "../web/lib/api";
import {
  clearDictationDraft,
  DictationSession,
  loadDictationDraft,
  saveDictationDraft,
  type DictationOutput,
  type PcmSource,
} from "../web/lib/dictationSession";
import { isSpeechFixCandidate } from "../web/ui/notes/selectionBar";

class FakeSocket implements SocketLike {
  sent: unknown[] = [];
  closed = false;
  private listeners = new Map<string, ((e: any) => void)[]>();
  send(data: unknown) { this.sent.push(data); }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.listeners.get("close") ?? []) fn({});
  }
  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(data: unknown) {
    for (const fn of this.listeners.get("message") ?? []) fn({ data });
  }
  msg(obj: unknown) { this.emit(JSON.stringify(obj)); }
  json() {
    return this.sent.filter((x): x is string => typeof x === "string").map((x) => JSON.parse(x));
  }
}

const createRealDecoder = opusFactory(
  new WebAssembly.Module(readFileSync(new URL("../node_modules/@evan/opus/wasm/opus.wasm", import.meta.url)))
);

test("speech-stream Opus：支持可选 skip 协商，非法 skip 拒绝并报错", async () => {
  const receivedSkips: (number | undefined)[] = [];
  const runHandshake = async (msg: Record<string, unknown>) => {
    resetStreamCache();
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
    const deps: StreamDeps = {
      target: async () => ({ key: "k-opus", url: "ws://u", headers: new Headers(), model: "m", language: null, prompt: null }),
      connect: async () => ({ ws: upstream }),
      setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
      clearTimeout: (h: any) => { if (h) h.cleared = true; },
      createOpusDecoder: (skip) => {
        receivedSkips.push(skip);
        return createRealDecoder(skip);
      },
    };
    relaySpeech(client, deps);
    await new Promise((r) => setTimeout(r, 10));
    upstream.msg({ type: "session.created", id: "1" });
    // 只触发 400 ms settle 定时器让连接进入 streaming
    for (const t of [...timers]) if (!t.cleared && t.ms === 400) { t.cleared = true; t.fn(); }
    await new Promise((r) => setTimeout(r, 10));
    client.msg(msg);
    await new Promise((r) => setTimeout(r, 10));
    return client;
  };

  // 默认省略 skip -> 传递 undefined（opusFactory 默认 104）
  const c1 = await runHandshake({ type: "opus" });
  assert.equal(receivedSkips[0], undefined);
  assert.ok(!c1.json().some((m) => m.type === "error"));

  // 原生 AudioToolbox 协商自定义 skip = 0
  const c2 = await runHandshake({ type: "opus", skip: 0 });
  assert.equal(receivedSkips[1], 0);
  assert.ok(!c2.json().some((m) => m.type === "error"));

  // 非法 skip（负数、越界、小数、字符串）均拒绝
  for (const bad of [-1, 321, 12.5, "104"]) {
    const cBad = await runHandshake({ type: "opus", skip: bad });
    assert.deepEqual(cBad.json().at(-1), { type: "error", message: "opus" });
  }
});

test("DictationSession：实时尾句已 commit 且停顿后无新语音时跳过重复 HTTP 转写，并正确触发音量电平", async () => {
  let feedPcm: ((pcm: Int16Array) => void) | undefined;
  const source: PcmSource = {
    async start(onPcm) { feedPcm = onPcm; },
    stop() {},
  };

  let streamHandler: ((e: any) => void) | undefined;
  let commitSeen = false;
  const openStream = (onEvent: (e: any) => void) => {
    streamHandler = onEvent;
    return {
      send(data: ArrayBuffer | string) {
        if (typeof data === "string" && JSON.parse(data).type === "commit") {
          commitSeen = true;
        }
      },
      close() {},
    };
  };

  const origTranscribe = API.transcribe;
  const origTidy = API.tidyDictation;
  let transcribeCalls = 0;
  let tidyCalls = 0;
  API.transcribe = async () => { transcribeCalls++; return { text: "不应该调用整段接口" }; };
  API.tidyDictation = async (text) => { tidyCalls++; return { text }; };

  let finalText = "";
  const levels: number[] = [];
  let finished!: () => void;
  const done = new Promise<void>((r) => { finished = r; });

  const output: DictationOutput = {
    start() {},
    mark: () => ({ edited: false }),
    body: () => finalText,
    preview() {},
    append(text) { finalText += text; return text; },
    replace(text) { finalText = text; },
    finish() {},
  };

  const session = new DictationSession(output, () => {}, finished, {
    source,
    openStream,
    stream: true,
    livePreview: true,
    onLevel: (lvl) => levels.push(lvl),
  });

  try {
    await session.start();
    streamHandler!({ type: "ready" });
    // 送入 600 ms 有声 PCM（触发说话 + 音量上升，间隔 >80 ms 命中节流）
    const loud = new Int16Array(1600).fill(6000);
    for (let i = 0; i < 6; i++) {
      feedPcm!(loud);
      if (i === 2) await new Promise((r) => setTimeout(r, 90));
    }
    // 再送入 800 ms 静音，触发 VAD 500 ms 停顿切句 -> commit
    const silent = new Int16Array(1600).fill(0);
    for (let i = 0; i < 8; i++) feedPcm!(silent);
    assert.equal(commitSeen, true);

    // 服务端在 commit 之后返回该句最终 partial
    streamHandler!({ type: "partial", sentence: 0, text: "今天下午三点开会。" });

    // 停顿后点停止：应直接复用实时流定稿，跳过冗余 /speech/transcribe
    session.stop();
    await done;

    assert.equal(transcribeCalls, 0);
    assert.equal(tidyCalls, 1);
    assert.equal(finalText, "今天下午三点开会。");
    assert.ok(levels.some((l) => l > 0.2), "录音期间应产出非零音量电平");
    assert.equal(levels.at(-1), 0, "停止后音量电平应归零");
  } finally {
    session.cancel();
    API.transcribe = origTranscribe;
    API.tidyDictation = origTidy;
  }
});

test("听写草稿恢复：读写、过期清理与选中错词过滤规则", () => {
  const store = new Map<string, string>();
  const prevStorage = (globalThis as any).localStorage;
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  try {
    saveDictationDraft("chat", "长段听写内容", 1000);
    assert.deepEqual(loadDictationDraft("chat", 2000), { text: "长段听写内容", at: 1000 });
    // 超过 2 小时自动过期清理
    assert.equal(loadDictationDraft("chat", 1000 + 2 * 3600_000 + 1), null);
    saveDictationDraft("chat", "恢复测试", 5000);
    clearDictationDraft("chat");
    assert.equal(loadDictationDraft("chat", 6000), null);
  } finally {
    if (prevStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevStorage;
  }

  assert.equal(isSpeechFixCandidate("青蓝"), true);
  assert.equal(isSpeechFixCandidate("  Ardelva "), true);
  assert.equal(isSpeechFixCandidate(""), false);
  assert.equal(isSpeechFixCandidate("一二三四五六七八九十一二三四五六七八九十一"), false);
  assert.equal(isSpeechFixCandidate("第一行\n第二行"), false);
  assert.equal(isSpeechFixCandidate("**加粗**"), false);
  assert.equal(isSpeechFixCandidate("[[链接]]"), false);
});
