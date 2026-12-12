import { test } from "node:test";
import assert from "node:assert/strict";
import { Vad, type VadEvent } from "../web/lib/vad";

const RATE = 16000;
/// ms 毫秒的声音：loud 是 440 Hz 正弦（振幅 amp），否则是很小的噪声
function tone(ms: number, amp: number): Int16Array {
  const n = Math.round(RATE * ms / 1000);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(amp * Math.sin(2 * Math.PI * 440 * i / RATE)) + ((i * 7919) % 41) - 20;
  return pcm;
}
const silence = (ms: number) => tone(ms, 0);
const speech = (ms: number) => tone(ms, 6000);

/// 按 100 ms 一块喂进去，收集事件
function feed(vad: Vad, pcm: Int16Array): VadEvent[] {
  const out: VadEvent[] = [];
  for (let i = 0; i < pcm.length; i += 1600) out.push(...vad.push(pcm.subarray(i, i + 1600)));
  return out;
}
const audioMs = (events: VadEvent[]) => events.reduce((s, e) => s + (e.type === "audio" ? e.pcm.length : 0), 0) / RATE * 1000;

test("VAD：静音不送；开始说话时补上前面约 300 ms", () => {
  const vad = new Vad();
  assert.deepEqual(feed(vad, silence(1000)), []);
  const ev = feed(vad, speech(400));
  assert.ok(vad.inSpeech);
  assert.ok(ev.every((e) => e.type === "audio"));
  // 400 ms 说话 + 前置 300 ms 左右（多出两帧开始判定）
  const ms = audioMs(ev);
  assert.ok(ms >= 680 && ms <= 760, `送了 ${ms} ms`);
});

test("VAD：连续静音 500 ms 算一句说完，之后不再送", () => {
  const vad = new Vad();
  feed(vad, silence(500));
  feed(vad, speech(800));
  const ev = feed(vad, silence(1000));
  const end = ev.findIndex((e) => e.type === "end");
  assert.ok(end >= 0, "没有结束");
  assert.ok(!vad.inSpeech);
  // 结束前送的是 500 ms 的静音尾巴，之后不再送
  assert.ok(Math.abs(audioMs(ev.slice(0, end)) - 500) <= 20, `尾巴 ${audioMs(ev.slice(0, end))} ms`);
  assert.deepEqual(ev.slice(end + 1), []);
});

test("VAD：句中短停顿（不到 500 ms）不算结束", () => {
  const vad = new Vad();
  feed(vad, silence(300));
  feed(vad, speech(600));
  const ev = [...feed(vad, silence(300)), ...feed(vad, speech(600))];
  assert.ok(ev.every((e) => e.type === "audio"));
  assert.ok(vad.inSpeech);
});

test("VAD：一下咔哒声（不到 40 ms）不算开始说话；第二句照样能开始", () => {
  const vad = new Vad();
  feed(vad, silence(500));
  assert.deepEqual(vad.push(tone(20, 8000)), []);
  feed(vad, silence(200));
  assert.ok(!vad.inSpeech);
  feed(vad, speech(500));
  feed(vad, silence(700));
  assert.ok(!vad.inSpeech);
  const again = feed(vad, speech(300));
  assert.ok(vad.inSpeech && audioMs(again) > 300);
});

test("VAD：一开口就说话（前面没有静音）也能马上判断出来", () => {
  const vad = new Vad();
  const ev = feed(vad, speech(300));
  assert.ok(vad.inSpeech);
  assert.ok(audioMs(ev) >= 280);
});

test("VAD：环境一直有噪声时，十几秒后不再当成说话", () => {
  const vad = new Vad();
  feed(vad, tone(15000, 600));
  feed(vad, tone(1000, 600));
  assert.ok(!vad.inSpeech, "一直当成说话");
  feed(vad, speech(300));
  assert.ok(vad.inSpeech, "噪声里说话没有判断出来");
});
