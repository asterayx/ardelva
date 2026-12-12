// 听写：从光标处开始，边说边在光标处显示识别出的文字（灰字，不写进原文），说完一句（停顿约 0.7 秒）定稿插进笔记。
//
// 识别服务有实时接口（vLLM 部署的 Qwen3-ASR 等，见 server/src/speech-stream.ts）时，声音一路送过去，识别出的文字直接插进笔记。
// 实时接口按 5 秒一段识别（vLLM 的 Qwen3-ASR：从开始算每 80000 个样本一段，文字不回改），段内还没出字的部分照样用整段识别回显成灰字：
// 收到文字时，最近一个段边界之前的声音算已经识别；边界过了 3 秒还没有文字（这一段没说话）也算。之后的声音反复送去整段识别，结果显示成灰字。
// 先连实时接口；服务器说没有（unavailable）就改用下面的整段识别，连接期间录到的声音作为第一段，不丢。
//
// 其他识别服务（设置里选的，OpenAI 兼容接口 / Deepgram，见 POST /api/speech/transcribe）只能整段识别，所以这样做出「流式」：
// - 一句话一段：同一路麦克风，检测到停顿就切到下一段（先开新的再停旧的，中间不丢声音），一段最长 20 秒；
// - 说话时把这一段已经录到的部分反复送去识别（同时只有一个请求，回来了再发下一个，至少隔 1.2 秒），结果作为灰字回显；
// - 这一段结束后整段再识别一次，按顺序插到开始时光标的位置（期间别处的编辑会映射过去），灰字换成正式文字。
// 不用浏览器自带的语音识别：Chrome 的会把声音发给 Google，数据要留在用户自己选的服务里。
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { t } from "../../lib/i18n";
import { API, APIError } from "../../lib/api";
import { toWavWithLevel } from "../../lib/voice";
import { PcmCapture, STREAM_RATE, markStreamUnavailable, openSpeechStream, pcmWav, streamWorthTrying, type StreamEvent } from "../../lib/speechstream";

/// 一段最长
const MAX_SEGMENT_MS = 20_000;
/// 停顿这么久算一句说完
const PAUSE_MS = 700;
/// 一句至少这么长才按停顿切（太短的「嗯」并到下一句）
const MIN_SEGMENT_MS = 1200;
/// 回显：两次识别至少隔这么久
const INTERIM_EVERY_MS = 1200;
/// 音量（均方根）高于这个算在说话
const VOICE_LEVEL = 0.015;
/// 整段最响处低于这个（约 -46 dB）不识别
const SILENCE = 0.005;
/// 实时识别：说完后最多等这么久
const STREAM_FINISH_MS = 35_000;
/// 实时识别一段的长度（vLLM Qwen3-ASR 实时识别固定 5 秒）
const STREAM_SEGMENT = STREAM_RATE * 5;
/// 过了段边界这么久还没有文字，当作这一段没说话
const STREAM_SEGMENT_GRACE_MS = 3000;
/// 灰字：还没识别的声音至少这么长才送去识别
const STREAM_INTERIM_MIN = STREAM_RATE / 2;

interface Mark { pos: number; status: string; text: string }

const setMark = StateEffect.define<Mark | null>({ map: (v, m) => (v ? { ...v, pos: m.mapPos(v.pos) } : v) });

class MarkWidget extends WidgetType {
  constructor(readonly status: string, readonly text: string) { super(); }
  eq(o: MarkWidget) { return o.status === this.status && o.text === this.text; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-dictating";
    if (this.text) {
      const x = document.createElement("span");
      x.className = "cm-dictating-text";
      x.textContent = this.text;
      s.append(x);
    }
    const st = document.createElement("span");
    st.className = "cm-dictating-status";
    st.textContent = this.status;
    s.append(st);
    return s;
  }
  ignoreEvent() { return true; }
}

