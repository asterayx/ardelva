// CodeMirror 6 的「实时预览」（类似 Obsidian）：光标不在的那几行隐藏 Markdown 标记，
// 显示成排好版的样子（标题变大、粗体斜体、链接、引用、列表圆点、勾选框、分隔线、图片）；
// 光标移到哪一行，那一行就露出原文可以直接改（设置里可以改成只露出光标碰到的那个标记，露出的标记显示得淡一些）。[[双链]] 显示成可点的链接，![[图片]] 直接显示图片，
// 表格（光标不在表格里时）显示成真正的表格。跨行的块（表格、嵌入、公式块、Mermaid、注释块、折叠的提示框）在 blocks.ts。
// 行内另外处理：==高亮==、$公式$、[^脚注]、%%注释%%、提示框 > [!note] 的样式。
import { isExternalLink, openExternal } from "../../lib/links";
import {
  extractSvgDimensions,
  extractSvgTitle,
  normalizeSvgSource,
  parseSafeAnchorOpen,
  parseSafeImgTag,
  SAFE_INLINE_TAGS,
  SPAN_RE,
  safeStyle,
} from "../../../src/notes/safeHtml";
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Range } from "@codemirror/state";
import type { NoteMeta } from "../../lib/notes";
import { blockPreview, CALLOUT, decodeSafe, IMG_EXT, refreshPreview, renderMath, toggleCallout, calloutToggled } from "./blocks";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { FIELD_SIGN, parseTaskLine, toggleTask, type DateField } from "../../../src/notes/todo";
import { localToday, pickDate, relDateLabel, useTodos } from "../../lib/todo";
import { lang, t as tr } from "../../lib/i18n";
import { bulletGlyph, hierarchicalLabel } from "../../../src/notes/lists";
import { parseImageSpec, updateImageWidthMarkdown, type ImageSizeSpec } from "./editorEnhancements";
export { parseImageSpec, updateImageWidthMarkdown, type ImageSizeSpec, refreshPreview };

export interface LiveOptions {
  library?:{table:import("./ViewSource").EmbedSource;list():NoteMeta[];read(id:string):Promise<{note:NoteMeta;content:string|null}>};
  nativeCopy?: (text: string) => void;
  /// 点了 [[双链]] 或指向笔记的链接
  openLink(target: string): void;
  /// 链接目标是否存在（不存在的显示成虚线，点了新建）
  exists(target: string): boolean;
  /// 图片：返回可以放进 <img> 的地址（附件需要带登录信息下载，所以是异步的）
  imageURL(target: string): Promise<string | null> | null;
  /// 图片资源身份键（包含文件 ID/hash/rev），用于同步或同名替换后失效旧预览
  imageKey?: (target: string) => string;
  /// 正在编辑的笔记（嵌入时按它解析相对链接）
  host?: () => NoteMeta | null;
  /// 光标附近露出多少原文：line = 光标所在的整行（默认），element = 只露出光标碰到的那个标记（加粗、链接、标题的 # …）
  reveal?: () => RevealMode;
  /// 点图片放大查看（灯箱）
  onImageClick?: (url: string, alt: string) => void;
}

export type RevealMode = "line" | "element";

const hidden = Decoration.replace({});
const markSrc = Decoration.mark({ class: "cm-mark-src" });

/// 代码块顶栏里可选的语言（空 = 纯文本）；原文里写的别的语言也保留显示
export const CODE_LANGS: [string, string][] = [
  ["", tr("纯文本")], ["js", "JavaScript"], ["ts", "TypeScript"], ["python", "Python"], ["java", "Java"], ["go", "Go"], ["rust", "Rust"],
  ["c", "C"], ["cpp", "C++"], ["csharp", "C#"], ["swift", "Swift"], ["kotlin", "Kotlin"], ["php", "PHP"], ["ruby", "Ruby"],
  ["sql", "SQL"], ["bash", "Shell"], ["json", "JSON"], ["yaml", "YAML"], ["xml", "XML"], ["html", "HTML"], ["css", "CSS"],
  ["svg", "SVG"], ["markdown", "Markdown"], ["mermaid", tr("Mermaid 图")],
];
const FENCE = /^(\s*)(`{3,}|~{3,})[ \t]*([^\s`]*)/;

/// 代码块的顶栏（光标不在开头那行 ``` 时代替它显示）：选语言（改的是 ``` 后面的语言名）、复制代码
class CodeHeaderWidget extends WidgetType {
  constructor(readonly lang: string, readonly nativeCopy?: (text: string) => void) { super(); }
  eq(o: CodeHeaderWidget) { return o.lang === this.lang && o.nativeCopy === this.nativeCopy; }
  toDOM(view: EditorView) {
    const d = document.createElement("span");
    d.className = "cm-code-head";
    const fenceLine = () => { try { return view.state.doc.lineAt(view.posAtDOM(d)); } catch { return null; } };
    const sel = document.createElement("select");
    sel.title = tr("代码的语言（决定高亮）");
    const known = CODE_LANGS.some(([v]) => v === this.lang.toLowerCase());
    for (const [v, label] of known ? CODE_LANGS : [...CODE_LANGS, [this.lang, this.lang] as [string, string]]) {
      const op = document.createElement("option");
      op.value = v;
      op.textContent = label;
      sel.append(op);
    }
    sel.value = known ? this.lang.toLowerCase() : this.lang;
    sel.addEventListener("mousedown", (e) => e.stopPropagation());
    sel.addEventListener("change", () => {
      const l = fenceLine();
      const m = l && FENCE.exec(l.text);
      if (!l || !m) return;
      const from = l.from + m[1].length + m[2].length;
      view.dispatch({ changes: { from, to: l.from + m[0].length, insert: sel.value } });
    });
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = tr("复制");
    copy.title = tr("复制这段代码");
    copy.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    let reset: number | undefined;
    copy.setAttribute("aria-live", "polite");
    copy.addEventListener("click", async (e) => {
      e.preventDefault(); e.stopPropagation();
      const l = fenceLine();
      const m = l && FENCE.exec(l.text);
      if (!l || !m) return;
      const doc = view.state.doc;
      const lines: string[] = [];
      for (let n = l.number + 1; n <= doc.lines; n++) {
        const t = doc.line(n).text;
        if (t.trimStart().startsWith(m[2])) break;
        lines.push(t);
      }
      window.clearTimeout(reset);
      try {
        const code = lines.join("\n");
        if (this.nativeCopy) this.nativeCopy(code);
        else await navigator.clipboard.writeText(code);
        copy.textContent = tr("已复制");
      } catch {
        copy.textContent = tr("复制失败，请手动复制");
      }
      reset = window.setTimeout(() => { copy.textContent = tr("复制"); }, 2000);
    });
    d.append(sel, copy);
    return d;
  }
  ignoreEvent() { return true; }
}

