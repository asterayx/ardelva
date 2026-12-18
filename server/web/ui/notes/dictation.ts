// 听写：从光标处开始，边说边显示灰字（预览，不写进原文），隔一阵把新说的写成正文，停止时识别完最后一段、整理一遍。
//
// 声音来源是 16 kHz 单声道 PCM（PcmSource）：网页用浏览器的麦克风（micSource），App 由原生录音后交给内置网页（embed/editor.tsx）。
//
// 送去识别的声音编成 Ogg Opus（lib/oggopus.ts，浏览器不支持时用 WAV）。
// 正文（POST /api/speech/transcribe，设置里选的识别服务）按 15–30 秒一段识别：
// - 上次写正文后说了 15 秒以上、刚说完一句（说话检测停顿 500 ms）就把这段识别出来接在这次听写的正文后面；
//   一直没停顿，到 30 秒在最近 2 秒最安静的一刻切，免得把一个字切成两半，同时让实时接口在这里结束一句；
// - 停止时只识别最后还没写进正文的那段（正在识别的那段不等，同时开始），长听写在录音期间分段整理，停止时补完末段
//   （POST /api/speech/tidy：去口头语、改识别错误和切段处的错字、标点、分段），替换掉这次听写写进去的正文。
//   不再把全部录音重新识别一遍：识别服务慢时（30 秒的声音要识别 20 多秒）停止后要等很久，而且越长越慢。
//   替换时只换有出入的部分，换上的字有一道从左往右扫过的高亮。
//   听写期间改过这段正文的，停止时不整段替换（免得冲掉修改），只把最后没写进去的部分接上。
// 灰字：
// - 识别服务有实时接口（vLLM 部署的 Qwen3-ASR 等，见 server/src/speech-stream.ts）时，声音同时一路送过去，实时接口的文字就是灰字；
//   只送说话的部分，一句说完（静音 500 ms）马上让它识别完这一句，不用等攒够一个分块（lib/vad.ts）。
//   识别服务能回头修正时（rolling 模式）服务器按句发最新全文（partial），灰字整句覆盖；不能时只追加（delta）。
//   已经写进正文的部分按文字对齐去掉（lib/livealign.ts）。实时接口断了只是灰字改用下面的回显。
//   实时接口要攒够一段声音才出第一批字（vLLM 的 Qwen3-ASR 是 5 秒一段），出字之前灰字先用下面的回显，不空着。
// - 没有实时接口时，把还没写进正文的声音反复送去整段识别（同时只有一个请求，回来了再发下一个，至少隔 1.2 秒），结果作为灰字。
// 不用浏览器自带的语音识别：Chrome 的会把声音发给 Google，数据要留在用户自己选的服务里。
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { t } from "../../lib/i18n";
import { API, APIError } from "../../lib/api";
import { DictationRevision, joiner, joinSentences } from "../../lib/dictationRevision";
import { cutPreview, extendPreview, joinPreview, liveTail, previewBehind, resumePreview, trimAligned } from "../../lib/livealign";
import { Vad } from "../../lib/vad";
import { StreamOpus } from "../../lib/streamOpus";
import { encodeOggOpus } from "../../lib/oggopus";
import { PcmCapture, STREAM_RATE, markStreamUnavailable, openSpeechStream, pcmWav, streamRecentlyUnavailable, streamWorthTrying,
  type OpenSpeechStream, type SpeechSocket, type StreamEvent } from "../../lib/speechstream";

/// 隔多久把新说的写成正文
const LONG = STREAM_RATE * 45;
// rolling 常规每 2 秒出字。错过一次更新后允许 HTTP 追赶。
const STALL_MS = 3500;
// 从按下停止开始计时。尾段转写必须等完，长录音整理只用剩余时间。
const FINAL_TIDY_MS = 1500;
const REFRESH_MS = 30_000;
/// 写正文的切点：在最后这么长里找最安静的一刻
const CUT_SEARCH = STREAM_RATE * 2;
/// 停止时整段识别，一次最多送这么长（识别服务一般限 25 MB），再长在安静处分块
const MAX_CHUNK = STREAM_RATE * 300;
/// 回显：两次识别至少隔这么久
const INTERIM_EVERY_MS = 1200;
/// 音量（均方根）高于这个算在说话
const VOICE_LEVEL = 0.015;
/// 整段最响处低于这个（约 -46 dB）不识别
const SILENCE = 0.005;
/// 识别出错时（网关 502、网络断了一下这类一会儿就好的）隔这么久再试
const RETRY_MS = [1000, 3000];
/// 实时接口这么久还没答应（连不上、转发的 App 没回话）：灰字改用整段识别回显
const PROBE_MS = 10_000;

/// 声音来源：开始后不断给 16 kHz 单声道 PCM16
export interface PcmSource {
  /// 打不开时抛出给用户看的错误
  start(onPcm: (pcm: Int16Array) => void): Promise<void>;
  stop(): void;
}

