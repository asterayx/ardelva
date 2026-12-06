// 「写到这里」：点 ✨（或 ⌘J）时记下选中的文字或光标位置，助理的回答回来后写回这个位置。
// 中间笔记可能被改过（自己继续写、同步进来别处的修改），写回前按原文和前后文重新找位置。
import { t } from "./i18n";
import type { EditorView } from "@codemirror/view";

export interface NoteAnchor {
  from: number;
  to: number;
  /// 选中的文字（光标时为空）
  text: string;
  /// 前后的原文（发给助理当上下文，也用来重新定位）
  before: string;
  after: string;
  /// 第几行（显示用，从 1 开始）
  line: number;
}

const CONTEXT = 800;

export function captureAnchor(v: EditorView): NoteAnchor {
  const { from, to } = v.state.selection.main;
  const doc = v.state.doc;
  return {
    from, to,
    text: doc.sliceString(from, to),
    before: doc.sliceString(Math.max(0, from - CONTEXT), from),
    after: doc.sliceString(to, Math.min(doc.length, to + CONTEXT)),
    line: doc.lineAt(from).number,
  };
}

const unique = (hay: string, needle: string): number => {
  const i = hay.indexOf(needle);
  return i >= 0 && hay.indexOf(needle, i + 1) < 0 ? i : -1;
};

/// 现在这个位置在哪；找不到返回 null
export function resolveAnchor(doc: string, a: NoteAnchor): { from: number; to: number } | null {
  const tail = a.before.slice(-80), head = a.after.slice(0, 80);
  // 原地没动
  if (doc.slice(a.from, a.to) === a.text && doc.slice(Math.max(0, a.from - tail.length), a.from) === tail && doc.slice(a.to, a.to + head.length) === head) {
    return { from: a.from, to: a.to };
  }
  // 选中的文字：在别处只出现一次（或者连同前文只出现一次）
  if (a.text) {
    const withCtx = unique(doc, tail + a.text);
    if (withCtx >= 0) return { from: withCtx + tail.length, to: withCtx + tail.length + a.text.length };
    const i = unique(doc, a.text);
    return i >= 0 ? { from: i, to: i + a.text.length } : null;
  }
  // 光标：前文 + 后文连在一起，或者只看前文 / 后文
  for (const [b, f] of [[tail, head], [tail.slice(-40), head.slice(0, 40)]] as const) {
    const i = unique(doc, b + f);
    if (i >= 0 && (b || f)) return { from: i + b.length, to: i + b.length };
  }
  const i = tail ? unique(doc, tail) : -1;
  if (i >= 0) return { from: i + tail.length, to: i + tail.length };
  const j = head ? unique(doc, head) : -1;
  return j >= 0 ? { from: j, to: j } : null;
}

/// 插到光标处时和前后的内容隔开：多行的内容（段落、列表、表格）前后空一行，一句话直接插进去
export function placeText(doc: string, from: number, to: number, text: string): string {
  let t = text.replace(/^\n+|\s+$/g, "");
  if (from !== to) {
    // 替换选中的文字：保留选区首尾的空白（三击选中一整行时带着换行）
    const sel = doc.slice(from, to);
    t = (/^\s*/.exec(sel)?.[0] ?? "") + t + (/\s*$/.exec(sel)?.[0] ?? "");
  } else if (/\n/.test(t)) {
    const before = doc.slice(0, from), after = doc.slice(to);
    if (before && !before.endsWith("\n\n")) t = (before.endsWith("\n") ? "\n" : "\n\n") + t;
    if (after && !after.startsWith("\n\n")) t += after.startsWith("\n") ? "\n" : "\n\n";
  }
  return doc.slice(0, from) + t + doc.slice(to);
}

/// 助理的回答整个包在一个 ```markdown 代码块里时去掉外壳
export function unwrapAnswer(text: string): string {
  const m = /^\s*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
  return m ? m[1] : text.trim();
}

/// 侧栏里显示「写到哪里」
export const anchorLabel = (a: NoteAnchor) => {
  if (!a.text) return t("第 {line} 行光标处", { line: a.line });
  const s = a.text.replace(/\s+/g, " ").trim();
  return t("选中的「{text}」", { text: s.length > 16 ? s.slice(0, 16) + "…" : s });
};
