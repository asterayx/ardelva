// 网页语音输入：浏览器录音 → 转成 16 kHz 单声道 WAV → 服务器识别（POST /api/speech/transcribe）。
// 各浏览器录出的格式不同（Chrome webm/opus、Safari mp4），不是每个识别服务都收 webm，
// 所以统一在浏览器里转成 WAV：哪家服务都认，16 kHz 单声道一分钟不到 2 MB。
import { API } from "./api";
import { t } from "./i18n";

/// 最长录音时间，到时自动停止
export const MAX_RECORD_SECONDS = 5 * 60;
const SAMPLE_RATE = 16_000;

export function voiceSupported(): boolean {
  return typeof window !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
}

export class Recorder {
  private rec: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private done: Promise<Blob> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /// 录音因为超时自动停止时调用
  onAutoStop: (() => void) | null = null;

  async start(): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      const name = (e as DOMException)?.name;
      if (name === "NotAllowedError" || name === "SecurityError") throw new Error(t("没有麦克风权限：请在浏览器地址栏旁允许本网站使用麦克风"));
      if (name === "NotFoundError") throw new Error(t("没有找到麦克风"));
      throw new Error(window.isSecureContext ? t("无法打开麦克风") : t("无法打开麦克风（需要 HTTPS 访问）"));
    }
    this.chunks = [];
    const rec = new MediaRecorder(this.stream);
    this.rec = rec;
    this.done = new Promise((ok) => {
      rec.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
      rec.onstop = () => ok(new Blob(this.chunks, { type: rec.mimeType || "audio/webm" }));
    });
    rec.start(1000);
    this.timer = setTimeout(() => this.onAutoStop?.(), MAX_RECORD_SECONDS * 1000);
  }

  /// 停止并返回原始录音
  async stop(): Promise<Blob> {
    if (this.timer) clearTimeout(this.timer);
    if (this.rec && this.rec.state !== "inactive") this.rec.stop();
    const blob = this.done ? await this.done : new Blob();
    this.release();
    return blob;
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.rec && this.rec.state !== "inactive") { this.rec.onstop = null; this.rec.stop(); }
    this.release();
  }

  private release() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.rec = null;
  }
}

/// 录音 → 16 kHz 单声道 16 位 WAV
export async function toWav(blob: Blob): Promise<Blob> {
  return (await toWavWithLevel(blob)).wav;
}

/// 同上，另外给出最响的 50 毫秒的音量（均方根，0–1），用来跳过整段静音
export async function toWavWithLevel(blob: Blob): Promise<{ wav: Blob; peak: number; seconds: number }> {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    void ctx.close();
  }
  const frames = Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE));
  const off = new OfflineAudioContext(1, frames, SAMPLE_RATE);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination); // 多声道自动混成单声道
  src.start();
  const pcm = (await off.startRendering()).getChannelData(0);

  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + pcm.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SAMPLE_RATE, true); v.setUint32(28, SAMPLE_RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  let peak = 0;
  const win = SAMPLE_RATE / 20;
  for (let i = 0; i < pcm.length; i += win) {
    let sum = 0;
    const end = Math.min(pcm.length, i + win);
    for (let j = i; j < end; j++) sum += pcm[j] * pcm[j];
    peak = Math.max(peak, Math.sqrt(sum / Math.max(1, end - i)));
  }
  return { wav: new Blob([buf], { type: "audio/wav" }), peak, seconds: pcm.length / SAMPLE_RATE };
}

/// 识别一段录音，返回文字（服务器用账号设置里当前的语音识别服务和热词）
export async function transcribe(blob: Blob): Promise<string> {
  let audio = blob;
  try { audio = await toWav(blob); } catch { /* 解码不了就原样上传，交给服务端 */ }
  return (await API.transcribe(audio)).text.trim();
}