/// 一会儿可能就好的错：网络断了（不是 APIError）、服务器或网关 5xx、超时、限流
function transient(e: unknown): boolean {
  return !(e instanceof APIError) || e.status >= 500 || e.status === 408 || e.status === 429;
}

/// 浏览器的麦克风
export function micSource(): PcmSource {
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let capture: PcmCapture | null = null;
  const stop = () => {
    capture?.stop();
    capture = null;
    stream?.getTracks().forEach((x) => x.stop());
    stream = null;
    void ctx?.close().catch(() => undefined);
    ctx = null;
  };
  return {
    async start(onPcm) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (e) {
        const name = (e as DOMException)?.name;
        throw new Error(name === "NotAllowedError" || name === "SecurityError" ? t("没有麦克风权限：请在浏览器地址栏旁允许本网站使用麦克风")
          : name === "NotFoundError" ? t("没有找到麦克风") : t("无法打开麦克风"));
      }
      try {
        ctx = new AudioContext();
        capture = new PcmCapture(ctx, stream, onPcm);
      } catch {
        stop();
        throw new Error(t("无法打开麦克风"));
      }
    },
    stop,
  };
}

/// 一块声音的音量（均方根）
function rms(pcm: Int16Array): number {
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / Math.max(1, pcm.length)) / 32768;
}

/// 最响的 50 毫秒的音量
function peak(parts: Int16Array[]): number {
  const win = STREAM_RATE / 20;
  let best = 0, sum = 0, n = 0;
  for (const p of parts) {
    for (let i = 0; i < p.length; i++) {
      sum += p[i] * p[i];
      if (++n === win) { best = Math.max(best, sum / n); sum = 0; n = 0; }
    }
  }
  if (n) best = Math.max(best, sum / n);
  return Math.sqrt(best) / 32768;
}

/// 这次听写写进去的正文 [from, pos)、灰字和状态显示在 pos；edited：用户改过这段正文
interface Mark { from: number; pos: number; status: string; text: string; edited: boolean }

const setMark = StateEffect.define<Mark | null>({ map: (v, m) => (v ? { ...v, from: m.mapPos(v.from, -1), pos: m.mapPos(v.pos) } : v) });

class MarkWidget extends WidgetType {
  constructor(readonly status: string, readonly text: string) { super(); }
  eq(o: MarkWidget) { return o.status === this.status && o.text === this.text; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-dictating";
    const x = document.createElement("span");
    x.className = "cm-dictating-text";
    const st = document.createElement("span");
    st.className = "cm-dictating-status";
    s.append(x, st);
    this.updateDOM(s);
    return s;
  }
  // 计时、灰字更新时沿用同一对节点，避免反复移除整个占位。
  updateDOM(dom: HTMLElement) {
    const [text, status] = dom.children;
    if (text.textContent !== this.text) text.textContent = this.text;
    if (status.textContent !== this.status) status.textContent = this.status;
    return true;
  }
  ignoreEvent() { return true; }
}

const markField = StateField.define<Mark | null>({
  create: () => null,
  update(v, tr) {
    if (v && tr.docChanged) {
      // 别人（用户）改到了这次听写写进去的正文里
      let edited = v.edited;
      const { from, pos } = v;
      if (!tr.isUserEvent("input.dictate")) tr.changes.iterChangedRanges((a, b) => { if (a < pos && b > from) edited = true; });
      v = { ...v, from: tr.changes.mapPos(v.from, -1), pos: tr.changes.mapPos(v.pos, -1), edited };
    }
    for (const e of tr.effects) if (e.is(setMark)) v = e.value;
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v): DecorationSet =>
    v ? Decoration.set([Decoration.widget({ widget: new MarkWidget(v.status, v.text), side: -1 }).range(v.pos)]) : Decoration.none),
});

