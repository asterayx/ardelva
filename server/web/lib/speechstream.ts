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

/// 优先使用 16 kHz 原生采样率让浏览器内置多相重采样器工作；不支持时回退默认采样率并由抗混叠 Downsampler 处理。
export function createSpeechAudioContext(): AudioContext {
  try {
    return new AudioContext({ sampleRate: STREAM_RATE });
  } catch {
    return new AudioContext();
  }
}

/// 抽样到 16 kHz 并转成 16 位整数：输入采样率高于 16 kHz 时先过二阶 Butterworth 抗混叠低通滤波（截止 7.2 kHz）再线性插值降采样，
/// 避免高频混叠进 0–8 kHz 语音频段影响擦音/塞擦音识别。
export class Downsampler {
  private readonly ratio: number;
  private readonly needFilter: boolean;
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private z1 = 0;
  private z2 = 0;
  private prev = 0;
  private hasPrev = false;
  private phase = 0;

  constructor(inputRate: number) {
    this.ratio = Math.max(1, inputRate / STREAM_RATE);
    this.needFilter = inputRate > STREAM_RATE * 1.01;
    if (this.needFilter) {
      const fc = Math.min(STREAM_RATE * 0.45, inputRate * 0.45);
      const w0 = (2 * Math.PI * fc) / inputRate;
      const cos = Math.cos(w0);
      const alpha = Math.sin(w0) / Math.SQRT2;
      const a0 = 1 + alpha;
      this.b0 = ((1 - cos) / 2) / a0;
      this.b1 = (1 - cos) / a0;
      this.b2 = this.b0;
      this.a1 = (-2 * cos) / a0;
      this.a2 = (1 - alpha) / a0;
    } else {
      this.b0 = 1;
      this.b1 = this.b2 = this.a1 = this.a2 = 0;
    }
  }

  push(input: Float32Array): Int16Array {
    if (!input.length) return new Int16Array(0);
    if (!this.needFilter) {
      const out = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]));
        out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      }
      return out;
    }
    const out = new Int16Array(Math.ceil(input.length / this.ratio) + 2);
    let k = 0;
    for (let i = 0; i < input.length; i++) {
      const x = input[i];
      const y = this.b0 * x + this.z1;
      this.z1 = this.b1 * x - this.a1 * y + this.z2;
      this.z2 = this.b2 * x - this.a2 * y;
      if (!this.hasPrev) {
        this.prev = y;
        this.hasPrev = true;
        this.phase = 0;
        const s = Math.max(-1, Math.min(1, y));
        out[k++] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
        this.phase += this.ratio;
        continue;
      }
      while (this.phase <= 1) {
        const interp = this.prev + (y - this.prev) * this.phase;
        const s = Math.max(-1, Math.min(1, interp));
        out[k++] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
        this.phase += this.ratio;
      }
      this.phase -= 1;
      this.prev = y;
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

const WORKLET_NAME = "ardelva-pcm-capture";
const WORKLET_SOURCE = `
class ArdelvaPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.target = Math.max(128, Math.round(sampleRate * 0.02));
    this.buf = new Float32Array(this.target);
    this.pos = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || !ch.length) return true;
    let i = 0;
    while (i < ch.length) {
      const take = Math.min(this.target - this.pos, ch.length - i);
      this.buf.set(ch.subarray(i, i + take), this.pos);
      this.pos += take;
      i += take;
      if (this.pos >= this.target) {
        const out = this.buf;
        this.port.postMessage(out, [out.buffer]);
        this.buf = new Float32Array(this.target);
        this.pos = 0;
      }
    }
    return true;
  }
}
registerProcessor("${WORKLET_NAME}", ArdelvaPcmProcessor);
`;
const workletModules = new WeakMap<AudioContext, Promise<boolean>>();

function ensureWorklet(ctx: AudioContext): Promise<boolean> {
  const cached = workletModules.get(ctx);
  if (cached) return cached;
  if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined" || typeof Blob === "undefined" || typeof URL?.createObjectURL !== "function") {
    const no = Promise.resolve(false);
    workletModules.set(ctx, no);
    return no;
  }
  const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
  const p = ctx.audioWorklet.addModule(url).then(() => true, () => false).finally(() => URL.revokeObjectURL(url));
  workletModules.set(ctx, p);
  return p;
}

/// 从麦克风取 PCM：优先使用独立音频线程的 AudioWorkletNode（约 20 ms 帧、不阻塞主线程渲染），
/// 不支持或受限环境自动回退 ScriptProcessorNode。
export class PcmCapture {
  private worklet: AudioWorkletNode | null = null;
  private legacy: ScriptProcessorNode | null = null;
  private mute: GainNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private stopped = false;

  constructor(private ctx: AudioContext, stream: MediaStream, private onPcm: (pcm: Int16Array) => void) {
    const down = new Downsampler(ctx.sampleRate);
    this.source = ctx.createMediaStreamSource(stream);
    if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      void ensureWorklet(ctx).then((ok) => {
        if (this.stopped || !this.source) return;
        if (!ok) { this.attachLegacy(down); return; }
        try {
          const node = new AudioWorkletNode(this.ctx, WORKLET_NAME, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
          node.port.onmessage = (e: MessageEvent<Float32Array>) => {
            if (this.stopped || !(e.data instanceof Float32Array)) return;
            const pcm = down.push(e.data);
            if (pcm.length) this.onPcm(pcm);
          };
          const mute = this.ctx.createGain();
          mute.gain.value = 0;
          this.source.connect(node);
          node.connect(mute);
          mute.connect(this.ctx.destination);
          this.worklet = node;
          this.mute = mute;
        } catch {
          this.attachLegacy(down);
        }
      });
    } else {
      this.attachLegacy(down);
    }
  }

  private attachLegacy(down: Downsampler) {
    if (this.stopped || !this.source) return;
    const size = this.ctx.sampleRate <= STREAM_RATE * 1.1 ? 1024 : 2048;
    const node = this.ctx.createScriptProcessor(size, 1, 1);
    node.onaudioprocess = (e) => {
      if (this.stopped) return;
      const pcm = down.push(e.inputBuffer.getChannelData(0));
      if (pcm.length) this.onPcm(pcm);
    };
    this.source.connect(node);
    // 要接到输出才会运行；输出缓冲区是静音
    node.connect(this.ctx.destination);
    this.legacy = node;
  }

  stop() {
    this.stopped = true;
    if (this.worklet) this.worklet.port.onmessage = null;
    if (this.legacy) this.legacy.onaudioprocess = null;
    try { this.source?.disconnect(); this.worklet?.disconnect(); this.legacy?.disconnect(); this.mute?.disconnect(); } catch { /* 忽略 */ }
    this.worklet = null;
    this.legacy = null;
    this.mute = null;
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
  /// disabled：用户在识别服务里关掉了实时识别；transient：瞬时超时/5xx（不记成永久没有实时接口）
  | { type: "unavailable"; reason: string; disabled?: boolean; transient?: boolean };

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