/// 无序列表的圆点：按嵌套层级 ● ○ ■ 循环
class BulletWidget extends WidgetType {
  constructor(readonly level: number) { super(); }
  eq(o: BulletWidget) { return o.level === this.level; }
  toDOM() {
    const s = document.createElement("span");
    s.className = `cm-bullet cm-bullet-${((this.level - 1) % 3) + 1}`;
    s.textContent = bulletGlyph(this.level);
    return s;
  }
}

/// 有序列表的编号：同一级 1. 2. 3.，嵌套在有序列表里的显示成 1.1、1.2.1（原文仍是「1.」）
class OrderedWidget extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(o: OrderedWidget) { return o.label === this.label; }
  toDOM() { const s = document.createElement("span"); s.className = "cm-olnum"; s.textContent = this.label; return s; }
}

/// 列表行开头（缩进 + 圆点 / 编号 + 空格）换成一块固定宽度：整行再用同样宽度做悬挂缩进，折行后的文字和第一行的文字对齐
class ListLeadWidget extends WidgetType {
  constructor(readonly width: number, readonly inner: WidgetType) { super(); }
  eq(o: ListLeadWidget) { return o.width === this.width && o.inner.constructor === this.inner.constructor && o.inner.eq(this.inner as never); }
  toDOM(view: EditorView) {
    const s = document.createElement("span");
    s.className = "cm-list-lead";
    s.style.width = `${this.width}em`;
    s.appendChild(this.inner.toDOM(view));
    return s;
  }
}
/// 每层缩进的宽度（em）
const LIST_STEP = 1.5;
/// 列表开头那块的宽度（em）：前面几层缩进 + 圆点或编号
function listLeadWidth(depth: number, label: string | null): number {
  const mark = label === null ? 1.5 : Math.max(1.5, Math.round((label.length * 0.56 + 0.5) * 100) / 100);
  return Math.max(0, depth - 1) * LIST_STEP + mark;
}

type TreeNode = NonNullable<ReturnType<ReturnType<typeof syntaxTree>["resolve"]>>;
/// 列表项的嵌套层级（外面套了几层列表）
function listDepth(item: TreeNode | null): number {
  let n = 0;
  for (let p = item?.parent ?? null; p; p = p.parent) if (p.name === "BulletList" || p.name === "OrderedList") n++;
  return n;
}
/// 有序列表项的编号 = 这组第一项的编号 + 前面有几项（和阅读视图一致）
function itemNumber(item: TreeNode, doc: EditorState["doc"]): number {
  let i = 0, first: TreeNode = item;
  for (let p = item.prevSibling; p; p = p.prevSibling) if (p.name === "ListItem") { i++; first = p; }
  const m = /^\s*(\d+)/.exec(doc.sliceString(first.from, Math.min(first.to, first.from + 12)));
  return (m ? Number(m[1]) : 1) + i;
}
/// 从外到内各层有序列表的编号（中间隔着无序列表的跳过）：[1, 2, 1] → 1.2.1
function orderedPath(item: TreeNode, doc: EditorState["doc"]): number[] {
  const path: number[] = [];
  for (let it: TreeNode | null = item; it; it = it.parent) {
    if (it.name === "ListItem" && it.parent?.name === "OrderedList") path.unshift(itemNumber(it, doc));
  }
  return path;
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) { super(); }
  eq(o: CheckboxWidget) { return o.checked === this.checked; }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-task";
    box.checked = this.checked;
    // 读屏软件读出这条待办的内容（去掉日期、优先级这些标记）
    const line = view.state.doc.lineAt(Math.min(this.pos, view.state.doc.length)).text;
    box.setAttribute("aria-label", parseTaskLine(line)?.text.trim() || tr("完成"));
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      // 不让浏览器自己切换勾选状态：重复待办在上面插入新行后，这个位置的勾选框仍是「未完成」，由文档决定
      e.preventDefault();
      // 用实时 DOM 位置而非构造时快照 pos，避免上方打字后销毁重建所有下方复选框
      const livePos = view.posAtDOM(box);
      const l = view.state.doc.lineAt(livePos);
      const res = parseTaskLine(l.text) ? toggleTask(l.text, 0, todayStr()) : null;
      if (res) view.dispatch({ changes: { from: l.from, to: l.to, insert: res.text }, userEvent: "input.task" });
      else view.dispatch({ changes: { from: livePos + 1, to: livePos + 2, insert: this.checked ? " " : "x" } });
    });
    return box;
  }
  ignoreEvent() { return false; }
}

const todayStr = () => (useTodos.getState().loaded ? useTodos.getState().today : localToday());
const SIGN_FIELD: Record<string, DateField> = { "📅": "due", "📆": "due", "🗓": "due", "⏳": "scheduled", "⌛": "scheduled", "🛫": "start", "✅": "done", "➕": "created", "❌": "cancelled" };
const FIELD_TITLE: Record<DateField, string> = { due: "到期：{date}", scheduled: "计划：{date}", start: "开始：{date}", done: "完成：{date}", created: "创建：{date}", cancelled: "取消：{date}" };

/// 待办里的日期：显示成小标签（今天 / 明天 / 12月10日 周四），过期标红；点到期、计划、开始日期弹出日期选择器
class TaskDateWidget extends WidgetType {
  readonly rawLen: number;
  constructor(readonly field: DateField, readonly date: string, readonly done: boolean, from: number, to: number) {
    super();
    this.rawLen = to - from;
  }
  eq(o: TaskDateWidget) { return o.field === this.field && o.date === this.date && o.done === this.done && o.rawLen === this.rawLen; }
  toDOM(view: EditorView) {
    const today = todayStr();
    const el = document.createElement("span");
    const rel = relDateLabel(this.date, today);
    const late = !this.done && (this.field === "due" ? this.date < today : false);
    const now = !this.done && this.field === "due" && this.date === today;
    el.className = `cm-task-date f-${this.field}${late ? " late" : ""}${now ? " now" : ""}`;
    el.textContent = `${FIELD_SIGN[this.field]} ${rel}`;
    el.title = tr(FIELD_TITLE[this.field], { date: this.date });
    if (["due", "scheduled", "start"].includes(this.field)) {
      el.classList.add("editable");
      el.title += tr("（点击修改）");
      el.addEventListener("mousedown", (e) => e.preventDefault());
      el.addEventListener("click", (e) => {
        e.preventDefault();
        pickDate(el, this.date, (v) => {
          const liveFrom = view.posAtDOM(el);
          const liveTo = Math.min(view.state.doc.length, liveFrom + this.rawLen);
          // 去掉时连同前面的空格
          const from = !v && liveFrom > 0 && view.state.sliceDoc(liveFrom - 1, liveFrom) === " " ? liveFrom - 1 : liveFrom;
          view.dispatch({ changes: { from, to: liveTo, insert: v ? `${FIELD_SIGN[this.field]} ${v}` : "" }, userEvent: "input.task" });
        });
      });
    }
    return el;
  }
  ignoreEvent() { return false; }
}

