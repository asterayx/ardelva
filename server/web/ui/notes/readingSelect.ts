// 连续双击扩大选区：词 → 段 → 全文 → 回到词。编辑和阅读模式都有，网页和 App 共用；
// 选好后调 onSelected（App 里弹出原生的「拷贝」菜单）
import type { EditorView } from "@codemirror/view";
import { splitFrontmatterBlock } from "../../../src/notes/properties";

export type Picked = { text: string; from: number; to: number; x: number; top: number; bottom: number; level: number; readOnly: boolean };

type Range = { from: number; to: number };
const LEVELS = 3; // 词、段、全文

const wordSeg = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

/// 段落：pos 所在的连续非空行
function paragraph(view: EditorView, pos: number): Range {
  const doc = view.state.doc;
  let a = doc.lineAt(pos), b = a;
  if (!a.text.trim()) return { from: a.from, to: a.to };
  while (a.number > 1 && doc.line(a.number - 1).text.trim()) a = doc.line(a.number - 1);
  while (b.number < doc.lines && doc.line(b.number + 1).text.trim()) b = doc.line(b.number + 1);
  return { from: a.from, to: b.to };
}

function word(view: EditorView, pos: number, seg: Intl.Segmenter | null, within: Range): Range {
  const text = view.state.doc.sliceString(within.from, within.to);
  const off = pos - within.from;
  if (seg) {
    for (const s of seg.segment(text)) {
      const end = s.index + s.segment.length;
      if (off >= s.index && off < end || (off === text.length && end === text.length)) {
        if (!(s as { isWordLike?: boolean }).isWordLike) break;
        return { from: within.from + s.index, to: end + within.from };
      }
    }
  }
  // 不支持分词时：按空白和标点切
  const re = /[\s\p{P}]/u;
  let a = off, b = off;
  while (a > 0 && !re.test(text[a - 1])) a--;
  while (b < text.length && !re.test(text[b])) b++;
  return { from: within.from + a, to: within.from + Math.max(b, a + 1) };
}

function levelRange(view: EditorView, pos: number, level: number): Range {
  const doc = view.state.doc;
  if (level === 0) return word(view, pos, wordSeg, doc.lineAt(pos));
  if (level === 1) return paragraph(view, pos);
  return bodyRange(view);
}

/// 全文：去掉开头的属性（frontmatter）
export function bodyRange(view: EditorView): Range {
  const doc = view.state.doc;
  const body = Math.min(splitFrontmatterBlock(doc.toString())?.end ?? 0, doc.length);
  return { from: body, to: doc.length };
}

/// 装一次（整个页面）；返回取消的函数
export function readingSelect(getView: () => EditorView | null, onSelected?: (p: Picked) => void): () => void {
  let last: { range: Range; level: number; doc: unknown } | null = null;
  // pos：第一下点在哪里（记下来，因为选区收起后实时预览的行会变高变矮，第二下点到的位置可能已经挪了）
  let tap: { t: number; x: number; y: number; pos: number | null } | null = null;

  const select = (view: EditorView, x: number, y: number, at: number | null) => {
    const pos = at !== null && at <= view.state.doc.length ? at : view.posAtCoords({ x, y });
    if (pos === null) return;
    if (last && last.doc !== view.state.doc) last = null; // 改过文字，位置不算数了
    let level = 0;
    if (last && pos >= last.range.from && pos <= last.range.to) level = (last.level + 1) % LEVELS;
    let r = levelRange(view, pos, level);
    // 和上一级一样大（这一句只有这个词等）：直接到再大一级
    for (let i = 0; last && level !== 0 && i < LEVELS && r.from === last.range.from && r.to === last.range.to; i++) {
      level = (level + 1) % LEVELS;
      r = levelRange(view, pos, level);
    }
    last = { range: r, level, doc: view.state.doc };
    view.dispatch({ selection: { anchor: r.from, head: r.to } });
    const a = view.coordsAtPos(r.from), b = view.coordsAtPos(r.to, -1);
    const top = Math.min(a?.top ?? y, b?.top ?? y), bottom = Math.max(a?.bottom ?? y, b?.bottom ?? y);
    onSelected?.({ text: view.state.sliceDoc(r.from, r.to), from: r.from, to: r.to, x, top, bottom, level, readOnly: view.state.readOnly });
  };

  // 双击：手机上用两次点按的间隔判断（WKWebView 不一定发 dblclick）
  const onUp = (e: PointerEvent) => {
    const view = getView();
    if (!view || !view.dom.contains(e.target as Node) || (e.target as HTMLElement | null)?.closest?.("a, button, input, select, .cm-link, .cm-tag, .cm-task, .cm-task-date")) { tap = null; return; }
    const now = e.timeStamp;
    if (tap && now - tap.t < 350 && Math.abs(e.clientX - tap.x) < 30 && Math.abs(e.clientY - tap.y) < 30) {
      const at = tap.pos;
      tap = null;
      e.preventDefault();
      const { clientX: x, clientY: y } = e;
      // 手机编辑时系统自己也会在双击时选词：等它选完再改成我们的选区
      if (e.pointerType !== "mouse" && !view.state.readOnly) setTimeout(() => select(view, x, y, at), 40);
      else select(view, x, y, at);
      return;
    }
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    tap = { t: now, x: e.clientX, y: e.clientY, pos };
    // 单击别处：取消扩选
    if (last && (pos === null || pos < last.range.from || pos > last.range.to)) last = null;
  };
  // 有 dblclick 时别让 CodeMirror 自己选词（选区由上面决定）
  const onDbl = (e: MouseEvent) => {
    const view = getView();
    if (view?.dom.contains(e.target as Node) && !(e.target as HTMLElement | null)?.closest?.("a, button, input, select, .cm-link, .cm-tag, .cm-task, .cm-task-date")) { e.preventDefault(); e.stopPropagation(); }
  };
  document.addEventListener("pointerup", onUp, true);
  document.addEventListener("dblclick", onDbl, true);
  return () => {
    document.removeEventListener("pointerup", onUp, true);
    document.removeEventListener("dblclick", onDbl, true);
  };
}
