// 会议的实时字幕（设置里打开才有，默认关）：录音的同时把说话的部分送给实时识别（/api/speech/stream，和听写同一个接口），
// 显示最近说的一两句。只是给人看的：转写稿照旧以逐段识别为准（整段识别比实时准）。
// 说话检测和听写一样（vad.ts）：只送说话的部分，一句说完（静音 500 ms）发 commit；识别服务按句覆盖（partial）。
// 连接断了（识别服务重启、会议很长）隔几秒重连，连续失败几次就不再试；识别服务没有实时接口时安静地关掉。
import { SpeechTransport } from "./speechTransport";
import { Vad } from "./vad";
import { PcmCapture, openSpeechStream, streamWorthTrying, markStreamUnavailable, type OpenSpeechStream, type StreamEvent } from "./speechstream";

/// 显示最近几句
const SHOW = 2;
const MAX_RETRIES = 5;

export class CaptionSession {
  private vad = new Vad();
  private transport: SpeechTransport;
  private connected = false;
  private sentences = new Map<number, string>();
  /// 这个连接上已经发了几个 commit（第 n 句是第 n 个 commit 之前说的）
  private commits = 0;
  /// 换了连接后句号从 0 重新数：之前的句子挪到前面
  private base = 0;
  private stopped = false;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private onText: (text: string) => void, open: OpenSpeechStream = openSpeechStream) {
    this.transport = new SpeechTransport(open, e => this.onEvent(e), () => this.closed());
  }

  start() { this.connect(); }

  stop() {
    this.stopped = true;
    this.connected = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.transport.close();
  }

  private connect() {
    if (this.stopped) return;
    this.base = this.sentences.size ? Math.max(...this.sentences.keys()) + 1 : 0;
    this.commits = 0;
    this.vad = new Vad();
    this.connected = true;
    this.transport.open();
  }

  private closed() {
    if (!this.connected) return;
    this.connected = false;
    this.transport.close();
    if (++this.retries > MAX_RETRIES) { this.stop(); return; }
    this.retryTimer = setTimeout(() => this.connect(), 3000);
  }

  private onEvent(e: StreamEvent) {
    switch (e.type) {
      case "error": case "done": this.closed(); break;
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
    this.retries = 0;
    this.sentences.set(i, text.trim());
    // 只留最近几句
    const keys = [...this.sentences.keys()].sort((a, b) => a - b);
    for (const k of keys.slice(0, Math.max(0, keys.length - 8))) this.sentences.delete(k);
    this.onText(keys.slice(-SHOW).map((k) => this.sentences.get(k) ?? "").filter(Boolean).join(" "));
  }

  push(pcm: Int16Array) {
    if (!this.connected) return;
    for (const e of this.vad.push(pcm)) {
      if (e.type === "audio") this.transport.send(e.pcm.slice().buffer);
      else { this.transport.send(JSON.stringify({ type: "commit" })); this.commits++; }
    }
  }
}

export class LiveCaptions extends CaptionSession {
  private cap?: PcmCapture;

  constructor(private ctx: AudioContext, private stream: MediaStream, onText: (text: string) => void) {
    super(onText);
  }

  override start() {
    if (!streamWorthTrying()) return;
    this.cap = new PcmCapture(this.ctx, this.stream, pcm => this.push(pcm));
    super.start();
  }

  override stop() {
    this.cap?.stop();
    this.cap = undefined;
    super.stop();
  }
}