class LinkWidget extends WidgetType {
  constructor(readonly label: string, readonly target: string, readonly missing: boolean, readonly open: (t: string) => void) { super(); }
  eq(o: LinkWidget) { return o.label === this.label && o.target === this.target && o.missing === this.missing; }
  toDOM() {
    const a = document.createElement("a");
    a.className = `cm-wikilink-w${this.missing ? " missing" : ""}`;
    a.textContent = this.label;
    a.title = this.missing ? tr("「{name}」还不存在，点击新建", { name: this.target }) : this.target;
    a.addEventListener("mousedown", (e) => e.preventDefault());
    a.addEventListener("click", (e) => { e.preventDefault(); this.open(this.target); });
    return a;
  }
  ignoreEvent() { return false; }
}

class ImageWidget extends WidgetType {
  private cleanupDrag: (() => void) | null = null;
  private disposed = false;
  constructor(
    readonly target: string,
    readonly alt: string,
    readonly src: Promise<string | null> | null,
    readonly width: number | null,
    readonly height: number | null,
    readonly raw: string,
    readonly readOnly: boolean,
    readonly assetKey: string,
    readonly onImageClick?: (url: string, alt: string) => void,
  ) { super(); }
  eq(o: ImageWidget) {
    return o.target === this.target &&
      o.alt === this.alt &&
      o.width === this.width &&
      o.height === this.height &&
      o.raw === this.raw &&
      o.readOnly === this.readOnly &&
      o.assetKey === this.assetKey;
  }
  toDOM(view: EditorView) {
    this.disposed = false;
    const wrap = document.createElement("span");
    wrap.className = "cm-image";
    if (!this.src) {
      wrap.textContent = `🖼 ${tr("{name}（找不到）", { name: this.alt || this.target })}`;
      wrap.classList.add("missing");
      return wrap;
    }
    const frame = document.createElement("span");
    frame.className = "cm-image-frame";
    const img = document.createElement("img");
    img.alt = this.alt;
    img.referrerPolicy = "no-referrer";
    if (this.width) img.style.width = `${this.width}px`;
    if (this.height) img.style.height = `${this.height}px`;
    if (this.width || this.height) img.style.maxHeight = "none";
    img.addEventListener("load", () => {
      // 无显式像素宽高的 SVG（仅 viewBox 或 width="100%"）在 display:inline-block 容器里会塌缩成 0px：
      // 加载后检测到渲染宽为 0 时切到块级自适应宽度
      if (!this.width && !this.height && img.getBoundingClientRect().width === 0) {
        frame.classList.add("svg-fluid");
      }
      view.requestMeasure();
    });
    img.addEventListener("error", () => view.requestMeasure());
    let loadedUrl = "";
    img.addEventListener("click", (e) => {
      if (!loadedUrl || !this.onImageClick) return;
      e.preventDefault();
      e.stopPropagation();
      this.onImageClick(loadedUrl, this.alt || this.target);
    });
    frame.appendChild(img);

    // 悬停右侧拖拽调宽（支持鼠标与触屏 Pointer Events，只读或 HTML <img> 标签时隐藏）
    if (!this.readOnly && !view.state.readOnly && this.raw.startsWith("![")) {
      const handle = document.createElement("span");
      handle.className = "cm-image-resize";
      handle.title = tr("拖动调整图片宽度");
      handle.addEventListener("pointerdown", (e) => {
        if (view.state.readOnly) return;
        e.preventDefault();
        e.stopPropagation();
        this.cleanupDrag?.();
        const pointerId = e.pointerId;
        const startX = e.clientX;
        const startW = img.getBoundingClientRect().width || this.width || 320;
        const maxW = Math.max(240, view.contentDOM.clientWidth - 16);
        let curW = startW;
        wrap.classList.add("resizing");
        frame.classList.remove("svg-fluid");
        try { handle.setPointerCapture(pointerId); } catch { /* ignore */ }

        const onMove = (mv: PointerEvent) => {
          if (mv.pointerId !== pointerId) return;
          curW = Math.max(80, Math.min(maxW, Math.round(startW + (mv.clientX - startX))));
          img.style.width = `${curW}px`;
          img.style.height = "";
          img.style.maxHeight = "none";
          view.requestMeasure();
        };
        const stop = (commitResize: boolean) => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
          window.removeEventListener("blur", onCancel);
          try { if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId); } catch { /* ignore */ }
          wrap.classList.remove("resizing");
          this.cleanupDrag = null;
          if (!commitResize || view.state.readOnly || Math.abs(curW - startW) < 4) return;
          try {
            const from = view.posAtDOM(wrap);
            if (view.state.doc.sliceString(from, from + this.raw.length) === this.raw) {
              const next = updateImageWidthMarkdown(this.raw, curW);
              if (next !== this.raw) {
                view.dispatch({ changes: { from, to: from + this.raw.length, insert: next }, userEvent: "input.image" });
              }
            }
          } catch { /* 节点已不在文档中 */ }
        };
        const onUp = (ev: PointerEvent) => { if (ev.pointerId === pointerId) stop(true); };
        const onCancel = () => stop(false);
        this.cleanupDrag = onCancel;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        window.addEventListener("blur", onCancel);
      });
      frame.appendChild(handle);
    }

    wrap.appendChild(frame);
    void this.src.then((u) => {
      if (this.disposed) return;
      if (u) {
        loadedUrl = u;
        img.src = u;
        if (this.onImageClick) img.classList.add("zoomable");
      } else {
        wrap.textContent = `🖼 ${tr("{name}（找不到）", { name: this.target })}`;
        wrap.classList.add("missing");
        view.requestMeasure();
      }
    }).catch(() => undefined);
    return wrap;
  }
  destroy() {
    this.disposed = true;
    this.cleanupDrag?.();
    this.cleanupDrag = null;
  }
  ignoreEvent() { return true; }
}

/// 正文里的 <br> / <br/>：不改文档行号，用视觉换行占位
class BrWidget extends WidgetType {
  eq() { return true; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-br";
    return s;
  }
}

/// 行内内联的 <svg>…</svg>：始终用 <img src="blob:image/svg+xml"> 渲染
class InlineSvgSpanWidget extends WidgetType {
  private url: string | null = null;
  constructor(
    readonly svg: string,
    readonly title: string,
    readonly onImageClick?: (url: string, alt: string) => void,
  ) { super(); }
  eq(o: InlineSvgSpanWidget) { return o.svg === this.svg && o.title === this.title; }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-svg-inline";
    const dims = extractSvgDimensions(this.svg);
    const img = document.createElement("img");
    this.url = URL.createObjectURL(new Blob([this.svg], { type: "image/svg+xml" }));
    img.src = this.url;
    img.alt = this.title || tr("SVG 图");
    if (dims.width) img.width = dims.width;
    if (dims.height) img.height = dims.height;
    if (dims.fluid) {
      img.style.width = dims.viewBoxWidth ? `${Math.min(Math.round(dims.viewBoxWidth), 960)}px` : "100%";
      img.style.maxWidth = "100%";
      img.style.height = "auto";
    }
    img.addEventListener("load", () => view.requestMeasure());
    if (this.onImageClick) {
      img.classList.add("zoomable");
      img.addEventListener("click", (e) => {
        if (!this.url) return;
        e.preventDefault();
        e.stopPropagation();
        this.onImageClick?.(this.url, this.title || tr("SVG 图"));
      });
    }
    wrap.append(img);
    return wrap;
  }
  destroy() {
    if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
  }
  ignoreEvent() { return true; }
}

