// 会议的实时字幕（灰字）：和灵感听写同一个引擎（lib/dictationSession.ts）——有实时识别接口时用它出灰字，没有或者断了改成
// 反复整段识别还没定稿的声音；每 15–30 秒在停顿处把灰字转成黑字，出错按听写的规则重试、提示。
// 和听写不同的是：声音来自会议录音（不另开麦克风）；文字只显示在录音条上、不写进笔记，所以不整理、停止时不等最后一段；
// 定稿时不再整段识别（commitPreview）——转写稿由服务器逐段识别，这里再识别一遍是重复的，识别量和灵感听写一样。
// 转写稿照旧由服务器逐段转写（录音先存下来再传，锁屏、断网、关掉网页都不丢），字幕只是边录边看。
import { DictationSession, type DictationOutput, type PcmSource } from "./dictationSession";
import { joiner } from "./dictationRevision";
import { PcmCapture, type OpenSpeechStream } from "./speechstream";

/// 录音条上显示的字幕：text 是定稿的最近几句（黑字），live 是还在说的（灰字）
export interface Caption { text: string; live: string }

/// 定稿的字最多留这么多（录音条只显示一两行）
const KEEP = 120;

export class CaptionSession {
  private session: DictationSession;
  private feed: ((pcm: Int16Array) => void) | null = null;
  private body = "";
  private live = "";
  private stopped = false;

  /// onError：识别出错（给用户看的话，同一个错一次会议只报一次）
  constructor(private onText: (c: Caption) => void, onError: (msg: string) => void = () => undefined, open?: OpenSpeechStream) {
    const source: PcmSource = {
      start: async (onPcm) => { this.feed = onPcm; },
      stop: () => { this.feed = null; },
    };
    const output: DictationOutput = {
      start: () => undefined,
      // 当成「用户改过」：不在录音期间分批整理，也不在最后整段替换
      mark: () => (this.stopped ? null : { edited: true }),
      body: () => this.body,
      preview: (live) => { this.live = live; this.emit(); },
      append: (text) => {
        const add = joiner(this.body, text) + text;
        this.body = (this.body + add).slice(-KEEP);
        this.emit();
        return add;
      },
      replace: () => undefined,
      finish: () => undefined,
    };
    this.session = new DictationSession(output, onError, () => undefined, { source, livePreview: true, commitPreview: true, ...(open ? { openStream: open } : {}) });
  }

  start() { void this.session.start().catch(() => undefined); }

  /// 停止：不等最后一段（转写稿由服务器出），字幕清空
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.session.cancel();
    this.body = this.live = "";
    this.onText({ text: "", live: "" });
  }

  push(pcm: Int16Array) { this.feed?.(pcm); }

  private emit() {
    if (!this.stopped) this.onText({ text: this.body, live: this.live });
  }
}

/// 网页录会议时：从录音的 MediaStream 旁听
export class LiveCaptions extends CaptionSession {
  private cap?: PcmCapture;

  constructor(private ctx: AudioContext, private stream: MediaStream, onText: (c: Caption) => void, onError?: (msg: string) => void) {
    super(onText, onError);
  }

  override start() {
    this.cap = new PcmCapture(this.ctx, this.stream, pcm => this.push(pcm));
    super.start();
  }

  override stop() {
    this.cap?.stop();
    this.cap = undefined;
    super.stop();
  }
}