export const dictationField = StateField.define<Mark | null>({
  create: () => null,
  update(v, tr) {
    if (v) v = { ...v, pos: tr.changes.mapPos(v.pos, -1) };
    for (const e of tr.effects) if (e.is(setMark)) v = e.value;
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v): DecorationSet =>
    v ? Decoration.set([Decoration.widget({ widget: new MarkWidget(v.status, v.text), side: -1 }).range(v.pos)]) : Decoration.none),
});

/// 两段文字接在一起时要不要空格：两边都是拉丁字母或数字才加
function joiner(before: string, text: string): string {
  return /[A-Za-z0-9.,!?;:]$/.test(before) && /^[A-Za-z0-9]/.test(text) ? " " : "";
}

interface Segment {
  id: number;
  /// 没有：连实时接口期间录到的声音（已经是 WAV）
  rec: MediaRecorder | null;
  parts: Blob[];
  type: string;
  start: number;
  /// 这一段里说过话
  voiced: boolean;
  /// 回显用：上次送去识别时有几块
  sentParts: number;
  /// 回显或定稿的文字（还没插进笔记）
  text: string;
  /// 已经停止录音，等定稿
  closed: boolean;
}

export class Dictation {
  private stream: MediaStream | null = null;
  private audio: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private loop: ReturnType<typeof setInterval> | null = null;
  private segments: Segment[] = [];
  private seq = 0;
  private finals: Promise<void> = Promise.resolve();
  private interimBusy = false;
  private lastInterim = 0;
  private lastVoice = 0;
  private stopped = false;
  private ended = false;
  private startedAt = 0;
  /// probe：正在连实时接口；stream：实时识别；segments：整段识别
  private mode: "probe" | "stream" | "segments" = "segments";
  private ws: WebSocket | null = null;
  private capture: PcmCapture | null = null;
  /// 连实时接口期间录到的声音（改用整段识别时作为第一段）、还没发出去的声音
  private probe: Int16Array[] = [];
  private probeSamples = 0;
  private outbox: ArrayBuffer[] = [];
  private endPending = false;
  private inserted = false;
  private streamTimer: ReturnType<typeof setTimeout> | null = null;
  /// 实时识别的灰字：从开始一共录了多少样本、哪些已经识别（段边界）、之后的声音（[起点样本, 数据]）
  private captured = 0;
  private committed = 0;
  private boundaryAt = 0;
  private tail: [number, Int16Array][] = [];
  private live = "";
  /// 每次段边界前进加一，丢掉过时的灰字
  private liveGen = 0;
  private voicedSince = false;

  constructor(private view: EditorView, private onError: (msg: string) => void, private onEnd: () => void) {}

  get active() { return !this.stopped; }