/// 刚换上的正文：一道从左往右扫过的高亮（CSS 动画），过一会儿去掉
const setFlash = StateEffect.define<{ from: number; to: number } | null>();
const flashMark = Decoration.mark({ class: "cm-dictate-new" });
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(d, tr) {
    d = d.map(tr.changes);
    for (const e of tr.effects) if (e.is(setFlash)) d = e.value && e.value.to > e.value.from ? Decoration.set([flashMark.range(e.value.from, e.value.to)]) : Decoration.none;
    return d;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const dictationField: Extension = [markField, flashField];
export const isDictating = (view: EditorView) => !!view.state.field(markField, false);

/// 新旧两版前后一样的部分不动，只换中间
function diffRange(a: string, b: string): { start: number; endA: number; endB: number } {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  return { start, endA, endB };
}

export type DictationService = Pick<typeof API, "transcribe" | "tidyDictation">;
export interface DictationOptions {
  /// Scoped services cannot use the personal speech socket, including via the native relay.
  service?: DictationService;
  /// 声音来源（默认浏览器麦克风）
  source?: PcmSource;
  /// 先试实时识别（默认：网页里试，见 streamWorthTrying）
  stream?: boolean;
  /// 实时识别的连接（App 里由 App 转发；默认浏览器的 WebSocket）。给了就默认先试实时识别
  openStream?: OpenSpeechStream;
  /// 隔多久写一次正文（测试用，默认 30 秒）
  refreshMs?: number;
  /// 点了停止（录音停了，还在识别最后一段、整理）：按钮马上变成灰色、不能点，等结束（onEnd）再恢复
  onStopped?: () => void;
}

export class Dictation {
  private source: PcmSource;
  private service: DictationService;
  private revision = new DictationRevision(async text => (await this.service.tidyDictation(text)).text);
  private reconnectAt = 0;
  private retryDelay = 1000;
  private lastPreview = 0;
  private stallPreview = "";
  // 对应当前回显的音频终点。只在 HTTP 返回的预览仍显示时用它裁剪下一次上传。
  private previewTo = 0;
  private lastResync = 0;
  private lastPartialAt = 0;
  private tryStream: boolean;
  private refreshMs: number;
  private loop: ReturnType<typeof setInterval> | null = null;
  /// 全部录音（[起点样本, 数据]）和一共多少样本
  private audio: [number, Int16Array][] = [];
  private samples = 0;
  /// 已经写成正文的声音到哪（样本）
  private written = 0;
  private writing: Promise<void> | null = null;
  /// 正在定时写正文的那段识别到哪（样本）
  private writingTo = 0;
  private writingPreview?: string;
  private lastWrite = 0;
  // 按正文切点隔离回显请求。上一段阻塞时仍能预览新段，整场最多两个在途。
  private interims = new Set<{ from: number; to: number; sent: number }>();
  private lastInterim = 0;
  /// 上一次回显识别用了多久：识别服务慢时回显跟着放慢
  private interimTook = 0;
  private voicedSince = false;
  /// 定时写正文连续失败了几次（失败的那段下次一起识别，一次失败不提示）
  private writeFails = 0;
  /// 已经提示过的错误（同一个错误一次听写只提示一次）
  private shownErrors = new Set<string>();
  private stopped = false;
  private ended = false;
  private startedAt = 0;
  private tidying = false;
  /// 灰字从哪来。probe：正在连实时接口；stream：实时接口；segments：整段识别回显
  private mode: "probe" | "stream" | "segments" = "segments";
  private ws: SpeechSocket | null = null;
  /// 实时接口已经答应了（还没出字时灰字仍用回显）
  private streamReady = false;
  private opus?: StreamOpus;
  private disableOpus = false;
  private openStream: OpenSpeechStream;
  private outbox: (ArrayBuffer | string)[] = [];
  /// 说话检测：实时接口只送说话的部分，一句说完（静音 500 ms）就让它马上识别完这一句（见 lib/vad.ts）
  private vad = new Vad({ rate: STREAM_RATE });
  /// 对齐用：实时接口给的文字、已经写进正文的文字（前面对齐过的会去掉）；灰字
  private rt = "";
  private fin = "";
  private live = "";
  /// 实时接口按句给的全文（partial，覆盖显示）；从第几句起还没写进正文
  private byPartial = false;
  private sentences: string[] = [];
  private grayFrom = 0;
  private carry = "";
  /// 发给实时接口的 commit 数（一句说完）；最近一次说完一句在哪（样本位置）、那时的 commit 数
  private commits = 0;
  // 每个自然停顿对应的下一句在录音中的起点；强制切分不复用。
  private sentenceStarts: number[] = [];
  private lastEnd = 0;
  private endCommits = 0;
  /// 回显的灰字是哪段声音的（写了正文以后作废）
  private liveGen = 0;

  constructor(private view: EditorView, private onError: (msg: string) => void, private onEnd: () => void, opts: DictationOptions = {}) {
    this.source = opts.source ?? micSource();
    this.openStream = opts.openStream ?? openSpeechStream;
    this.service = opts.service ?? API;
    this.tryStream = !opts.service && (opts.stream ?? (opts.openStream ? !streamRecentlyUnavailable() : streamWorthTrying()));
    this.refreshMs = opts.refreshMs ?? REFRESH_MS;
    this.onStopped = opts.onStopped;
  }

  private onStopped?: () => void;

  get active() { return !this.stopped; }

  async start() {
    if (this.tryStream) this.mode = "probe";
    try {
      await this.source.start((pcm) => this.onPcm(pcm));
    } catch (e) {
      this.stopped = true;
      this.ended = true;
      throw e;
    }
    this.lastPreview = this.startedAt = this.lastWrite = Date.now();
    const pos = this.view.state.selection.main.head;
    this.view.dispatch({ effects: setMark.of({ from: pos, pos, status: this.status(), text: "", edited: false }) });
    if (this.tryStream) this.probeStream();
    this.loop = setInterval(() => this.tick(), 100);
  }

  /// 结束：最后没写进去的识别完接上，整理后替换
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.halt();
    this.onStopped?.();
    // 实时识别马上关掉，不和最后一段的识别、整理抢识别服务。已经出来的灰字留着：最后一段识别不了时用来补上
    // （只差最后不到一段、还没出字的那一点）
    this.dropSocket();
    this.refresh();
    void this.wrapUp().finally(() => this.finish());
  }

  /// 取消：丢掉还没写进去的
  cancel() {
    this.stopped = true;
    this.halt();
    this.finish();
  }

  private halt() {
    this.source.stop();
    if (this.loop) clearInterval(this.loop);
    this.loop = null;
  }

  private finish() {
    if (this.ended) return;
    this.ended = true;
    this.dropSocket();
    if (this.view.dom.isConnected && this.view.state.field(markField, false)) this.view.dispatch({ effects: setMark.of(null) });
    this.onEnd();
  }

  private mark(): Mark | null {
    return this.view.dom.isConnected ? this.view.state.field(markField, false) ?? null : null;
  }

  private status(): string {
    if (this.tidying) return t("正在整理…");
    if (this.stopped) return t("正在识别…");
    const s = Math.floor((Date.now() - this.startedAt) / 1000);
    return t("听写中 {time}…", { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` });
  }

  /// 更新占位：灰字 + 状态
  private refresh() {
    const m = this.mark();
    if (!m) return;
    const status = this.status();
    // 黑字（已写进正文）和灰字接得上：英文之间留一个空格
    const text = this.live && joiner(this.view.state.sliceDoc(Math.max(0, m.pos - 1), m.pos), this.live) + this.live;
    if (m.text === text && m.status === status) return;
    this.view.dispatch({ effects: setMark.of({ ...m, status, text }) });
  }

  private setLive(text: string, correction = false) {
    // 两路识别可能有同音字。切换时等新预览追上已显示的长度，写正文时另行裁剪。
    if (!correction && text && previewBehind(this.live, text)) return;
    if (text === this.live) return;
    this.liveGen++;
    this.previewTo = 0;
    this.live = text;
    this.lastPreview = Date.now();
    this.refresh();
  }

  private onPcm(pcm: Int16Array) {
    if (this.ended || !pcm.length) return;
    if (rms(pcm) > VOICE_LEVEL) this.voicedSince = true;
    this.audio.push([this.samples, pcm]);
    this.samples += pcm.length;
    this.feedStream(pcm, this.samples);
  }

  private feedStream(pcm: Int16Array, end: number) {
    // 灰字用的实时接口：只送说话的部分（开头补上前面 300 ms），一句说完告诉它马上识别完（commit）。
    // 说完的地方也是写正文的好切点（见 nextCut）
    for (const e of this.vad.push(pcm)) {
      if (e.type === "end") {
        this.lastEnd = end;
        if (this.mode !== "segments") {
          this.commitStream();
          this.sentenceStarts[this.commits] = end;
        }
        this.endCommits = this.commits;
      } else if (this.mode !== "segments") this.sendStream(e.pcm.slice().buffer as ArrayBuffer);
    }
  }

  /// 告诉实时接口一句说完了（句子按发出的 commit 数，和服务器发来的 partial 的序号对应）
  private commitStream() {
    this.commits++;
    this.sendStream(JSON.stringify({ type: "commit" }));
  }

  private sendStream(data: ArrayBuffer | string) {
    const ws = this.ws;
    if (!ws || !this.streamReady || ws.readyState === 0) this.outbox.push(data);
    else if (ws.readyState === 1) {
      if (this.opus) this.opus.push(data);
      else ws.send(data);
    }
  }

  private tick() {
    const now = Date.now();
    if (!this.stopped && !this.ended && this.samples >= LONG && this.mark()?.edited === false) this.revision.prepareBatch();
    // 写入完成后再重建句号和 VAD 状态，避免旧连接的 commit 计数跨到新连接。
    if (!this.stopped && !this.writing && this.reconnectAt && now >= this.reconnectAt && this.samples - this.written <= LONG) {
      this.reconnectAt = 0;
      this.commits = this.endCommits = this.grayFrom = this.lastEnd = 0;
      this.byPartial = false;
      this.sentences = [];
      this.sentenceStarts = [];
      this.carry = "";
      this.fin = this.rt = "";
      this.vad = new Vad({ rate: STREAM_RATE });
      this.probeStream();
      let end = this.written;
      for (const pcm of this.slice(this.written, this.samples)) {
        end += pcm.length;
        this.feedStream(pcm, end);
      }
    }
    const cut = !this.stopped && !this.writing ? this.nextCut(now) : null;
    if (cut) this.writing = this.writeNew(cut.to, cut.commits).finally(() => { this.writing = null; });
    if (!this.stopped && this.voicedSince && this.interimDue(now) && this.samples - this.written >= STREAM_RATE / 2) {
      void this.interim();
    }
    if (now % 1000 < 100) this.refresh();
  }

  private report(msg: string) {
    if (this.shownErrors.has(msg)) return;
    this.shownErrors.add(msg);
    this.onError(msg);
  }

  // MARK: 录音

  /// [from, to) 这段声音
  private slice(from: number, to: number): Int16Array[] {
    const out: Int16Array[] = [];
    for (const [start, pcm] of this.audio) {
      const end = start + pcm.length;
      if (end <= from || start >= to) continue;
      out.push(pcm.subarray(Math.max(0, from - start), Math.min(pcm.length, to - start)));
    }
    return out;
  }

  /// to 之前 CUT_SEARCH 里最安静的 50 毫秒的结尾（不早于 from）
  private quietCut(from: number, to: number): number {
    const lo = Math.max(from, to - CUT_SEARCH);
    const win = STREAM_RATE / 20;
    if (to - lo < win * 2) return to;
    let best = to, bestLevel = Infinity, sum = 0, n = 0, pos = lo;
    for (const part of this.slice(lo, to)) {
      for (let i = 0; i < part.length; i++) {
        sum += part[i] * part[i];
        pos++;
        if (++n === win) {
          if (sum <= bestLevel) { bestLevel = sum; best = pos; }
          sum = 0; n = 0;
        }
      }
    }
    return best;
  }

  /// 识别一段声音（全是安静的不送）。retry：临时的错误隔一会儿再试
  private async recognize(from: number, to: number, retry = false): Promise<string> {
    const parts = this.slice(from, to);
    if (peak(parts) < SILENCE) return "";
    // Ogg Opus 比 WAV 小十几倍，识别服务收得快得多；浏览器编不了时送 WAV
    const audio = (await encodeOggOpus(parts, STREAM_RATE)) ?? pcmWav(parts);
    for (let i = 0; ; i++) {
      try {
        return (await this.service.transcribe(audio)).text.trim();
      } catch (e) {
        if (!retry || i >= RETRY_MS.length || !transient(e)) throw e;
        await new Promise((r) => setTimeout(r, RETRY_MS[i]));
      }
    }
  }

  private transcribeError(e: unknown) {
    // 409：选中的识别服务只在设备上识别（Apple 系统识别），或者还没配置
    this.report(this.service === API && e instanceof APIError && e.status === 409
      ? t("{error}。听写需要服务器端的识别服务，请在 设置 > 外部服务 > 语音识别 里选一个", { error: e.message })
      : e instanceof Error ? e.message : String(e));
  }

  // MARK: 正文

  /// 该写正文了吗，写到哪：上次写正文后说了一半时间（15 秒）以上、刚说完一句（停顿 500 ms）就写到那里；
  /// 一直没停顿，到了时间（30 秒）在最近 2 秒最安静的地方切，同时让实时接口在这里结束一句（灰字和正文按同样的句子对应）。
  /// commits：写到的地方之前，实时接口那边说完了几句（正文写好后这几句的灰字不再显示）
  private nextCut(now: number): { to: number; commits: number } | null {
    const rate = STREAM_RATE / 1000;
    const since = now - this.lastWrite;
    if (this.lastEnd > this.written && this.lastEnd - this.written >= this.refreshMs / 2 * rate && since >= this.refreshMs / 2) {
      return { to: this.lastEnd, commits: this.endCommits };
    }
    if (since < this.refreshMs) return null;
    const from = this.written;
    // 前几次失败了的声音这次一起识别，太长时先识别前面一块
    const to = this.samples - from > MAX_CHUNK ? this.quietCut(from, from + MAX_CHUNK) : this.quietCut(from, this.samples);
    if (this.mode !== "segments" && this.vad.inSpeech) this.commitStream();
    return { to, commits: this.commits };
  }

  /// 把 [written, to) 识别出来接在正文后面
  private async writeNew(to: number, commits: number) {
    this.lastWrite = Date.now();
    const from = this.written;
    if (to <= from) return;
    this.writingTo = to;
    this.writingPreview = undefined;
    const splitSpeech = to < this.samples && to !== this.lastEnd && this.samples - to <= CUT_SEARCH;
    let text: string;
    try {
      text = await this.recognize(from, to);
    } catch (e) {
      // 临时的错（网络断了一下）先不提示，下次连同这段一起识别；连着两次或者不是临时的才提示
      if (!transient(e) || ++this.writeFails >= 2) this.transcribeError(e);
      return;
    }
    this.writeFails = 0;
    // 停止后也照样接上（wrapUp 等着它，接着识别后面的）；取消了就不要
    if (this.ended) return;
    this.written = to;
    // commit 对应发送时刻，quietCut 最多早两秒。切点之后的字仍属于灰字。
    this.carry = splitSpeech && this.byPartial && this.mode === "stream"
      ? cutPreview(text, joinSentences(this.sentences.slice(this.grayFrom, commits))) : "";
    this.grayFrom = Math.max(this.grayFrom, commits);
    // 正文返回前，补字可能已覆盖切点以后的录音。沿用 delta 的文字对齐，
    // 去掉定稿部分，不能把仍在说的尾句一起清空。
    const preview = this.writingPreview && this.writingPreview === this.live
      ? liveTail(text, this.writingPreview) : "";
    this.append(text);
    if (preview && !previewBehind(this.live, preview)) {
      this.setLive(preview);
      this.stallPreview = preview;
    }
    // 收到的句子即使落后于正文也说明连接还在追赶。重新握手可能超时，
    // 只在仍有整句积压、连续两个补字窗口没有 partial 时才从正文切点重连。
    const now = Date.now();
    if (!this.stopped && this.mode === "stream" && this.byPartial && commits > this.sentences.length &&
        now - this.lastPartialAt >= 2 * STALL_MS && now - this.lastResync >= 30000) {
      this.lastResync = now;
      this.fallback();
    }
  }

  /// 高亮动画放完后去掉（免得重绘时又扫一遍）
  private clearFlashLater() {
    setTimeout(() => { if (this.view.dom.isConnected) this.view.dispatch({ effects: setFlash.of(null) }); }, 1300);
  }

  /// 接在这次听写的正文后面
  private append(text: string) {
    const m = this.mark();
    if (!m || !text) { this.afterWrite(); return; }
    const v = this.view;
    const insert = joiner(v.state.sliceDoc(Math.max(0, m.pos - 1), m.pos), text) + text;
    this.revision.add(text);
    this.fin += insert;
    const sel = v.state.selection.main;
    const follow = sel.empty && sel.head === m.pos;
    v.dispatch({
      changes: { from: m.pos, insert },
      ...(follow ? { selection: { anchor: m.pos + insert.length } } : {}),
      effects: [setMark.of({ ...m, pos: m.pos + insert.length, text: this.stopped && this.written === this.samples ? "" : m.text }), setFlash.of({ from: m.pos, to: m.pos + insert.length })],
      userEvent: "input.dictate",
      scrollIntoView: follow,
    });
    this.clearFlashLater();
    this.afterWrite();
  }

  /// 写了正文：回显的灰字作废，实时接口的灰字去掉写进去的部分
  private afterWrite() {
    if (this.written === this.samples) this.carry = "";
    this.liveGen++;
    this.previewTo = 0;
    this.live = this.stallPreview = "";
    this.voicedSince = this.samples > this.written;
    // 停止时最后一段没有对应的 commit。已写完就不能再从旧 partial 恢复灰字。
    if (this.mode === "stream" && (!this.stopped || this.written < this.samples)) this.updateLive();
    this.refresh();
  }

  /// 停止：把最后没写进正文的识别出来接上，再把这次听写的正文整理后替换；用户改过正文时只接上，不整理
  private async wrapUp() {
    const tidyUntil = this.samples >= LONG ? Date.now() + FINAL_TIDY_MS : undefined;
    // 正在定时写正文的那段不等：后面那段同时开始识别（识别服务慢时省一大截时间）
    const tailFrom = this.writing ? this.writingTo : this.written;
    const early = !this.mark()?.edited && tailFrom < this.samples && this.samples - tailFrom <= MAX_CHUNK
      ? this.recognize(tailFrom, this.samples, true).then((text) => ({ text }), (error: unknown) => ({ error }))
      : null;
    await this.writing;
    if (!this.mark()) return;
    let ok: boolean;
    const r = early && this.written === tailFrom ? await early : null;
    if (r && "text" in r) {
      this.written = this.samples;
      this.append(r.text);
      ok = true;
    } else if (r) {
      // 已经重试过了：直接用灰字补上
      ok = this.grayRest(r.error);
    } else {
      // 正在写的那段失败了（或者用户改过正文、这段太长）：从没写进去的地方起分块识别
      ok = await this.writeRest();
    }
    const m = this.mark();
    if (!ok || !m || m.edited) return;
    const text = this.view.state.sliceDoc(m.from, m.pos).trim();
    if (!text) return;
    this.tidying = true;
    this.live = "";
    this.refresh();
    let tidy = text;
    try {
      tidy = (await this.revision.finish(tidyUntil === undefined ? undefined : tidyUntil - Date.now())) || text;
    } catch (e) {
      tidy = this.revision.snapshot() || text;
      this.report(t("听写没有整理：{error}", { error: e instanceof Error ? e.message : String(e) }));
    }
    this.replaceBody(tidy);
  }

  /// 把还没写进正文的声音识别出来接上；识别服务还是不行就把灰字写进去（不丢字），并提示。返回识别成功没有
  private async writeRest(): Promise<boolean> {
    if (this.written >= this.samples) return true;
    try {
      // 分块识别（定时写正文失败了很久时这段可能很长）
      while (this.written < this.samples) {
        const to = this.samples - this.written > MAX_CHUNK ? this.quietCut(this.written, this.written + MAX_CHUNK) : this.samples;
        const text = await this.recognize(this.written, to, true);
        this.written = to;
        this.append(text);
      }
      return true;
    } catch (e) {
      return this.grayRest(e);
    }
  }

  /// 最后一段识别不了：把灰字写进去（不丢字）并提示；连灰字都没有就只提示
  private grayRest(e: unknown): boolean {
    const live = this.live;
    if (!live) { this.transcribeError(e); return false; }
    this.written = this.samples;
    this.append(live);
    this.report(t("识别服务出错，最后一段用了灰字：{error}", { error: e instanceof Error ? e.message : String(e) }));
    return false;
  }

  /// 整段替换这次听写写进去的正文（期间用户改过就不换）
  private replaceBody(text: string) {
    const m = this.mark();
    if (!m || m.edited) return;
    const v = this.view;
    const old = v.state.sliceDoc(m.from, m.pos);
    const next = joiner(v.state.sliceDoc(Math.max(0, m.from - 1), m.from), text) + text;
    this.setLive("");
    if (old === next) return;
    const d = diffRange(old, next);
    const sel = v.state.selection.main;
    const follow = sel.empty && sel.head === m.pos;
    const end = m.from + next.length;
    v.dispatch({
      changes: { from: m.from + d.start, to: m.from + d.endA, insert: next.slice(d.start, d.endB) },
      ...(follow ? { selection: { anchor: end } } : {}),
      effects: [setMark.of({ ...m, pos: end, text: "" }), setFlash.of({ from: m.from + d.start, to: m.from + d.endB })],
      userEvent: "input.dictate",
      scrollIntoView: follow,
    });
    this.clearFlashLater();
  }

  // MARK: 灰字

  /// 实时接口缺失或停滞：把还没写进正文的声音送去识别，结果显示成灰字
  private async interim() {
    const request = { from: this.written, to: this.samples, sent: Date.now() };
    const { from, to, sent } = request;
    // 上一次补字还没回来，无法确认裁剪点能否拼接。追赶请求保留本段完整上下文。
    const catchingUp = [...this.interims].some(pending => pending.from === from);
    this.interims.add(request);
    if (this.writing) this.writingPreview = "";
    this.voicedSince = false;
    this.lastInterim = sent;
    const gen = this.liveGen;
    try {
      // rolling 开始下一句后，上句已结束。复用已显示的整句，只传停顿后的音频。
      // HTTP 回显没有分句时间，用上一次送出的终点向前多取三秒来对齐。
      const sentence = this.sentences.length - 1;
      const boundary = this.sentenceStarts[sentence];
      const prefix = !catchingUp && this.mode === "stream" && !this.stallPreview && !this.previewTo && sentence > this.grayFrom &&
        boundary > from && boundary < to
        ? joinPreview(this.carry, joinSentences(this.sentences.slice(this.grayFrom, sentence))) : "";
      const overlap = this.previewTo - 3 * STREAM_RATE;
      const clipped = !catchingUp && !prefix && this.live.length >= 8 && overlap >= from + 2 * STREAM_RATE;
      const result = await this.recognize(prefix ? boundary : clipped ? overlap : from, to);
      if (gen !== this.liveGen || this.stopped) return;
      const text = clipped ? extendPreview(this.live, result) : prefix + joiner(prefix, result) + result;
      if ((clipped && !text) || (prefix && !result)) {
        // 找不到可靠重叠时保持灰字，下一次从正文切点重新对齐。
        this.previewTo = 0;
        this.stallPreview = this.live;
        return;
      }
      // 极短的开头可能只返回「嗯。」或标点，等下一批再显示，保留定稿中的原话。
      if (text && !/^[嗯啊呃\s\p{P}]+$/u.test(text)) {
        this.setLive(text);
        if (this.live === text) {
          // 同样的字可能只多录到了静音。不要把下一次对齐的起点推到这些字之后。
          if (gen !== this.liveGen || !this.previewTo) this.previewTo = to;
          this.stallPreview = this.mode === "stream" ? text : "";
          if (this.writing && to > this.writingTo) this.writingPreview = text;
        }
      }
    } catch {
      // 回显失败不提示，等正文
    } finally {
      this.interims.delete(request);
      if (this.written === from && this.lastInterim === sent) {
        this.lastInterim = Date.now();
        this.interimTook = this.lastInterim - sent;
      }
    }
  }

  /// 可以发回显了吗：上一个回来了、隔得够久（识别服务慢时隔得更久）
  private interimDue(now: number): boolean {
    // 正文识别失败时保留原音频交给下一次定时识别，不能再为灰字反复上传积压的长录音。
    if (this.interims.size >= 2 || this.samples - this.written > LONG) return false;
    // 正文与实时接口都卡住时才允许补字。只发一份覆盖新音频的预览，正文仍由原请求写入。
    if (this.writing && (this.mode !== "stream" || this.interims.size || this.writingPreview !== undefined ||
        now - this.lastWrite < 2 * STALL_MS || this.samples - this.writingTo < STREAM_RATE * STALL_MS / 1000)) return false;
    // 同一段只在请求超过两个停顿窗口且有足够新音频时允许再追一次。
    for (const { from, to, sent } of this.interims) {
      if (from === this.written && (this.mode !== "stream" || now - sent < 2 * STALL_MS ||
          this.samples - to < STREAM_RATE * STALL_MS / 1000)) return false;
    }
    // 首包半秒经常只有起音。等 1.3 秒再送，短句也能按计时器触发。
    // 没出有效字时，首次请求完成后尽快补一次，不受常规轮询退避影响。
    if (!this.written && !this.live && this.mode !== "stream") {
      if (!this.lastInterim) return now - this.startedAt >= 1300;
      if (now - this.startedAt < 4000) return now - this.lastInterim >= 500;
    }
    // HTTP 结果到达时，识别耗时内说的新字仍未显示。按上次送出的音频终点计时。
    if (this.mode === "stream" && !this.previewTo && now - this.lastPreview < STALL_MS) return false;
    // 快要定时识别时不要同时上传两份几乎相同的长音频。
    if (this.live && !this.writing && this.refreshMs - (now - this.lastWrite) < 3000) return false;
    // 请求耗时已经计入停顿。迟到的回显不应再让下一次补字等上十几秒。
    if (this.mode === "stream") return now - this.lastInterim >= Math.max(INTERIM_EVERY_MS, STALL_MS - this.interimTook);
    return now - this.lastInterim >= Math.max(INTERIM_EVERY_MS, this.interimTook * 1.5);
  }

  /// 实时接口的灰字 = 它的文字里还没写进正文的部分
  private updateLive() {
    // 按句给的（partial）：写正文的切点和实时接口的句子对齐，没写进正文的那几句就是灰字
    if (this.byPartial) {
      const next = joinPreview(this.carry, joinSentences(this.sentences.slice(this.grayFrom)).replace(/^[\s\p{P}]+/u, ""));
      if (next) {
        // 只在从 HTTP 回显切回来时等待追上，之后允许同一句变短、改字。
        if (this.stallPreview && previewBehind(this.live, next)) return;
        this.stallPreview = "";
        this.setLive(next, true);
      }
      return;
    }
    // 只追加的（delta）：按文字对齐
    const t2 = trimAligned(this.fin, this.rt);
    this.fin = t2.fin;
    this.rt = t2.rt;
    const tail = liveTail(this.fin, this.rt);
    if (tail) this.setLive(resumePreview(this.stallPreview, tail));
  }

  private probeStream() {
    this.mode = "probe";
    this.streamReady = false;
    const ws = this.openStream((e) => {
      if (this.ws === ws) this.onStream(e);
    }, () => {
      if (this.ws === ws) this.fallback();
    });
    setTimeout(() => {
      if (this.ws === ws && this.mode === "probe" && !this.streamReady) this.fallback();
    }, PROBE_MS);
    ws.onopen = () => {
      if (this.ws === ws) ws.send(JSON.stringify({ type: "hello", partial: true }));
    };
    this.ws = ws;
  }

  private dropSocket() {
    const ws = this.ws;
    this.opus?.close();
    this.opus = undefined;
    this.ws = null;
    this.outbox = [];
    if (!ws) return;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onopen = null;
    try { ws.close(); } catch { /* 忽略 */ }
  }

  private onStream(e: StreamEvent) {
    if (this.ended) return;
    switch (e.type) {
      case "ready":
        // 答应了，但要等出了字才改用它的灰字（之前继续回显）
        if (this.streamReady || !this.ws) break;
        this.streamReady = true;
        if (e.opus && !this.disableOpus) {
          const ws = this.ws;
          this.opus = new StreamOpus(data => ws.send(data), () => {
            if (this.ws !== ws) return;
            this.disableOpus = true;
            this.fallback();
          });
        }
        for (const b of this.outbox) this.sendStream(b);
        this.outbox = [];
        break;
      case "delta":
        this.streaming();
        if (this.mode === "stream" && !this.tidying) { this.rt += e.text; this.updateLive(); }
        break;
      case "partial":
        this.lastPartialAt = Date.now();
        this.streaming();
        this.byPartial = true;
        this.sentences[e.sentence] = e.text;
        if (this.mode === "stream" && !this.tidying) this.updateLive();
        break;
      case "done":
        break;
      case "error":
      case "unavailable":
        if (e.type === "error" && e.message === "opus") this.disableOpus = true;
        if (e.type === "unavailable" && !e.disabled) markStreamUnavailable();
        this.fallback(e.type === "error");
        break;
    }
  }

  /// 实时接口可以用：灰字改由它给
  private streaming() {
    if (this.mode !== "probe") return;
    this.mode = "stream";
    this.retryDelay = 1000;
    // 实时首包可能还落后于 HTTP。只在 setLive 真正显示了新字时使在途预览失效。
    this.stallPreview = this.live;
  }

  /// 没有实时接口（或断了）：灰字用整段识别回显
  private fallback(retry = true) {
    if (this.mode === "segments") return;
    this.mode = "segments";
    this.dropSocket();
    if (this.stopped || this.ended) return;
    this.voicedSince = this.samples > this.written;
    if (retry) {
      this.reconnectAt = Date.now() + this.retryDelay;
      this.retryDelay = Math.min(30000, this.retryDelay * 2);
    }
  }
}