/// 空的 <span style>（比如色块）：按样式画出来
class StyledSpanWidget extends WidgetType {
  constructor(readonly style: string) { super(); }
  eq(o: StyledSpanWidget) { return o.style === this.style; }
  toDOM() { const s = document.createElement("span"); s.setAttribute("style", this.style); s.className = "cm-styled-empty"; return s; }
}

class HrWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement("span"); s.className = "cm-hr-w"; return s; }
}

/// 选区碰到的行（这些行显示原文）
function activeLines(state: EditorState): Set<number> {
  const out = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number, b = state.doc.lineAt(r.to).number;
    for (let i = a; i <= b; i++) out.add(i);
  }
  return out;
}

class MathWidget extends WidgetType {
  constructor(readonly src: string) { super(); }
  eq(o: MathWidget) { return o.src === this.src; }
  toDOM() { const s = document.createElement("span"); s.className = "cm-math"; s.innerHTML = renderMath(this.src, false); return s; }
  ignoreEvent() { return false; }
}

class FootnoteWidget extends WidgetType {
  constructor(readonly label: string, readonly text: string | null, readonly defPos: number | null) { super(); }
  eq(o: FootnoteWidget) { return o.label === this.label && o.text === this.text && o.defPos === this.defPos; }
  toDOM(view: EditorView) {
    const s = document.createElement("sup");
    s.className = `cm-footnote${this.text === null ? " missing" : ""}${this.defPos !== null ? " clickable" : ""}`;
    s.textContent = this.label;
    s.title = this.text ?? tr("没有找到这条脚注的内容（在文末写「[^{label}]: 内容」）", { label: this.label });
    if (this.defPos !== null) {
      const targetPos = this.defPos;
      s.setAttribute("role", "button");
      s.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      s.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        view.dispatch({ effects: EditorView.scrollIntoView(Math.min(targetPos, view.state.doc.length), { y: "center" }) });
      });
    }
    return s;
  }
  ignoreEvent() { return false; }
}

class FootnoteDefWidget extends WidgetType {
  constructor(readonly label: string, readonly refPos: number | null) { super(); }
  eq(o: FootnoteDefWidget) { return o.label === this.label && o.refPos === this.refPos; }
  toDOM(view: EditorView) {
    const s = document.createElement("span");
    s.className = `cm-footnote-def-badge${this.refPos !== null ? " clickable" : ""}`;
    s.textContent = `${this.label}.`;
    if (this.refPos !== null) {
      const targetPos = this.refPos;
      s.setAttribute("role", "button");
      s.title = tr("跳回正文中的引用");
      s.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      s.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        view.dispatch({ effects: EditorView.scrollIntoView(Math.min(targetPos, view.state.doc.length), { y: "center" }) });
      });
    }
    return s;
  }
  ignoreEvent() { return false; }
}

const CALLOUT_ICON: Record<string, [string, string]> = {
  note: ["✎", "blue"], info: ["ℹ", "blue"], todo: ["☐", "blue"],
  abstract: ["≡", "teal"], summary: ["≡", "teal"], tldr: ["≡", "teal"],
  tip: ["💡", "cyan"], hint: ["💡", "cyan"], important: ["❗", "cyan"],
  success: ["✓", "green"], check: ["✓", "green"], done: ["✓", "green"],
  question: ["?", "yellow"], help: ["?", "yellow"], faq: ["?", "yellow"],
  warning: ["⚠", "orange"], caution: ["⚠", "orange"], attention: ["⚠", "orange"],
  failure: ["✗", "red"], fail: ["✗", "red"], missing: ["✗", "red"], danger: ["⚡", "red"], error: ["⚡", "red"], bug: ["🐞", "red"],
  example: ["◆", "purple"], quote: ["❝", "gray"], cite: ["❝", "gray"],
};
const CALLOUT_NAME: Record<string, string> = {
  note: "笔记", info: "信息", todo: "待办", abstract: "摘要", summary: "摘要", tldr: "摘要", tip: "提示", hint: "提示", important: "重要",
  success: "完成", check: "完成", done: "完成", question: "问题", help: "问题", faq: "常见问题", warning: "注意", caution: "注意", attention: "注意",
  failure: "失败", fail: "失败", missing: "缺失", danger: "危险", error: "错误", bug: "缺陷", example: "例子", quote: "引用", cite: "引用",
};
export function calloutStyle(type: string): { icon: string; color: string; name: string } {
  const t = type.toLowerCase();
  const [icon, color] = CALLOUT_ICON[t] ?? ["✎", "blue"];
  return { icon, color, name: lang === "zh" ? CALLOUT_NAME[t] ?? type : type.charAt(0).toUpperCase() + type.slice(1) };
}

class CalloutTitleWidget extends WidgetType {
  constructor(readonly type: string, readonly title: string, readonly fold: "" | "open" | "closed", readonly pos: number) { super(); }
  eq(o: CalloutTitleWidget) { return o.type === this.type && o.title === this.title && o.fold === this.fold; }
  toDOM(view: EditorView) {
    const st = calloutStyle(this.type);
    const s = document.createElement("span");
    s.className = "cm-callout-title-w";
    const icon = document.createElement("span");
    icon.className = "cm-callout-icon";
    icon.textContent = st.icon;
    s.append(icon, this.title ? "" : st.name);
    if (this.fold) {
      const b = document.createElement("button");
      b.className = "cm-callout-fold";
      b.textContent = this.fold === "closed" ? "▸" : "▾";
      b.title = this.fold === "closed" ? tr("展开") : tr("收起");
      b.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const lineFrom = view.state.doc.lineAt(view.posAtDOM(s)).from;
        view.dispatch({ effects: toggleCallout.of(lineFrom) });
      });
      s.prepend(b);
    }
    return s;
  }
  ignoreEvent() { return false; }
}

