// 选中文字后浮在上方的格式条：加粗、斜体、删除线、高亮、行内代码、链接、问助理（按钮在 tools.ts，App 的选中菜单也用那一份）。
// 鼠标拖选的过程中不出现（松开后出现），编辑器失去焦点、只读、选区为空时隐藏。
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, showTooltip, type Tooltip } from "@codemirror/view";
import { selectionTools } from "./tools";

import { t } from "../../lib/i18n";

const setBar = StateEffect.define<{ down?: boolean; focus?: boolean }>();

const barFlags = StateField.define({
  create: () => ({ down: false, focus: false }),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setBar)) v = { ...v, ...e.value };
    return v;
  },
});

/// 判断选区是否适合作为语音错词（单行、1–20 字、不含 Markdown 结构符）
export function isSpeechFixCandidate(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 20 || /[\r\n]/.test(s)) return false;
  if (/[#`*\[\]|~<>]/.test(s)) return false;
  return true;
}

function compute(state: EditorState, ai?: (view: EditorView) => void, speechFix?: (view: EditorView) => void): Tooltip | null {
  const f = state.field(barFlags);
  const r = state.selection.main;
  if (r.empty || state.readOnly || f.down || !f.focus || state.selection.ranges.length > 1) return null;
  const selected = state.sliceDoc(r.from, r.to);
  const showFix = !!speechFix && isSpeechFixCandidate(selected);
  const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  return {
    pos: r.from, end: r.to, above: !touch, arrow: false,
    create: (view) => {
      const dom = document.createElement("div");
      dom.className = "cm-selbar";
      dom.setAttribute("role", "toolbar");
      for (const b of selectionTools(ai)) {
        const el = document.createElement("button");
        el.type = "button";
        el.tabIndex = -1;
        el.className = `cm-selbar-btn ${b.cls ?? ""}`;
        el.title = b.label;
        el.setAttribute("aria-label", b.label);
        el.textContent = b.text;
        // 不让按钮抢走焦点（选区留在编辑器里）
        el.addEventListener("pointerdown", (e) => e.preventDefault());
        el.addEventListener("mousedown", (e) => e.preventDefault());
        el.addEventListener("click", () => { b.run(view); view.focus(); });
        dom.append(el);
      }
      if (showFix) {
        const el = document.createElement("button");
        el.type = "button";
        el.tabIndex = -1;
        el.className = "cm-selbar-btn fix";
        el.title = t("加入语音纠错：以后自动改成正确写法");
        el.setAttribute("aria-label", t("语音纠错"));
        el.textContent = t("纠错");
        el.addEventListener("pointerdown", (e) => e.preventDefault());
        el.addEventListener("mousedown", (e) => e.preventDefault());
        el.addEventListener("click", () => speechFix(view));
        dom.append(el);
      }
      return { dom, offset: { x: 0, y: touch ? 10 : 6 } };
    },
  };
}

/// ai：「问助理」按钮做什么（不给就不显示这个按钮）；speechFix：选中短词时一键加入语音纠错
export function selectionBar(ai?: (view: EditorView) => void, speechFix?: (view: EditorView) => void): Extension {
  const bar = StateField.define<Tooltip | null>({
    create: (s) => compute(s, ai, speechFix),
    update(v, tr) {
      if (!tr.docChanged && !tr.selection && !tr.effects.some((e) => e.is(setBar)) && tr.startState.readOnly === tr.state.readOnly) return v;
      return compute(tr.state, ai, speechFix);
    },
    provide: (f) => showTooltip.from(f),
  });
  return [
    barFlags,
    bar,
    EditorView.focusChangeEffect.of((_s, focusing) => setBar.of({ focus: focusing })),
    EditorView.domEventHandlers({
      mousedown(e, view) {
        if (e.button !== 0) return false;
        view.dispatch({ effects: setBar.of({ down: true }) });
        const up = () => {
          window.removeEventListener("mouseup", up, true);
          // 等选区定下来再显示
          setTimeout(() => { if (view.dom.isConnected) view.dispatch({ effects: setBar.of({ down: false }) }); }, 0);
        };
        window.addEventListener("mouseup", up, true);
        return false;
      },
    }),
  ];
}
