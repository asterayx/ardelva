// 会议的实时字幕（设置里打开才有，默认关）：录音的同时把说话的部分送给实时识别（/api/speech/stream，和听写同一个接口），
// 显示最近说的一两句。只是给人看的：转写稿照旧以逐段识别为准（整段识别比实时准）。
// 说话检测和听写一样（vad.ts）：只送说话的部分，一句说完（静音 500 ms）发 commit；识别服务按句覆盖（partial）。
// 连接断了（识别服务重启、会议很长）隔几秒重连，连续失败几次就不再试；识别服务没有实时接口时安静地关掉。
import { Vad } from "./vad";
import { PcmCapture, openSpeechStream, streamWorthTrying, markStreamUnavailable, type SpeechSocket, type StreamEvent } from "./speechstream";

/// 显示最近几句
const SHOW = 2;
const MAX_RETRIES = 5;

export class LiveCaptions {
  private cap: PcmCapture | null = null;
  private vad = new Vad();
  private ws: SpeechSocket | null = null;
  private sentences = new Map<number, string>();
  /// 这个连接上已经发了几个 commit（第 n 句是第 n 个 commit 之前说的）
  private commits = 0;
  /// 换了连接后句号从 0 重新数：之前的句子挪到前面
  private base = 0;
  private stopped = false;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private ctx: AudioContext, private stream: MediaStream, private onText: (text: string) => void) {}

  start() {
    if (!streamWorthTrying()) return;
    this.cap = new PcmCapture(this.ctx, this.stream, (pcm) => this.push(pcm));
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.cap?.stop();
    this.cap = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onmessage = null;
      ws.onclose = null;
      try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "end" })); ws.close(); } catch { /* 已经断了 */ }
    }
  }

  private connect() {
    if (this.stopped) return;
    this.base = this.sentences.size ? Math.max(...this.sentences.keys()) + 1 : 0;
    this.commits = 0;
    const ws = openSpeechStream((e) => this.onEvent(e), () => this.closed(ws));
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", partial: true }));
    this.ws = ws;
  }

  private closed(ws: SpeechSocket) {
    if (this.ws !== ws || this.stopped) return;
    this.ws = null;
    if (++this.retries > MAX_RETRIES) return;
    this.retryTimer = setTimeout(() => this.connect(), 3000);
  }

  private onEvent(e: StreamEvent) {
    switch (e.type) {
      case "ready": this.retries = 0; break;
      case "partial": this.set(this.base + e.sentence, e.text); break;
      // 旧服务器只发追加的文字：接在当前这句后面
      case "delta": this.set(this.base + this.commits, (this.sentences.get(this.base + this.commits) ?? "") + e.text); break;
      case "unavailable":
        if (!e.disabled) markStreamUnavailable();
        this.stop();
        this.onText("");
        break;
    }
  }

  private set(i: number, text: string) {
    this.sentences.set(i, text.trim());
    // 只留最近几句
    const keys = [...this.sentences.keys()].sort((a, b) => a - b);
    for (const k of keys.slice(0, Math.max(0, keys.length - 8))) this.sentences.delete(k);
    this.onText(keys.slice(-SHOW).map((k) => this.sentences.get(k) ?? "").filter(Boolean).join(" "));
  }

  private push(pcm: Int16Array) {
    const ws = this.ws;
    for (const e of this.vad.push(pcm)) {
      if (!ws || ws.readyState !== 1) continue;
      if (e.type === "audio") ws.send(e.pcm.slice().buffer);
      else { ws.send(JSON.stringify({ type: "commit" })); this.commits++; }
    }
  }
}