  async start() {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      const name = (e as DOMException)?.name;
      this.stopped = true;
      throw new Error(name === "NotAllowedError" || name === "SecurityError" ? t("没有麦克风权限：请在浏览器地址栏旁允许本网站使用麦克风")
        : name === "NotFoundError" ? t("没有找到麦克风") : t("无法打开麦克风"));
    }
    try {
      this.audio = new AudioContext();
      this.analyser = this.audio.createAnalyser();
      this.analyser.fftSize = 1024;
      this.audio.createMediaStreamSource(this.stream).connect(this.analyser);
    } catch { this.analyser = null; /* 没有音量就只按 20 秒切段，不回显 */ }
    this.startedAt = Date.now();
    this.view.dispatch({ effects: setMark.of({ pos: this.view.state.selection.main.head, status: this.status(), text: "" }) });
    if (!(this.audio && streamWorthTrying() && this.probeStream())) { this.mode = "segments"; this.begin(); }
    this.loop = setInterval(() => this.tick(), 100);
  }

  /// 结束：最后一句识别完再收起
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.mode !== "segments") {
      this.halt();
      this.sendEnd();
      this.refresh();
      this.streamTimer = setTimeout(() => this.streamEnd(), STREAM_FINISH_MS);
      return;
    }
    this.close(this.current());
    this.halt();
    this.refresh();
    void this.drain().then(() => this.finish());
  }

  /// 取消：丢掉还没插进去的
  cancel() {
    this.stopped = true;
    this.halt();
    this.dropSocket();
    for (const s of this.segments) { if (!s.rec) continue; s.rec.ondataavailable = null; s.rec.onstop = null; if (s.rec.state !== "inactive") s.rec.stop(); }
    this.segments = [];
    this.finish();
  }

  private halt() {
    this.capture?.stop();
    this.capture = null;
    if (this.loop) clearInterval(this.loop);
    this.loop = null;
    this.stream?.getTracks().forEach((x) => x.stop());
    void this.audio?.close().catch(() => undefined);
    this.audio = null;
    this.analyser = null;
  }

  /// 等所有段定稿插完（最后一段停止录音、交给识别要等录音的 onstop）
  private async drain() {
    for (let i = 0; this.segments.length && i < 600; i++) {
      await this.finals;
      if (this.segments.length) await new Promise((r) => setTimeout(r, 50));
    }
  }

  private finish() {
    if (this.ended) return;
    this.ended = true;
    if (this.streamTimer) clearTimeout(this.streamTimer);
    this.dropSocket();
    if (this.view.dom.isConnected && this.view.state.field(dictationField, false)) this.view.dispatch({ effects: setMark.of(null) });
    this.onEnd();
  }

  private current(): Segment | undefined {
    const s = this.segments.at(-1);
    return s && !s.closed ? s : undefined;
  }

  private status(): string {
    if (this.stopped) return t("正在识别…");
    const s = Math.floor((Date.now() - this.startedAt) / 1000);
    return t("听写中 {time}…", { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` });
  }

  /// 更新占位：还没插进去的各段文字（按顺序）+ 状态
  private refresh() {
    const m = this.view.state.field(dictationField, false);
    if (!m || !this.view.dom.isConnected) return;
    const text = this.segments.map((s) => s.text).filter(Boolean).join("") + this.live;
    const status = this.status();
    if (m.text === text && m.status === status) return;
    this.view.dispatch({ effects: setMark.of({ pos: m.pos, status, text }) });
  }

  // MARK: 实时识别

  /// 连实时接口，同时开始取声音；开不了 PCM（浏览器不支持）返回 false
  private probeStream(): boolean {
    try {
      this.capture = new PcmCapture(this.audio!, this.stream!, (pcm) => this.onPcm(pcm));
    } catch {
      return false;
    }
    this.mode = "probe";
    const ws = openSpeechStream((e) => this.onStream(e), () => this.onStreamClose());
    ws.onopen = () => {
      for (const b of this.outbox) ws.send(b);
      this.outbox = [];
      if (this.endPending) ws.send(JSON.stringify({ type: "end" }));
    };
    this.ws = ws;
    return true;
  }

  private onPcm(pcm: Int16Array) {
    // 记下之后的声音（灰字回显用）和段边界的时间
    const before = this.captured;
    this.tail.push([before, pcm]);
    this.captured += pcm.length;
    if (Math.floor(this.captured / STREAM_SEGMENT) > Math.floor(before / STREAM_SEGMENT)) this.boundaryAt = Date.now();
    if (this.mode === "probe" && this.probeSamples < STREAM_RATE * 30) { this.probe.push(pcm); this.probeSamples += pcm.length; }
    const ws = this.ws;
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) ws.send(pcm.buffer as ArrayBuffer);
    else if (ws.readyState === WebSocket.CONNECTING) this.outbox.push(pcm.buffer as ArrayBuffer);
  }

  /// 段边界之前的声音已经由实时接口识别：灰字从边界重新算
  private commit(to: number) {
    if (to <= this.committed) return;
    this.committed = to;
    this.liveGen++;
    this.live = "";
    this.voicedSince = false;
    this.tail = this.tail.filter(([start, pcm]) => start + pcm.length > to);
    this.refresh();
  }

  /// 实时识别期间的定时工作：没说话的段推进边界、灰字回显
  private streamTick() {
    const now = Date.now();
    const boundary = Math.floor(this.captured / STREAM_SEGMENT) * STREAM_SEGMENT;
    if (boundary > this.committed && now - this.boundaryAt >= STREAM_SEGMENT_GRACE_MS) this.commit(boundary);
    if (this.level() > VOICE_LEVEL) { this.voicedSince = true; this.lastVoice = now; }
    if (this.mode === "stream" && !this.stopped && this.voicedSince && !this.interimBusy && now - this.lastInterim >= INTERIM_EVERY_MS
      && this.captured - this.committed >= STREAM_INTERIM_MIN) void this.streamInterim();
  }

  private async streamInterim() {
    this.interimBusy = true;
    this.lastInterim = Date.now();
    const gen = this.liveGen;
    const from = this.committed;
    const chunks = this.tail.map(([start, pcm]) => (start < from ? pcm.subarray(from - start) : pcm));
    try {
      const text = (await API.transcribe(pcmWav(chunks))).text.trim();
      if (gen === this.liveGen && !this.ended) { this.live = text; this.refresh(); }
    } catch {
      // 回显失败不提示，正式文字由实时接口给
    } finally {
      this.interimBusy = false;
      this.lastInterim = Date.now();
    }
  }

  private sendEnd() {
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "end" }));
    else this.endPending = true;
  }

  private dropSocket() {
    const ws = this.ws;
    this.ws = null;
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
        this.streaming();
        break;
      case "delta":
        this.streaming();
        if (this.mode === "stream") {
          this.insert(e.text, this.inserted);
          this.commit(Math.floor(this.captured / STREAM_SEGMENT) * STREAM_SEGMENT);
          // 说完以后来的是最后不满一段的文字：灰字都作废
          if (this.stopped && this.live) { this.liveGen++; this.live = ""; this.refresh(); }
        }
        this.inserted = true;
        break;
      case "done":
        this.streamEnd();
        break;
      case "error":
        if (this.mode === "probe") { this.fallback(); break; }
        this.onError(t("实时识别出错：{error}", { error: e.message === "closed" || e.message === "error" ? t("识别服务断开了") : e.message }));
        this.streamEnd();
        break;
      case "unavailable":
        markStreamUnavailable();
        this.fallback();
        break;
    }
  }

  private onStreamClose() {
    if (this.ended) return;
    if (this.mode === "probe") { this.fallback(); return; }
    if (this.mode !== "stream") return;
    if (!this.stopped) this.onError(t("实时识别出错：{error}", { error: t("识别服务断开了") }));
    this.streamEnd();
  }

  private streaming() {
    if (this.mode !== "probe") return;
    this.mode = "stream";
    this.probe = [];
    this.probeSamples = 0;
  }

  private streamEnd() {
    if (this.mode !== "stream" || this.ended) return;
    this.stopped = true;
    this.halt();
    this.finish();
  }

  /// 没有实时接口：改用整段识别，连接期间录到的声音作为第一段
  private fallback() {
    if (this.mode !== "probe") return;
    this.mode = "segments";
    this.tail = [];
    this.live = "";
    this.dropSocket();
    this.capture?.stop();
    this.capture = null;
    const pre = this.probe;
    this.probe = [];
    this.probeSamples = 0;
    if (pre.length) {
      const seg: Segment = { id: ++this.seq, rec: null, parts: [pcmWav(pre)], type: "audio/wav", start: Date.now(), voiced: true, sentParts: 0, text: "", closed: true };
      this.segments.push(seg);
      this.finalize(seg);
    }
    if (!this.stopped) this.begin();
    else void this.drain().then(() => this.finish());
  }

  // MARK: 整段识别

  private begin() {
    if (!this.stream) return;
    const rec = new MediaRecorder(this.stream);
    const seg: Segment = { id: ++this.seq, rec, parts: [], type: rec.mimeType || "audio/webm", start: Date.now(), voiced: false, sentParts: 0, text: "", closed: false };
    rec.ondataavailable = (e) => { if (e.data.size) seg.parts.push(e.data); };
    rec.onstop = () => this.finalize(seg);
    rec.start(250);
    this.segments.push(seg);
  }

  private close(seg: Segment | undefined) {
    if (!seg || seg.closed) return;
    seg.closed = true;
    if (seg.rec && seg.rec.state !== "inactive") seg.rec.stop();
  }

  /// 切到下一段：先开新的再停旧的
  private rotate() {
    const old = this.current();
    this.begin();
    this.close(old);
  }

  private level(): number {
    const a = this.analyser;
    if (!a) return 0;
    const buf = new Float32Array(a.fftSize);
    a.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    return Math.sqrt(sum / buf.length);
  }

  private tick() {
    if (this.mode !== "segments") { this.streamTick(); if (Date.now() % 1000 < 100) this.refresh(); return; }
    const seg = this.current();
    if (!seg) return;
    const now = Date.now();
    if (this.level() > VOICE_LEVEL) { seg.voiced = true; this.lastVoice = now; }
    const age = now - seg.start;
    // 一句说完（停顿）或者太长：切段
    if (age >= MAX_SEGMENT_MS || (this.analyser && seg.voiced && age >= MIN_SEGMENT_MS && now - this.lastVoice >= PAUSE_MS)) {
      this.rotate();
    } else if (this.analyser && seg.voiced && !this.interimBusy && now - this.lastInterim >= INTERIM_EVERY_MS && seg.parts.length > seg.sentParts) {
      void this.interim(seg);
    }
    if (now % 1000 < 100) this.refresh();
  }

  /// 回显：把这一段已经录到的送去识别（结果只显示，不插入）
  private async interim(seg: Segment) {
    this.interimBusy = true;
    this.lastInterim = Date.now();
    seg.sentParts = seg.parts.length;
    try {
      const { wav, peak } = await toWavWithLevel(new Blob(seg.parts, { type: seg.type }));
      if (peak < SILENCE || seg.closed) return;
      const text = (await API.transcribe(wav)).text.trim();
      // 定稿已经回来了就不用回显
      if (!seg.closed && text) { seg.text = text; this.refresh(); }
    } catch {
      // 回显失败不提示（录到一半的音频有的浏览器解不开），等定稿
    } finally {
      this.interimBusy = false;
      this.lastInterim = Date.now();
    }
  }

  /// 一段停止录音：整段识别，按顺序插进笔记
  private finalize(seg: Segment) {
    const blob = new Blob(seg.parts, { type: seg.type });
    const job = (async () => {
      if (!seg.voiced && this.analyser) return "";
      try {
        const { wav, peak } = await toWavWithLevel(blob);
        if (peak < SILENCE) return "";
        return (await API.transcribe(wav)).text.trim();
      } catch (e) {
        // 409：选中的识别服务只能在 iPhone 上用（Apple 系统识别），或者还没配置
        this.onError(e instanceof APIError && e.status === 409
          ? t("{error}。网页版需要服务器端的识别服务，请在 设置 > 外部服务 > 语音识别 里选一个", { error: e.message })
          : e instanceof Error ? e.message : String(e));
        return "";
      }
    })();
    // 识别可以同时进行，插入按段的顺序
    this.finals = this.finals.then(async () => {
      const text = await job;
      this.segments = this.segments.filter((s) => s !== seg);
      if (text) this.insert(text);
      this.refresh();
    });
  }

  /// raw：实时识别接着上一次的文字（原样接上，不加空格）
  private insert(text: string, raw = false) {
    const v = this.view;
    const m = v.state.field(dictationField, false);
    if (!m || !v.dom.isConnected) return;
    if (!raw) text = text.trimStart();
    if (!text) return;
    const insert = raw ? text : joiner(v.state.sliceDoc(Math.max(0, m.pos - 1), m.pos), text) + text;
    const sel = v.state.selection.main;
    const follow = sel.empty && sel.head === m.pos;
    v.dispatch({
      changes: { from: m.pos, insert },
      ...(follow ? { selection: { anchor: m.pos + insert.length } } : {}),
      effects: setMark.of({ ...m, pos: m.pos + insert.length }),
      userEvent: "input.dictate",
      scrollIntoView: follow,
    });
  }
}
