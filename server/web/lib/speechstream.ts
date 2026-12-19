// 实时语音识别的浏览器一侧：麦克风 → 16 kHz 单声道 PCM16 → WebSocket /api/speech/stream（服务器转发给识别服务，见 server/src/speech-stream.ts）。
// 识别服务没有实时接口时服务器回 unavailable，调用方改用整段识别；这个结果在页面里记 10 分钟。
import { auth } from "./api";
import { encodeOggOpus } from "./oggopus";

export const STREAM_RATE = 16000;
const UNAVAILABLE_TTL = 10 * 60_000;
let unavailableUntil = 0;

/// 能不能先试实时识别：网页（http/https，App 内置网页没有服务器）、10 分钟内没有被告知「没有实时接口」
export function streamWorthTrying(): boolean {
  return typeof WebSocket !== "undefined" && /^https?:$/.test(location.protocol) && Date.now() >= unavailableUntil;
}

export function markStreamUnavailable() { unavailableUntil = Date.now() + UNAVAILABLE_TTL; }
/// 最近试过、识别服务没有实时接口（App 里经 App 转发时也看这个）
export function streamRecentlyUnavailable(): boolean { return Date.now() < unavailableUntil; }

/// 抽样到 16 kHz（每个输出样本取对应输入的平均值），转成 16 位整数
export class Downsampler {
  private acc = 0;
  private n = 0;
  private t = 0;
  private readonly ratio: number;
  constructor(inputRate: number) { this.ratio = Math.max(1, inputRate / STREAM_RATE); }
  push(input: Float32Array): Int16Array {
    const out = new Int16Array(Math.ceil(input.length / this.ratio) + 1);
    let k = 0;
    for (let i = 0; i < input.length; i++) {
      this.acc += input[i];
      this.n++;
      if (++this.t >= this.ratio) {
        this.t -= this.ratio;
        const s = Math.max(-1, Math.min(1, this.acc / this.n));
        out[k++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        this.acc = 0;
        this.n = 0;
      }
    }
    return out.slice(0, k);
  }
}

/// 16 kHz PCM16 → WAV
export function pcmWav(chunks: Int16Array[]): Blob {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const buf = new ArrayBuffer(44 + total * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + total * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, STREAM_RATE, true); v.setUint32(28, STREAM_RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, total * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) v.setInt16(o, c[i], true);
  return new Blob([buf], { type: "audio/wav" });
}

/// 从麦克风取 PCM（ScriptProcessor：各浏览器都支持，不需要单独的脚本文件）
export class PcmCapture {
  private node: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  constructor(ctx: AudioContext, stream: MediaStream, onPcm: (pcm: Int16Array) => void) {
    const down = new Downsampler(ctx.sampleRate);
    this.source = ctx.createMediaStreamSource(stream);
    this.node = ctx.createScriptProcessor(4096, 1, 1);
    this.node.onaudioprocess = (e) => {
      const pcm = down.push(e.inputBuffer.getChannelData(0));
      if (pcm.length) onPcm(pcm);
    };
    this.source.connect(this.node);
    // 要接到输出才会运行；输出缓冲区是静音
    this.node.connect(ctx.destination);
  }
  stop() {
    if (this.node) this.node.onaudioprocess = null;
    try { this.source?.disconnect(); this.node?.disconnect(); } catch { /* 忽略 */ }
    this.node = null;
    this.source = null;
  }
}

export type StreamEvent =
  | { type: "ready"; opus?: boolean; chunkMs?: number; mode?: string }
  | { type: "delta"; text: string }
  /// 第 sentence 句（从 0 数）现在的全文：覆盖显示（识别服务会回头改字、改标点）。开头发了 hello {partial:true} 才有
  | { type: "partial"; sentence: number; text: string; revision?: number; stable_chars?: number; final?: boolean; provisional?: boolean }
  | { type: "done"; text: string }
  | { type: "error"; message: string }
  /// disabled：用户在识别服务里关掉了实时识别（不记成没有实时接口，打开后马上就用）
  | { type: "unavailable"; reason: string; disabled?: boolean };

/// 实时识别的连接：浏览器里就是 WebSocket；App 里网页连不了服务器，由 App 转发（server/web/embed/editor.tsx）。
/// readyState 和 WebSocket 一样：0 连接中、1 已连上、2/3 关了。onmessage / onclose 置空后不再回调
export interface SpeechSocket {
  readonly readyState: number;
  send(data: ArrayBuffer | string): void;
  close(): void;
  onopen: ((ev?: any) => unknown) | null;
  onmessage: ((ev: any) => unknown) | null;
  onclose: ((ev?: any) => unknown) | null;
}

export type OpenSpeechStream = (onEvent: (e: StreamEvent) => void, onClose: () => void) => SpeechSocket;

export function openSpeechStream(onEvent: (e: StreamEvent) => void, onClose: () => void): SpeechSocket {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const token = auth.socketQuery();
  const ws = new WebSocket(`${proto}://${location.host}/api/speech/stream?${token}`);
  ws.binaryType = "arraybuffer";
  ws.onmessage = (e) => {
    if (typeof e.data !== "string") return;
    try { onEvent(JSON.parse(e.data) as StreamEvent); } catch { /* 忽略 */ }
  };
  ws.onclose = () => onClose();
  return ws;
}

/// 正文和会议分段使用同样的 16 kHz 音频格式。WebCodecs 不可用或中途失败时保留 WAV。
export async function speechAudio(parts: Int16Array[]): Promise<Blob> {
  return await encodeOggOpus(parts, STREAM_RATE).catch(() => null) ?? pcmWav(parts);
}
