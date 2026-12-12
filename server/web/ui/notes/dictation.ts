// 听写：从光标处开始，说的话识别成文字一段段插进笔记。
// 同一路麦克风每 20 秒切一段（先开新的再停旧的，中间不丢声音），按顺序识别（POST /api/speech/transcribe，用设置里的语音识别服务），
// 插在开始时光标的位置；期间可以接着在别处编辑（位置跟着映射）。插入处显示「听写中」占位（不写进笔记原文），
// 光标还停在占位后面时跟着插入的文字往后走。整段很安静的不识别。
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { t } from "../../lib/i18n";
import { API, APIError } from "../../lib/api";
import { toWavWithLevel } from "../../lib/voice";

const SEGMENT_MS = 20_000;
/// 整段最响处低于这个（约 -46 dB）不识别
const SILENCE = 0.005;

const setMark = StateEffect.define<{ pos: number; label: string } | null>({ map: (v, m) => (v ? { ...v, pos: m.mapPos(v.pos) } : v) });

class MarkWidget extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(o: MarkWidget) { return o.label === this.label; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-uploading cm-dictating";
    s.textContent = this.label;
    return s;
  }
}

export const dictationField = StateField.define<{ pos: number; label: string } | null>({
  create: () => null,
  update(v, tr) {
    if (v) v = { ...v, pos: tr.changes.mapPos(v.pos, -1) };
    for (const e of tr.effects) if (e.is(setMark)) v = e.value;
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v): DecorationSet =>
    v ? Decoration.set([Decoration.widget({ widget: new MarkWidget(v.label), side: -1 }).range(v.pos)]) : Decoration.none),
});

/// 两段文字接在一起时要不要空格：两边都是拉丁字母或数字才加
function joiner(before: string, text: string): string {
  return /[A-Za-z0-9.,!?;:]$/.test(before) && /^[A-Za-z0-9]/.test(text) ? " " : "";
}

export class Dictation {
  private stream: MediaStream | null = null;
  private rec: MediaRecorder | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private queue: Promise<void> = Promise.resolve();
  /// 当前这一段停下、交给识别队列之后 resolve
  private segmentDone: Promise<void> = Promise.resolve();
  private stopped = false;
  private startedAt = 0;
  private tick: ReturnType<typeof setInterval> | null = null;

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
    this.startedAt = Date.now();
    this.view.dispatch({ effects: setMark.of({ pos: this.view.state.selection.main.head, label: this.label() }) });
    this.begin();
    this.timer = setInterval(() => this.rotate(), SEGMENT_MS);
    this.tick = setInterval(() => this.relabel(), 1000);
  }

  /// 停止：最后一段识别完再去掉占位
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    const r = this.rec;
    this.rec = null;
    if (r && r.state !== "inactive") r.stop();
    this.stream?.getTracks().forEach((x) => x.stop());
    this.relabel();
    void this.segmentDone.then(() => this.queue).then(() => this.finish());
  }

  /// 取消：丢掉还没识别的
  cancel() {
    this.stopped = true;
    this.clearTimers();
    if (this.rec && this.rec.state !== "inactive") { this.rec.ondataavailable = null; this.rec.onstop = null; this.rec.stop(); }
    this.rec = null;
    this.stream?.getTracks().forEach((x) => x.stop());
    this.finish();
  }

  private clearTimers() {
    if (this.timer) clearInterval(this.timer);
    if (this.tick) clearInterval(this.tick);
    this.timer = this.tick = null;
  }

  private ended = false;

  private finish() {
    if (this.ended) return;
    this.ended = true;
    if (this.view.dom.isConnected && this.view.state.field(dictationField, false)) this.view.dispatch({ effects: setMark.of(null) });
    this.onEnd();
  }

  private label(): string {
    if (this.stopped) return t("正在识别…");
    const s = Math.floor((Date.now() - this.startedAt) / 1000);
    return t("听写中 {time}…", { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` });
  }

  private relabel() {
    const m = this.view.state.field(dictationField, false);
    if (m && this.view.dom.isConnected) this.view.dispatch({ effects: setMark.of({ pos: m.pos, label: this.label() }) });
  }

  private begin() {
    if (!this.stream) return;
    const rec = new MediaRecorder(this.stream);
    const parts: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    this.segmentDone = new Promise((done) => {
      rec.onstop = () => { if (parts.length) this.enqueue(new Blob(parts, { type: rec.mimeType || "audio/webm" })); done(); };
    });
    rec.start();
    this.rec = rec;
  }

  /// 切下一段：先开新的再停旧的
  private rotate() {
    const old = this.rec;
    this.begin();
    if (old && old.state !== "inactive") old.stop();
  }

  private enqueue(blob: Blob) {
    this.queue = this.queue.then(async () => {
      try {
        const { wav, peak } = await toWavWithLevel(blob);
        if (peak < SILENCE) return;
        const text = (await API.transcribe(wav)).text.trim();
        if (text) this.insert(text);
      } catch (e) {
        // 409：选中的识别服务只能在 iPhone 上用（Apple 系统识别），或者还没配置
        this.onError(e instanceof APIError && e.status === 409
          ? t("{error}。网页版需要服务器端的识别服务，请在 设置 > 外部服务 > 语音识别 里选一个", { error: e.message })
          : e instanceof Error ? e.message : String(e));
      }
    });
  }

  private insert(text: string) {
    const v = this.view;
    const m = v.state.field(dictationField, false);
    if (!m || !v.dom.isConnected) return;
    const insert = joiner(v.state.sliceDoc(Math.max(0, m.pos - 1), m.pos), text) + text;
    const sel = v.state.selection.main;
    const follow = sel.empty && sel.head === m.pos;
    v.dispatch({
      changes: { from: m.pos, insert },
      ...(follow ? { selection: { anchor: m.pos + insert.length } } : {}),
      effects: setMark.of({ pos: m.pos + insert.length, label: m.label }),
      userEvent: "input.dictate",
      scrollIntoView: follow,
    });
  }
}