interface FootnoteIndex {
  defs: Map<string, { text: string; pos: number }>;
  refs: Map<string, number>;
}
/// 文中的脚注定义与首个引用位置（按文档 Text 对象 WeakMap 缓存，避免光标移动反复 doc.toString()）
const fnCache = new WeakMap<EditorState["doc"], FootnoteIndex>();
function footnoteIndex(doc: EditorState["doc"]): FootnoteIndex {
  const cached = fnCache.get(doc);
  if (cached) return cached;
  const defs = new Map<string, { text: string; pos: number }>();
  const refs = new Map<string, number>();
  let pos = 0;
  const iter = doc.iterLines();
  while (!iter.next().done) {
    const line = iter.value;
    const m = /^\[\^([^\]\s]+)\]:[ \t]*(.*)$/.exec(line);
    if (m) {
      if (!defs.has(m[1])) defs.set(m[1], { text: m[2], pos });
    } else if (line.includes("[^")) {
      for (const rm of line.matchAll(/\[\^([^\]\s]+)\](?!:)/g)) {
        if (!refs.has(rm[1])) refs.set(rm[1], pos + (rm.index ?? 0));
      }
    }
    pos += line.length + 1;
  }
  const idx = { defs, refs };
  fnCache.set(doc, idx);
  return idx;
}

/// 统计引用行开头的 `>` 嵌套层数（1..4）
function quoteDepth(text: string): number {
  const m = /^[ \t]*(?:>[ \t]*)+/.exec(text);
  if (!m) return 1;
  let d = 0;
  for (const ch of m[0]) if (ch === ">") d++;
  return Math.max(1, Math.min(4, d));
}

