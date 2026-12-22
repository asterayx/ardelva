// 「写到这里」：点 ✨（或 ⌘J）时记下选中的文字或光标位置，助理的回答回来后写回这个位置。
// 自动写回只接受点选时的原文版本，绝不按同名文字猜测位置。
import { t } from "./i18n";
import type { EditorView } from "@codemirror/view";

export interface NoteAnchor {
  original: string;
  from: number;
  to: number;
  /// 选中的文字（光标时为空）
  text: string;
  /// 前后的原文（发给助理当上下文）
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
    original: doc.toString(), from, to,
    text: doc.sliceString(from, to),
    before: doc.sliceString(Math.max(0, from - CONTEXT), from),
    after: doc.sliceString(to, Math.min(doc.length, to + CONTEXT)),
    line: doc.lineAt(from).number,
  };
}

export function resolveAnchor(doc: string, a: NoteAnchor): { from: number; to: number } | null {
  return doc === a.original ? { from: a.from, to: a.to } : null;
}

/// 网页和 Apple 内置编辑器共用：在提交修改的同一刻比较原文，选中整个替换结果。
export function applyNoteEdit(view: EditorView, original: string, from: number, to: number, insert: string): boolean {
  if (view.state.readOnly || view.state.doc.toString() !== original || from < 0 || from > to || to > original.length) return false;
  insert = insert.replace(/\r\n?/g, "\n");
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from, head: from + insert.length },
    scrollIntoView: true, userEvent: "input.ai",
  });
  return true;
}

/// 以这些开头的行是标题、列表、引用、表格、代码块等：插在行首会把它们变成普通文字
const BLOCK_START = /^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||```|~~~|\$\$)/;
/// 以这些开头的行接一句话会变成这一行的一部分（标题、表格行、代码块的边界），要另起一段
const CLOSED_LINE = /^(#{1,6}\s|\||```|~~~|\$\$)/;

/// 插到光标处时和前后的内容隔开：多行的内容（段落、列表、表格）前后空一行；一句话直接插进去，
/// 但光标在标题、列表、表格等的行首，或者标题、表格行的行尾时，单独成一段
export function placeText(doc: string, from: number, to: number, text: string): string {
  let t = text.replace(/^\n+|\s+$/g, "");
  const before = doc.slice(0, from), after = doc.slice(to);
  const lineStart = before.lastIndexOf("\n") + 1, lineEnd = after.indexOf("\n");
  const line = doc.slice(lineStart, lineEnd < 0 ? doc.length : to + lineEnd);
  const block = /\n/.test(t)
    || (from === lineStart && BLOCK_START.test(line))
    || (to === lineStart + line.length && CLOSED_LINE.test(line));
  if (from !== to) {
    // 替换选中的文字：保留选区首尾的空白（三击选中一整行时带着换行）
    const sel = doc.slice(from, to);
    t = (/^\s*/.exec(sel)?.[0] ?? "") + t + (/\s*$/.exec(sel)?.[0] ?? "");
  } else if (block) {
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
