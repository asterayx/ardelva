import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { joiner } from "../../lib/dictationRevision";
import { DictationSession, type DictationOptions, type DictationOutput } from "../../lib/dictationSession";
export { micSource, type DictationOptions, type DictationService, type PcmSource } from "../../lib/dictationSession";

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

class EditorOutput implements DictationOutput {
  constructor(private view: EditorView) {}

  start(status: string) {
    const pos = this.view.state.selection.main.head;
    this.view.dispatch({ effects: setMark.of({ from: pos, pos, status, text: "", edited: false }) });
  }

  finish() {
    if (this.view.dom.isConnected && this.view.state.field(markField, false)) this.view.dispatch({ effects: setMark.of(null) });
  }

  body() {
    const m = this.mark();
    return m ? this.view.state.sliceDoc(m.from, m.pos) : "";
  }

  mark(): Mark | null {
    return this.view.dom.isConnected ? this.view.state.field(markField, false) ?? null : null;
  }

  preview(live: string, status: string) {
    const m = this.mark();
    if (!m) return;
    // 黑字（已写进正文）和灰字接得上：英文之间留一个空格
    const text = live && joiner(this.view.state.sliceDoc(Math.max(0, m.pos - 1), m.pos), live) + live;
    if (m.text === text && m.status === status) return;
    this.view.dispatch({ effects: setMark.of({ ...m, status, text }) });
  }

  /// 高亮动画放完后去掉（免得重绘时又扫一遍）
  private clearFlashLater() {
    setTimeout(() => { if (this.view.dom.isConnected) this.view.dispatch({ effects: setFlash.of(null) }); }, 1300);
  }

  /// 接在这次听写的正文后面
  append(text: string, clear: boolean) {
    const m = this.mark();
    if (!m) return "";
    const v = this.view;
    const insert = joiner(v.state.sliceDoc(Math.max(0, m.pos - 1), m.pos), text) + text;
    const sel = v.state.selection.main;
    const follow = sel.empty && sel.head === m.pos;
    v.dispatch({
      changes: { from: m.pos, insert },
      ...(follow ? { selection: { anchor: m.pos + insert.length } } : {}),
      effects: [setMark.of({ ...m, pos: m.pos + insert.length, text: clear ? "" : m.text }), setFlash.of({ from: m.pos, to: m.pos + insert.length })],
      userEvent: "input.dictate",
      scrollIntoView: follow,
    });
    this.clearFlashLater();
    return insert;
  }

  /// 整段替换这次听写写进去的正文（期间用户改过就不换）
  replace(text: string) {
    const m = this.mark();
    if (!m || m.edited) return;
    const v = this.view;
    const old = v.state.sliceDoc(m.from, m.pos);
    const next = joiner(v.state.sliceDoc(Math.max(0, m.from - 1), m.from), text) + text;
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
}

export class Dictation extends DictationSession {
  constructor(view: EditorView, onError: (msg: string) => void, onEnd: () => void, opts?: DictationOptions) {
    super(new EditorOutput(view), onError, onEnd, opts);
  }
}