function build(view: EditorView, o: LiveOptions): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const active = activeLines(state);
  const focused = view.hasFocus && !state.readOnly;
  const isActive = (pos: number) => focused && active.has(doc.lineAt(pos).number);
  const mode = o.reveal?.() ?? "line";
  /// [a, b] 这段标记要不要露出原文：line 模式看整行，element 模式看选区碰没碰到这一段
  const shows = (a: number, b: number) => focused && (mode === "line"
    ? active.has(doc.lineAt(a).number)
    : state.selection.ranges.some((r) => r.from <= b && r.to >= a));
  const decos: Range<Decoration>[] = [];
  /// 露出来的标记显示得淡一些（标题的 # 再小一号），少一点「跳字」
  const faded = (a: number, b: number) => { if (b > a) decos.push(markSrc.range(a, b)); };
  const codeRanges: [number, number][] = [];
  const line = (pos: number, cls: string) => decos.push(Decoration.line({ class: cls }).range(doc.lineAt(pos).from));

  // 开头的 YAML 属性（--- … ---）：小字灰色显示，不按 Markdown 解析（否则「tags: x」加「---」会被当成标题）
  const fm = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(doc.sliceString(0, Math.min(doc.length, 5000)));
  const fmEnd = fm ? fm[0].replace(/\r?\n$/, "").length : 0;
  if (fm) {
    for (let p = 0; p <= fmEnd;) {
      const l = doc.lineAt(p);
      const edge = l.number === 1 || l.to >= fmEnd;
      decos.push(Decoration.line({ class: `cm-frontmatter${edge ? " cm-fm-edge" : ""}` }).range(l.from));
      p = l.to + 1;
    }
    codeRanges.push([0, fmEnd]);
  }

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from, to,
      enter: (n) => {
        if (n.from < fmEnd) return n.to <= fmEnd ? false : undefined;
        const name = n.name;
        const h = /^ATXHeading(\d)$/.exec(name) ?? /^SetextHeading(\d)$/.exec(name);
        if (h) { line(n.from, `cm-h cm-h${h[1]}`); return; }
        switch (name) {
          case "HeaderMark": {
            const parent = n.node.parent?.name ?? "";
            if (parent.startsWith("SetextHeading")) {
              if (!isActive(n.from)) decos.push(hidden.range(doc.lineAt(n.from).from, n.to));
              return;
            }
            // 「## 」连同后面的空格一起隐藏；结尾的 # 也隐藏
            const end = doc.sliceString(n.to, n.to + 1) === " " ? n.to + 1 : n.to;
            if (shows(n.from, end)) { faded(n.from, n.to); return; }
            decos.push(hidden.range(n.from, end));
            return;
          }
          case "EmphasisMark": case "StrikethroughMark": {
            const p = n.node.parent;
            if (shows(p?.from ?? n.from, p?.to ?? n.to)) faded(n.from, n.to);
            else decos.push(hidden.range(n.from, n.to));
            return;
          }
          case "Emphasis": decos.push(Decoration.mark({ class: "cm-em" }).range(n.from, n.to)); return;
          case "StrongEmphasis": decos.push(Decoration.mark({ class: "cm-strong" }).range(n.from, n.to)); return;
          case "Strikethrough": decos.push(Decoration.mark({ class: "cm-strike" }).range(n.from, n.to)); return;
          case "InlineCode": {
            codeRanges.push([n.from, n.to]);
            decos.push(Decoration.mark({ class: "cm-inline-code" }).range(n.from, n.to));
            const marks = n.node.getChildren("CodeMark");
            if (shows(n.from, n.to)) marks.forEach((c) => faded(c.from, c.to));
            else marks.forEach((c) => decos.push(hidden.range(c.from, c.to)));
            return false;
          }
          case "FencedCode": case "CodeBlock": {
            codeRanges.push([n.from, n.to]);
            if (name === "FencedCode") {
              // 光标不在 ``` 那两行时：开头一行换成顶栏（语言、复制），结尾一行隐藏
              const first = doc.lineAt(n.from), lastL = doc.lineAt(n.to);
              const m = FENCE.exec(first.text);
              if (m && !isActive(first.from)) decos.push(Decoration.replace({ widget: new CodeHeaderWidget(m[3], o.nativeCopy) }).range(first.from, first.to));
              if (lastL.number > first.number && FENCE.test(lastL.text) && !isActive(lastL.from) && lastL.to > lastL.from) decos.push(hidden.range(lastL.from, lastL.to));
            }
            for (let p = n.from; p <= n.to;) {
              const l = doc.lineAt(p);
              const edge = name === "FencedCode" && (l.from === doc.lineAt(n.from).from || l.to === doc.lineAt(n.to).to);
              decos.push(Decoration.line({ class: `cm-codeblock${edge ? " cm-codefence" : ""}` }).range(l.from));
              p = l.to + 1;
            }
            return false;
          }
          case "Table": {
            // 光标在表格里时显示原文（表格本身由 tablePreview 渲染），等宽字体方便对齐
            for (let p = n.from; p <= n.to;) { const l = doc.lineAt(p); line(l.from, "cm-table-raw"); p = l.to + 1; }
            return;
          }
          case "Blockquote": {
            const first = doc.lineAt(n.from);
            const co = CALLOUT.exec(first.text);
            if (co) {
              const st = calloutStyle(co[1]);
              const toggled = state.field(calloutToggled, false) ?? [];
              const folded = co[2] === "-" ? !toggled.includes(first.from) : co[2] === "+" ? toggled.includes(first.from) : false;
              for (let p = n.from; p <= n.to;) {
                const l = doc.lineAt(p);
                const edge = (l.number === first.number ? " cm-callout-first" : "") + (l.to >= n.to ? " cm-callout-last" : "") + (folded ? " cm-callout-folded" : "");
                line(l.from, `cm-callout cm-callout-${st.color}${edge}`);
                p = l.to + 1;
              }
              // 标题行：「> [!note]- 标题」→ 图标（+ 折叠按钮）+ 标题
              const markEnd = first.from + co[0].length - co[3].length;
              if (!shows(first.from, markEnd)) {
                const qm = /^\s*>\s*/.exec(first.text)![0].length;
                decos.push(Decoration.replace({ widget: new CalloutTitleWidget(co[1], co[3], co[2] === "-" || co[2] === "+" ? (folded ? "closed" : "open") : "", first.from) }).range(first.from + qm, markEnd));
                if (co[3]) decos.push(Decoration.mark({ class: "cm-callout-title" }).range(markEnd, first.to));
              }
              return;
            }
            // 嵌套引用由最外层 Blockquote 统一按每行 `>` 数量标深度，避免同一行重复叠加装饰
            if (n.node.parent?.name === "Blockquote") return;
            for (let p = n.from; p <= n.to;) {
              const l = doc.lineAt(p);
              const d = quoteDepth(l.text);
              line(l.from, d > 1 ? `cm-quote cm-quote-d${d}` : "cm-quote");
              p = l.to + 1;
            }
            return;
          }
          case "QuoteMark": {
            const l = doc.lineAt(n.from);
            const end = n.to < l.to && doc.sliceString(n.to, n.to + 1) === " " ? n.to + 1 : n.to;
            if (shows(n.from, end)) { faded(n.from, n.to); return; }
            decos.push(hidden.range(n.from, end));
            return;
          }
          case "ListMark": {
            const l = doc.lineAt(n.from);
            const lead = doc.sliceString(l.from, n.from);
            // 只替换这一行的第一个列表标记（前面仅允许空白或引用符 `>`），避免把 `- - test` 的第二个 `-` 也换成圆点
            if (!/^[ \t>]*$/.test(lead)) return;
            const text = doc.sliceString(n.from, n.to);
            const item = n.node.parent;
            const task = item?.getChild("Task");
            if (task) {
              // 「- [ ] 」：隐藏圆点，勾选框由 TaskMarker 显示
              if (!shows(n.from, Math.min(task.from + 4, l.to))) decos.push(hidden.range(n.from, Math.min(n.to + 1, task.from, l.to)));
              return;
            }
            const nextCh = n.to < l.to ? doc.sliceString(n.to, n.to + 1) : "";
            const hasTrailSpace = nextCh === " " || nextCh === "\t";
            const markEnd = hasTrailSpace ? Math.min(n.to + 1, l.to) : n.to;
            if (!item || shows(l.from, markEnd)) return;
            const depth = listDepth(item);
            let inner: WidgetType | null = null, label: string | null = null;
            if (/^[-*+]$/.test(text)) inner = new BulletWidget(depth);
            else if (item.parent?.name === "OrderedList") {
              const delim = text.slice(-1) === ")" ? ")" : ".";
              label = hierarchicalLabel(orderedPath(item, doc), delim);
              inner = new OrderedWidget(label);
            }
            if (!inner) return;
            // 列表标记在行首（只有缩进在前面）时：缩进、标记和后面的空格合成一块，整行悬挂缩进；替换区间严格不超过行尾 l.to
            if (/^[ \t]*$/.test(lead) && (hasTrailSpace || n.to === l.to)) {
              const w = listLeadWidth(depth, label);
              decos.push(Decoration.replace({ widget: new ListLeadWidget(w, inner) }).range(l.from, Math.min(markEnd, l.to)));
              decos.push(Decoration.line({ class: "cm-li", attributes: { style: `padding-left: ${w}em; text-indent: -${w}em` } }).range(l.from));
            } else {
              decos.push(Decoration.replace({ widget: inner }).range(n.from, Math.min(n.to, l.to)));
            }
            return;
          }
          case "TaskMarker": {
            const l = doc.lineAt(n.from);
            const checked = /x/i.test(doc.sliceString(n.from, n.to));
            if (checked) {
              if (n.to < l.to) decos.push(Decoration.mark({ class: "cm-task-done" }).range(n.to, l.to));
            }
            // 和前面的「- 」一起露出（ListMark 那里用的是同一段范围）
            const lead = n.node.parent?.parent?.getChild("ListMark")?.from ?? n.from;
            if (!shows(lead, Math.min(n.to + 1, l.to))) decos.push(Decoration.replace({ widget: new CheckboxWidget(checked, n.from) }).range(n.from, n.to));
            return;
          }
          case "HorizontalRule":
            if (!isActive(n.from)) decos.push(Decoration.replace({ widget: new HrWidget() }).range(n.from, n.to));
            return;
          case "Link": case "Image": {
            const marks = n.node.getChildren("LinkMark");
            const url = n.node.getChild("URL");
            if (!url || marks.length < 2) return;
            const href = doc.sliceString(url.from, url.to);
            const label = doc.sliceString(marks[0].to, marks[1].from);
            if (name === "Image") {
              if (shows(n.from, n.to)) return;
              const isExt = /^https?:/i.test(href);
              const decoded = isExt ? href : decodeSafe(href);
              const src = isExt ? (o.library ? null : Promise.resolve(href)) : o.imageURL(decoded);
              const key = isExt ? `ext:${href}` : (o.imageKey?.(decoded) ?? `local:${decoded}:${src ? "1" : "0"}`);
              const spec = parseImageSpec(label);
              decos.push(Decoration.replace({ widget: new ImageWidget(href, spec.alt, src, spec.width, spec.height, doc.sliceString(n.from, n.to), state.readOnly, key, o.onImageClick) }).range(n.from, n.to));
              return false;
            }
            decos.push(Decoration.mark({ class: "cm-link", attributes: { "data-href": href } }).range(marks[0].to, marks[1].from));
            if (shows(n.from, n.to)) {
              faded(n.from, marks[0].to);
              faded(marks[1].from, n.to);
            } else {
              decos.push(hidden.range(n.from, marks[0].to));
              decos.push(hidden.range(marks[1].from, n.to));
            }
            return false;
          }
          case "URL":
            decos.push(Decoration.mark({ class: "cm-link", attributes: { "data-href": doc.sliceString(n.from, n.to) } }).range(n.from, n.to));
            return;
        }
      },
    });

    // [[双链]]、![[嵌入]]、#标签（语法树不认识，按行匹配；跳过代码）
    const text = doc.sliceString(from, to);
    const inCode = (a: number) => codeRanges.some(([x, y]) => a >= x && a < y);
    for (const m of text.matchAll(/(!?)\[\[([^\[\]\n]+?)\]\]/g)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a)) continue;
      const pipe = m[2].indexOf("|");
      const raw = pipe >= 0 ? m[2].slice(0, pipe) : m[2];
      const alias = pipe >= 0 ? m[2].slice(pipe + 1) : undefined;
      const target = raw.split("#")[0].trim();
      const cursorIn = focused && state.selection.ranges.some((r) => r.from <= b && r.to >= a);
      if (m[1] && IMG_EXT.test(target)) {
        if (cursorIn) { decos.push(Decoration.mark({ class: "cm-wikilink" }).range(a, b)); continue; }
        const spec = parseImageSpec(alias ?? "");
        const src = o.imageURL(target);
        const key = o.imageKey?.(target) ?? `wiki:${target}:${src ? "1" : "0"}`;
        decos.push(Decoration.replace({ widget: new ImageWidget(target, spec.alt, src, spec.width, spec.height, m[0], state.readOnly, key, o.onImageClick) }).range(a, b));
        continue;
      }
      if (cursorIn) { decos.push(Decoration.mark({ class: "cm-wikilink" }).range(a, b)); continue; }
      const label = alias?.trim() || raw.replace(/#\^/g, " › ^").replace(/#/g, " › ").replace(/^ › /, "").trim();
      // 点击时把「目标#标题」整个传出去，打开后跳到那一节 / 那一段
      decos.push(Decoration.replace({ widget: new LinkWidget(label, raw.trim(), !!target && !o.exists(target), o.openLink) }).range(a, b));
    }
    // 段落末尾的块 ID（^abc123）：不在编辑时隐藏
    for (const m of text.matchAll(/(^|[ \t])(\^[A-Za-z0-9-]+)[ \t]*$/gm)) {
      const a = from + (m.index ?? 0) + m[1].length, b = a + m[2].length;
      if (inCode(a)) continue;
      if (shows(a, b)) decos.push(Decoration.mark({ class: "cm-blockid" }).range(a, b));
      else decos.push(hidden.range(m[1] ? a - m[1].length : a, b));
    }
    // 安全行内 HTML 渲染（跳过代码区与光标编辑区，避免嵌套重叠替换）
    const htmlReplaced: [number, number][] = [];
    const inHtmlReplaced = (a: number, b: number) => htmlReplaced.some(([x, y]) => a < y && b > x);
    // 1. 单行 HTML 注释 <!-- ... -->
    for (const m of text.matchAll(/<!--[^\n]*?-->/g)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a) || inHtmlReplaced(a, b)) continue;
      if (shows(a, b)) decos.push(Decoration.mark({ class: "cm-comment" }).range(a, b));
      else { decos.push(hidden.range(a, b)); htmlReplaced.push([a, b]); }
    }
    // 2. 行内内联 <svg>…</svg>（独立成块的已由 blocks.ts 处理；此处兜底行内混排）
    if (text.includes("<svg") || text.includes("<SVG")) {
      for (const m of text.matchAll(/<svg\b[^\n]*?<\/svg>/gi)) {
        const a = from + (m.index ?? 0), b = a + m[0].length;
        if (inCode(a) || inHtmlReplaced(a, b) || shows(a, b)) continue;
        const norm = normalizeSvgSource(m[0]);
        if (!norm) continue;
        decos.push(Decoration.replace({ widget: new InlineSvgSpanWidget(norm, extractSvgTitle(norm), o.onImageClick) }).range(a, b));
        htmlReplaced.push([a, b]);
      }
    }
    // 3. 行内 <img …>
    if (text.includes("<img") || text.includes("<IMG")) {
      for (const m of text.matchAll(/<img\b[^>]*?\/?>/gi)) {
        const a = from + (m.index ?? 0), b = a + m[0].length;
        if (inCode(a) || inHtmlReplaced(a, b) || shows(a, b)) continue;
        const img = parseSafeImgTag(m[0]);
        if (!img) continue;
        const isExt = /^https?:/i.test(img.src);
        const isDirect = /^data:|^blob:/i.test(img.src);
        const decoded = isExt || isDirect ? img.src : decodeSafe(img.src);
        const src = isDirect ? Promise.resolve(img.src) : isExt ? (o.library ? null : Promise.resolve(img.src)) : o.imageURL(decoded);
        const key = isExt || isDirect ? `ext:${img.src}` : (o.imageKey?.(decoded) ?? `local:${decoded}:${src ? "1" : "0"}`);
        decos.push(Decoration.replace({ widget: new ImageWidget(img.src, img.alt, src, img.width, img.height, m[0], state.readOnly, key, o.onImageClick) }).range(a, b));
        htmlReplaced.push([a, b]);
      }
    }
    // 4. <br> / <br/>
    for (const m of text.matchAll(/<br\s*\/?>/gi)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a) || inHtmlReplaced(a, b) || shows(a, b)) continue;
      decos.push(Decoration.replace({ widget: new BrWidget() }).range(a, b));
      htmlReplaced.push([a, b]);
    }
    // 5. <span style="…">文字</span>：不在编辑时隐藏标签、按样式显示；空的（色块）画成小方块
    for (const m of text.matchAll(SPAN_RE)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a) || inHtmlReplaced(a, b) || shows(a, b)) continue;
      const style = safeStyle(m[2]);
      if (!style) continue;
      if (!m[3]) {
        decos.push(Decoration.replace({ widget: new StyledSpanWidget(style) }).range(a, b));
        htmlReplaced.push([a, b]);
        continue;
      }
      const open = a + m[0].indexOf(">") + 1, close = open + m[3].length;
      decos.push(hidden.range(a, open));
      decos.push(Decoration.mark({ attributes: { style } }).range(open, close));
      decos.push(hidden.range(close, b));
      htmlReplaced.push([a, open], [close, b]);
    }
    // 6. <a href="…">文字</a>：复用链接点击处理与协议校验
    for (const m of text.matchAll(/<a\b([^>]*)>([^<\n]+?)<\/a\s*>/gi)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a) || inHtmlReplaced(a, b) || shows(a, b)) continue;
      const anchor = parseSafeAnchorOpen(`<a${m[1]}>`);
      if (!anchor) continue;
      const open = a + m[0].indexOf(">") + 1, close = open + m[2].length;
      decos.push(hidden.range(a, open));
      decos.push(Decoration.mark({ class: "cm-link", attributes: { "data-href": anchor.href } }).range(open, close));
      decos.push(hidden.range(close, b));
      htmlReplaced.push([a, open], [close, b]);
    }
    // 7. 纯语义行内标签：<sup><sub><kbd><u><mark><del><ins><small><strong><b><em><i><s><code>
    for (const m of text.matchAll(/<([a-z][a-z0-9]*)\b[^>]*>([^<\n]+?)<\/\1\s*>/gi)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a) || inHtmlReplaced(a, b) || shows(a, b)) continue;
      const tag = m[1].toLowerCase();
      if (!SAFE_INLINE_TAGS.has(tag)) continue;
      const open = a + m[0].indexOf(">") + 1, close = open + m[2].length;
      decos.push(hidden.range(a, open));
      decos.push(Decoration.mark({ class: `cm-html-${tag}` }).range(open, close));
      decos.push(hidden.range(close, b));
      htmlReplaced.push([a, open], [close, b]);
    }
    // ==高亮==
    for (const m of text.matchAll(/(==)(?=\S)([^=\n]+?)(?<=\S)==/g)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a)) continue;
      decos.push(Decoration.mark({ class: "cm-hl" }).range(a, b));
      if (!shows(a, b)) { decos.push(hidden.range(a, a + 2)); decos.push(hidden.range(b - 2, b)); }
      else { faded(a, a + 2); faded(b - 2, b); }
    }
    // $行内公式$（不是 $$，后面不紧跟数字，避免把「$5 和 $10」当公式）
    for (const m of text.matchAll(/(?<![\\$])\$(?![\s$])([^$\n]+?)(?<![\s\\])\$(?![\d$])/g)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a)) continue;
      if (shows(a, b)) decos.push(Decoration.mark({ class: "cm-math-src" }).range(a, b));
      else decos.push(Decoration.replace({ widget: new MathWidget(m[1]) }).range(a, b));
    }
    // [^脚注] 引用和定义（只在可见区出现 [^ 时读取按 Text 缓存的映射）
    if (text.includes("[^")) {
      const fnIdx = footnoteIndex(doc);
      for (const m of text.matchAll(/\[\^([^\]\s]+)\](:)?/g)) {
        const a = from + (m.index ?? 0), b = a + m[0].length;
        if (inCode(a)) continue;
        if (m[2]) {
          const l = doc.lineAt(a);
          if (l.from === a) {
            line(a, "cm-footnote-def");
            if (shows(a, b)) decos.push(Decoration.mark({ class: "cm-footnote-label" }).range(a, b));
            else {
              const defEnd = b < l.to && doc.sliceString(b, b + 1) === " " ? b + 1 : b;
              decos.push(Decoration.replace({ widget: new FootnoteDefWidget(m[1], fnIdx.refs.get(m[1]) ?? null) }).range(a, defEnd));
            }
          }
          continue;
        }
        const def = fnIdx.defs.get(m[1]);
        if (shows(a, b)) decos.push(Decoration.mark({ class: "cm-footnote-src" }).range(a, b));
        else decos.push(Decoration.replace({ widget: new FootnoteWidget(m[1], def?.text ?? null, def?.pos ?? null) }).range(a, b));
      }
    }
    // %%行内注释%%：不在编辑时隐藏
    for (const m of text.matchAll(/%%([^\n]*?)%%/g)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a)) continue;
      if (shows(a, b)) decos.push(Decoration.mark({ class: "cm-comment" }).range(a, b));
      else decos.push(hidden.range(a, b));
    }
    // 待办里的日期、重复：日期显示成小标签（光标所在行显示原文）
    for (const m of text.matchAll(/(📅|📆|🗓|⏳|⌛|🛫|✅|➕|❌)\uFE0F?\s*(\d{4}-\d{2}-\d{2})/gu)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a)) continue;
      const t = parseTaskLine(doc.lineAt(a).text);
      if (!t) continue;
      if (shows(a, b)) decos.push(Decoration.mark({ class: "cm-task-meta" }).range(a, b));
      else decos.push(Decoration.replace({ widget: new TaskDateWidget(SIGN_FIELD[m[1]], m[2], t.done || t.cancelled, a, b) }).range(a, b));
    }
    for (const m of text.matchAll(/🔁\uFE0F?[^\n📅📆🗓⏳⌛🛫✅➕❌🔺⏫🔼🔽⏬^]*/gu)) {
      const a = from + (m.index ?? 0), b = a + m[0].trimEnd().length;
      if (inCode(a) || !parseTaskLine(doc.lineAt(a).text)) continue;
      decos.push(Decoration.mark({ class: "cm-task-recur" }).range(a, b));
    }
    for (const m of text.matchAll(/(^|[\s(（，,。：；、！？「『【《])#(?!(?=[0-9A-Fa-f]{0,7}\d)(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})(?![\p{L}\p{N}_\-/]))([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu)) {
      const a = from + (m.index ?? 0) + m[1].length;
      if (inCode(a) || /^\d+$/.test(m[2])) continue;
      // 标题的 # 后面有空格，不会匹配到这里
      decos.push(Decoration.mark({ class: "cm-tag" }).range(a, a + m[2].length + 1));
    }
  }
  // 段落之间的空行矮一些（和对话里的段距差不多），光标在空行上时恢复一整行高，方便打字
  const inCode = (pos: number) => codeRanges.some(([a, b]) => pos >= a && pos <= b);
  for (const { from, to } of view.visibleRanges) {
    for (let p = from; p <= to;) {
      const l = doc.lineAt(p);
      if (l.length === 0 && l.number > 1 && !isActive(l.from) && !inCode(l.from)) line(l.from, "cm-blank");
      p = l.to + 1;
    }
  }
  return Decoration.set(decos, true);
}

export function livePreview(o: LiveOptions) {
  return [
    blockPreview(o, o.host ?? (() => null)),
    ViewPlugin.fromClass(class {
      decorations: DecorationSet;
      constructor(view: EditorView) { this.decorations = build(view, o); }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || u.startState.readOnly !== u.state.readOnly || syntaxTree(u.startState) !== syntaxTree(u.state)
          || u.transactions.some((tr) => tr.effects.some((e) => e.is(toggleCallout) || e.is(refreshPreview)))) {
          this.decorations = build(u.view, o);
        }
      }
    }, { decorations: (v) => v.decorations }),
    // 点普通链接：笔记链接在应用里打开，网址在新窗口打开（按住 Cmd/Ctrl 时，或者光标不在这一行时）
    EditorView.domEventHandlers({
      click(e, view) {
        const el = (e.target as HTMLElement).closest<HTMLElement>(".cm-link");
        if (!el) return false;
        const href = el.dataset.href ?? "";
        const pos = view.posAtDOM(el);
        // 链接正露着原文（光标在这一行 / 碰到这个链接）时，点一下是把光标放进去改；按住 ⌘ 才打开
        const revealed = view.hasFocus && ((o.reveal?.() ?? "line") === "line"
          ? activeLines(view.state).has(view.state.doc.lineAt(pos).number)
          : view.state.selection.ranges.some((r) => r.from <= pos + (el.textContent?.length ?? 0) + 1 && r.to >= pos - 1));
        if (revealed && !(e.metaKey || e.ctrlKey)) return false;
        e.preventDefault();
        if (isExternalLink(href)) openExternal(href);
        else o.openLink(decodeSafe(href).replace(/^\.\//, "").replace(/#.*$/, ""));
        return true;
      },
    }),
  ];
}
