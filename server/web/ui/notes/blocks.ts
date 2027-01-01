// 实时预览里跨行的块：表格、嵌入的笔记（![[笔记]] / ![[笔记#标题]] / ![[笔记#^块ID]]）、$$ 公式、Mermaid 图、
// %% 多行注释 %%、折叠的提示框（> [!note]-）。光标不在块里时换成渲染好的样子，点一下进入原文编辑。
// 跨行的替换只能放在 StateField 里（ViewPlugin 不允许替换换行）。
import { isExternalLink, openExternal } from "../../lib/links";
import { saveBlobUrl } from "../../lib/api";
import { syntaxTree } from "@codemirror/language";
import { type EditorState, MapMode, type Range, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";

/// 设置或附件变了，重新排版实时预览与块级组件
export const refreshPreview = StateEffect.define<null>();
import katex from "katex";
import "katex/dist/katex.min.css";
import { createRoot, type Root } from "react-dom/client";
import { createElement } from "react";
import { Markdown,MarkdownHost } from "../../markdown/Markdown";
import {NetworkQuery} from "./NetworkQuery";
import { TaskQueryView } from "./Todos";
import { CalendarQueryView } from "./CalendarQuery";
import { PagesQueryView } from "./PagesQuery";
import { DataView } from "../../views/DataView";
import { Tables, useTablesVersion } from "../../lib/tables";
import { plainCell } from "../../../src/tables/cells";
import { viewSource, tableViewSpec } from "../../../src/views/protocol";
import { JOURNAL_HEADINGS } from "../../../src/notes/journal";
import { jotActions, jotPrompt, useAgentRequest } from "../../lib/agentRequest";
import type { TaskItem } from "../../lib/todo";
import { NotesAPI, baseName, cachedRaw, cachedText, resolveLink, resolveNoteFast, useNotes, type NoteMeta } from "../../lib/notes";
import { CodePreviewCard, HtmlCard, InlineSvgFigure, isHtmlFile } from "../HtmlPreview";
import { extractSubpath } from "../../../src/notes/structure";
import { cellToEditorText, deleteCol, deleteRow, insertCol, insertRow, MAX_PASTE_CELLS, MAX_PASTE_COLS, MAX_PASTE_ROWS, moveCol, parseTable, parseTsvGridResult, setAlign, setCellMultiline, splitRow, tableMarkdown, tryPasteTabularGrid, type ParsedGridResult, type PasteLimitReason } from "../../../src/notes/table";
import { parseFrontmatterEntries, setFrontmatterEntries, splitFrontmatterBlock, type FrontmatterEntry, type Prop, type PropValue } from "../../../src/notes/properties";
import {
  matchSafeHtmlBlockAt,
  parseSafeAnchorOpen,
  SAFE_INLINE_TAGS,
  safeStyle,
  type SafeAlign,
  type SafeImgSpec,
} from "../../../src/notes/safeHtml";
import { PropertiesPanel } from "./Properties";
import type { LiveOptions } from "./livePreview";
import { toast } from "../common";
import { t as tl } from "../../lib/i18n";

export const IMG_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/i;

/// 进入原文编辑：把光标放到块的开头
function enter(view: EditorView, dom: HTMLElement) {
  const pos = view.posAtDOM(dom);
  view.dispatch({ selection: { anchor: pos } });
  view.focus();
}

/// 查询块（待办、页面、日程、表格视图）右上角的「原文」按钮：块里能点的东西很多（勾选、打开），
/// 点块本身不进原文，方向键也会跳过整块，这是改查询条件的入口（手机上一直显示，只读时由样式隐藏）
function queryShell(view: EditorView): { dom: HTMLDivElement; mount: HTMLDivElement } {
  const dom = document.createElement("div");
  dom.className = "cm-tasks-query";
  dom.addEventListener("mousedown", (e) => e.stopPropagation());
  const mount = document.createElement("div");
  const raw = document.createElement("button");
  raw.type = "button";
  raw.className = "cm-query-raw";
  raw.textContent = tl("原文");
  raw.title = tl("编辑查询条件的 Markdown 原文");
  raw.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
  raw.addEventListener("click", () => { try { enter(view, dom); } catch { /* 块已经不在了 */ } });
  dom.append(mount, raw);
  return { dom, mount };
}

// MARK: 公式

export function renderMath(src: string, display: boolean): string {
  try {
    return katex.renderToString(src, { displayMode: display, throwOnError: false, strict: "ignore", trust: false, output: "htmlAndMathml" });
  } catch {
    return `<code>${src.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</code>`;
  }
}

class MathBlockWidget extends WidgetType {
  constructor(readonly src: string) { super(); }
  eq(o: MathBlockWidget) { return o.src === this.src; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-math-block";
    d.innerHTML = renderMath(this.src, true);
    d.addEventListener("mousedown", (e) => { e.preventDefault(); enter(view, d); });
    return d;
  }
  ignoreEvent() { return true; }
}

// MARK: Mermaid

import { renderMermaid } from "../../markdown/mermaid";
export { renderMermaid };

class MermaidWidget extends WidgetType {
  constructor(readonly code: string) { super(); }
  eq(o: MermaidWidget) { return o.code === this.code; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-mermaid";
    d.textContent = tl("正在绘制图表…");
    renderMermaid(this.code).then((svg) => { d.innerHTML = svg; view.requestMeasure(); })
      .catch((e) => { d.classList.add("error"); d.textContent = tl("Mermaid 图有错误：{error}", { error: e instanceof Error ? e.message.split("\n")[0] : String(e) }); });
    d.addEventListener("mousedown", (e) => { e.preventDefault(); enter(view, d); });
    return d;
  }
  ignoreEvent() { return true; }
}

// MARK: 网页 / SVG

/// 监听异步渲染或折叠展开引起的高度变化，替代固定 50ms 延迟，避免滚动跳动和点击落点偏移
function observeResize(el: HTMLElement, view: EditorView): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  const ro = new ResizeObserver(() => view.requestMeasure());
  ro.observe(el);
  return ro;
}

/// ```html / ```svg 代码块：显示预览（网页在沙盒外壳页里运行），「编辑代码」进入原文
class CodePreviewWidget extends WidgetType {
  root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(readonly code: string, readonly svg: boolean) { super(); }
  eq(o: CodePreviewWidget) { return o.code === this.code && o.svg === this.svg; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-html-block";
    d.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(d);
    this.root.render(createElement(CodePreviewCard, { code: this.code, svg: this.svg, onEdit: () => enter(view, d) }));
    this.resize = observeResize(d, view);
    return d;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// 正文内联的 <svg>…</svg> 或 <figure>…<svg>…</svg>…</figure>：以 <img src="blob:image/svg+xml"> 安全渲染
class InlineSvgWidget extends WidgetType {
  root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(
    readonly svg: string,
    readonly title: string,
    readonly caption: string,
    readonly align: SafeAlign | null,
    readonly readOnly: boolean,
  ) { super(); }
  eq(o: InlineSvgWidget) {
    return o.svg === this.svg && o.title === this.title && o.caption === this.caption && o.align === this.align && o.readOnly === this.readOnly;
  }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-svg-block";
    d.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(d);
    this.root.render(createElement(InlineSvgFigure, {
      svg: this.svg,
      title: this.title,
      caption: this.caption,
      align: this.align,
      onEdit: this.readOnly ? undefined : () => enter(view, d),
    }));
    this.resize = observeResize(d, view);
    return d;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// <figure><img …><figcaption>…</figcaption></figure>：复用编辑器图片解析与缩放策略
class FigureImgWidget extends WidgetType {
  private disposed = false;
  constructor(
    readonly img: SafeImgSpec,
    readonly caption: string,
    readonly align: SafeAlign | null,
    readonly srcPromise: Promise<string | null> | null,
    readonly assetKey: string,
    readonly readOnly: boolean,
    readonly onImageClick?: (url: string, alt: string) => void,
  ) { super(); }
  eq(o: FigureImgWidget) {
    return o.img.src === this.img.src &&
      o.img.alt === this.img.alt &&
      o.img.width === this.img.width &&
      o.img.height === this.img.height &&
      o.caption === this.caption &&
      o.align === this.align &&
      o.assetKey === this.assetKey &&
      o.readOnly === this.readOnly;
  }
  toDOM(view: EditorView) {
    this.disposed = false;
    const fig = document.createElement("figure");
    fig.className = "cm-figure-block";
    if (this.align) fig.style.textAlign = this.align;
    fig.addEventListener("mousedown", (e) => e.stopPropagation());
    const stage = document.createElement("div");
    stage.className = "md-svg-stage";
    if (!this.srcPromise) {
      const miss = document.createElement("span");
      miss.className = "cm-image missing";
      miss.textContent = `🖼 ${tl("{name}（找不到）", { name: this.img.alt || this.img.src })}`;
      stage.append(miss);
    } else {
      const el = document.createElement("img");
      el.alt = this.img.alt || this.caption;
      el.referrerPolicy = "no-referrer";
      if (this.img.width) el.style.width = `${this.img.width}px`;
      if (this.img.height) el.style.height = `${this.img.height}px`;
      if (this.img.width || this.img.height) el.style.maxHeight = "none";
      let loaded = "";
      el.addEventListener("load", () => {
        if (!this.img.width && !this.img.height && el.getBoundingClientRect().width === 0) {
          el.style.width = "100%";
          el.style.height = "auto";
        }
        view.requestMeasure();
      });
      el.addEventListener("error", () => view.requestMeasure());
      el.addEventListener("click", (e) => {
        if (!loaded || !this.onImageClick) return;
        e.preventDefault();
        e.stopPropagation();
        this.onImageClick(loaded, this.img.alt || this.caption || this.img.src);
      });
      stage.append(el);
      void this.srcPromise.then((u) => {
        if (this.disposed) return;
        if (u) {
          loaded = u;
          el.src = u;
          if (this.onImageClick) el.classList.add("zoomable");
        } else {
          el.remove();
          const miss = document.createElement("span");
          miss.className = "cm-image missing";
          miss.textContent = `🖼 ${tl("{name}（找不到）", { name: this.img.src })}`;
          stage.prepend(miss);
          view.requestMeasure();
        }
      }).catch(() => undefined);
    }
    if (!this.readOnly) {
      const actions = document.createElement("span");
      actions.className = "md-svg-actions";
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "md-code-copy";
      editBtn.textContent = tl("编辑源码");
      editBtn.addEventListener("click", () => enter(view, fig));
      actions.append(editBtn);
      stage.append(actions);
    }
    fig.append(stage);
    if (this.caption) {
      const cap = document.createElement("figcaption");
      cap.className = "md-figcaption";
      cap.textContent = this.caption;
      fig.append(cap);
    }
    return fig;
  }
  destroy() { this.disposed = true; }
  ignoreEvent() { return true; }
}

/// <details><summary>…</summary>…</details>：原生折叠块，展开/收起不退出预览，点「编辑源码」进入原文
class DetailsWidget extends WidgetType {
  root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(
    readonly summary: string,
    readonly body: string,
    readonly defaultOpen: boolean,
    readonly readOnly: boolean,
    readonly o: LiveOptions,
  ) { super(); }
  eq(o: DetailsWidget) {
    return o.summary === this.summary && o.body === this.body && o.defaultOpen === this.defaultOpen && o.readOnly === this.readOnly;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-details-wrap";
    wrap.addEventListener("mousedown", (e) => e.stopPropagation());
    const det = document.createElement("details");
    det.className = "cm-details md-details";
    det.open = this.defaultOpen;
    det.addEventListener("toggle", () => view.requestMeasure());
    const sum = document.createElement("summary");
    const label = document.createElement("span");
    label.className = "cm-details-summary-text";
    label.textContent = this.summary || tl("详情");
    sum.append(label);
    if (!this.readOnly) {
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "cm-embed-edit cm-details-edit";
      edit.textContent = tl("编辑源码");
      edit.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      edit.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); enter(view, wrap); });
      sum.append(edit);
    }
    const bodyEl = document.createElement("div");
    bodyEl.className = "cm-details-body";
    det.append(sum, bodyEl);
    wrap.append(det);
    this.root = createRoot(bodyEl);
    const mdEl = createElement(Markdown, { text: this.body, className: "embed-md" });
    this.root.render(createElement(MarkdownHost.Provider, {
      value: {
        fullTables: true,
        openNote: this.o.openLink,
        ...(this.o.library ? { view: (source: string) => createElement(DataView, { source, network: this.o.library!.table }) } : {}),
      },
    }, mdEl));
    this.resize = observeResize(wrap, view);
    return wrap;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// <div align="…">…</div> / <p align="…">…</p>：安全对齐容器
class AlignBlockWidget extends WidgetType {
  root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(
    readonly align: SafeAlign,
    readonly body: string,
    readonly readOnly: boolean,
    readonly o: LiveOptions,
  ) { super(); }
  eq(o: AlignBlockWidget) { return o.align === this.align && o.body === this.body && o.readOnly === this.readOnly; }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-align-block";
    wrap.style.textAlign = this.align;
    wrap.addEventListener("mousedown", (e) => {
      if (this.readOnly) return;
      if ((e.target as HTMLElement).closest("a, button, img, summary, details")) { e.stopPropagation(); return; }
      e.preventDefault();
      enter(view, wrap);
    });
    const bodyEl = document.createElement("div");
    wrap.append(bodyEl);
    this.root = createRoot(bodyEl);
    const mdEl = createElement(Markdown, { text: this.body, className: "embed-md" });
    this.root.render(createElement(MarkdownHost.Provider, {
      value: {
        fullTables: true,
        openNote: this.o.openLink,
        ...(this.o.library ? { view: (source: string) => createElement(DataView, { source, network: this.o.library!.table }) } : {}),
      },
    }, mdEl));
    this.resize = observeResize(wrap, view);
    return wrap;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// <!-- 多行 HTML 注释 -->：编辑态收起成一行提示，只读态隐藏
class HtmlCommentWidget extends WidgetType {
  constructor(readonly lines: number, readonly readOnly: boolean) { super(); }
  eq(o: HtmlCommentWidget) { return o.lines === this.lines && o.readOnly === this.readOnly; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    if (this.readOnly) { d.className = "cm-comment-hidden"; return d; }
    d.className = "cm-comment-block";
    d.textContent = tl("<!-- 注释（{n} 行，阅读时不显示）-->", { n: this.lines });
    d.addEventListener("mousedown", (e) => { e.preventDefault(); enter(view, d); });
    return d;
  }
  ignoreEvent() { return true; }
}

/// 独立的 <hr> / <hr/>
class HtmlHrWidget extends WidgetType {
  eq() { return true; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-hr-block";
    d.append(document.createElement("hr"));
    d.addEventListener("mousedown", (e) => { e.preventDefault(); enter(view, d); });
    return d;
  }
  ignoreEvent() { return true; }
}

/// 整行的 ![[页面.html]]：附件里的网页直接显示
class HtmlEmbedWidget extends WidgetType {
  root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(readonly note: NoteMeta) { super(); }
  eq(o: HtmlEmbedWidget) {
    return o.note.id === this.note.id && o.note.rev === this.note.rev && o.note.hash === this.note.hash && o.note.path === this.note.path;
  }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-html-block";
    d.addEventListener("mousedown", (e) => e.stopPropagation());
    const n = this.note;
    const download = () => void cachedRaw(n).then((u) => saveBlobUrl(u, baseName(n.path)));
    this.root = createRoot(d);
    this.root.render(createElement(HtmlCard, { load: () => cachedText(n), title: baseName(n.path), onDownload: download, onEdit: () => enter(view, d) }));
    this.resize = observeResize(d, view);
    return d;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// ![[文件名]] 指向的附件
function fileByName(target: string, from: string | undefined): NoteMeta | undefined {
  const notes = Object.values(useNotes.getState().notes).filter((n) => n.kind === "file" && !n.deleted);
  const hit = resolveLink(target, notes.map((n) => n.path), from);
  return hit ? notes.find((n) => n.path === hit) : undefined;
}

// MARK: 注释

class CommentWidget extends WidgetType {
  constructor(readonly lines: number) { super(); }
  eq(o: CommentWidget) { return o.lines === this.lines; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-comment-block";
    d.textContent = tl("%% 注释（{n} 行，阅读时不显示）", { n: this.lines });
    d.addEventListener("mousedown", (e) => { e.preventDefault(); enter(view, d); });
    return d;
  }
  ignoreEvent() { return true; }
}

// MARK: 嵌入的笔记

/// 嵌入内容转成普通 Markdown：[[链接]] 变成可点的链接，图片换成地址，再往下的嵌入只显示链接（最多两层）
async function embedMarkdown(md: string, from: NoteMeta, depth: number): Promise<string> {
  const notes = Object.values(useNotes.getState().notes);
  const md2 = md.replace(/\s\^[A-Za-z0-9-]+[ \t]*$/gm, "").replace(/%%[\s\S]*?%%/g, "");
  const parts: string[] = [];
  let last = 0;
  for (const m of md2.matchAll(/(!?)\[\[([^\[\]\n]+?)\]\]/g)) {
    parts.push(md2.slice(last, m.index));
    last = (m.index ?? 0) + m[0].length;
    const [raw, alias] = m[2].split("|", 2);
    const target = raw.split("#")[0].trim();
    if (m[1] && IMG_EXT.test(target)) {
      const f = notes.find((x) => x.kind === "file" && (x.path === target || baseName(x.path) === target.split("/").pop()));
      const url = f ? await cachedRaw(f).catch(() => null) : null;
      parts.push(url ? `![${alias ?? ""}](${url})` : `🖼 ${target}`);
      continue;
    }
    if (m[1] && depth < 2) {
      const sub = await embedContent(raw, from, depth + 1);
      if (sub) { parts.push(`\n\n> **${raw.replace(/#\^?/g, " › ")}**\n>\n${sub.text.split("\n").map((l) => `> ${l}`).join("\n")}\n\n`); continue; }
    }
    const label = (alias ?? raw.replace(/#\^?/g, " › ")).replace(/[[\]]/g, "");
    parts.push(`[${label}](#note:${encodeURIComponent(raw.trim())})`);
  }
  parts.push(md2.slice(last));
  return parts.join("");
}

async function embedContent(link: string, from: NoteMeta | null, depth: number): Promise<{ note: NoteMeta; text: string } | null> {
  const hash = link.indexOf("#");
  const target = (hash >= 0 ? link.slice(0, hash) : link).trim();
  const sub = hash >= 0 ? link.slice(hash + 1) : undefined;
  const n = resolveNoteFast(useNotes.getState().notes, target, from?.path);
  if (!n) return null;
  const r = await NotesAPI.read(n.id);
  const part = extractSubpath(r.content ?? "", sub);
  if (part === null) return null;
  return { note: r.note, text: await embedMarkdown(part, r.note, depth) };
}

function resolveEmbedTargetKey(link: string, host: NoteMeta | null, o: LiveOptions): string {
  const target = link.split("#")[0].trim();
  const hit = resolveNoteFast(o.library ? o.library.list() : useNotes.getState().notes, target, host?.path);
  return hit ? `${hit.id}:${hit.rev}` : "missing";
}

export class EmbedWidget extends WidgetType {
  root: Root | null = null;
  unsub: (() => void) | null = null;
  private resize: ResizeObserver | null = null;
  readonly hostPath: string;
  readonly targetKey: string;
  constructor(readonly link: string, readonly host: NoteMeta | null, readonly o: LiveOptions) {
    super();
    this.hostPath = host?.path ?? "";
    this.targetKey = resolveEmbedTargetKey(link, host, o);
  }
  eq(o: EmbedWidget) {
    return o.link === this.link && o.hostPath === this.hostPath && o.targetKey === this.targetKey;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-embed";
    const head = document.createElement("div");
    head.className = "cm-embed-head";
    const title = document.createElement("a");
    title.textContent = this.link.replace(/#\^?/g, " › ");
    title.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    title.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); this.o.openLink(this.link); });
    const edit = document.createElement("button");
    edit.className = "cm-embed-edit";
    edit.textContent = tl("编辑链接");
    edit.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); enter(view, wrap); });
    head.append(title, edit);
    const body = document.createElement("div");
    body.className = "cm-embed-body";
    body.textContent = tl("正在载入…");
    wrap.append(head, body);
    // 嵌入内容里的链接在应用里打开
    body.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest("a");
      const href = a?.getAttribute("href") ?? "";
      if (href.startsWith("#note:")) { e.preventDefault(); e.stopPropagation(); this.o.openLink(decodeURIComponent(href.slice(6))); }
    }, true);
    body.addEventListener("mousedown", (e) => e.stopPropagation());
    this.resize = observeResize(wrap, view);

    let lastTargetId: string | null = null, lastRev = -1, generation = 0;
    const load = () => {
      const request = ++generation;
      const library = this.o.library;
      const scoped = async () => {
        if (!library) return embedContent(this.link, this.host, 0);
        const [target, sub] = this.link.split("#");
        const notes = library.list().filter((n) => n.kind === "md");
        const path = resolveLink(target, notes.map((n) => n.path), this.host?.path);
        const hit = notes.find((n) => n.path === path);
        if (!hit) return null;
        const { note, content } = await library.read(hit.id);
        const md = content ?? "";
        const text = extractSubpath(md.slice(splitFrontmatterBlock(md)?.end ?? 0), sub);
        return text === null ? null : { note, text };
      };
      scoped().then((r) => {
        if (request !== generation || !wrap.isConnected) return;
        this.root ??= createRoot(body);
        body.classList.toggle("missing", !r);
        if (!r) {
          lastTargetId = null;
          lastRev = -1;
          this.root.render(tl("找不到「{name}」", { name: this.link }));
          return;
        }
        lastTargetId = r.note.id;
        lastRev = r.note.rev;
        const markdown = createElement(Markdown, { text: r.text, className: "embed-md" });
        this.root.render(library ? createElement(MarkdownHost.Provider, { value: {
          fullTables: true,
          openNote: this.o.openLink,
          view: (source) => createElement(DataView, { source, network: library.table }),
        } }, markdown) : markdown);
      }).catch(() => {
        if (request !== generation || !wrap.isConnected) return;
        this.root ??= createRoot(body);
        this.root.render(tl("载入失败"));
      });
    };
    load();
    if (this.o.library) this.unsub = this.o.library.table.subscribe(() => {
      this.root?.render(null);
      load();
    });
    // 被嵌入的笔记或解析目标变化时重新载入
    if (!this.o.library) this.unsub = useNotes.subscribe((s, prev) => {
      if (s.notes === prev.notes) return;
      const target = this.link.split("#")[0].trim();
      const all = Object.values(s.notes);
      const hit = resolveLink(target, all.filter((n) => n.kind === "md").map((n) => n.path), this.host?.path);
      const n = hit ? all.find((x) => x.path === hit) : undefined;
      if ((n?.id ?? null) !== lastTargetId || (n && n.rev !== lastRev)) load();
    });
    return wrap;
  }
  destroy() {
    this.resize?.disconnect();
    this.resize = null;
    this.unsub?.();
    const r = this.root;
    this.root = null;
    if (r) setTimeout(() => r.unmount(), 0);
  }
  ignoreEvent() { return true; }
}

// MARK: 表格

/// 一行表格 → 单元格（去掉首尾的 |，\| 不算分隔，行内代码里的 | 也不算）
export const tableCells = splitRow;

/// 单元格里的行内 Markdown：加粗、斜体、删除线、高亮、行内代码、公式、[[双链]]、[链接](地址)、安全行内 HTML
export function renderInline(text: string, into: HTMLElement, o: LiveOptions) {
  const re = /(`[^`]+`)|(\*\*|__)(.+?)\2|(~~)(.+?)~~|(==)(.+?)==|(?<![*\w])([*_])([^*_]+?)\8(?![*\w])|(!?)\[\[([^\[\]]+?)\]\]|\[([^\]]*)\]\(([^)\s]+)\)|\$([^$\n]+?)\$|<br\s*\/?>|<!--[\s\S]*?-->|<span\s+style\s*=\s*(["'])([^"'<>]*)\15\s*>([^<]*)<\/span>|<a\b([^>]*)>([^<]*)<\/a>|<([a-z][a-z0-9]*)\b[^>]*>([^<]*)<\/\20\s*>/gi;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) into.append(text.slice(last, i));
    last = i + m[0].length;
    if (m[1]) { const c = document.createElement("code"); c.textContent = m[1].slice(1, -1); into.append(c); }
    else if (m[2]) { const b = document.createElement("strong"); renderInline(m[3], b, o); into.append(b); }
    else if (m[4]) { const d = document.createElement("s"); renderInline(m[5], d, o); into.append(d); }
    else if (m[6]) { const d = document.createElement("mark"); renderInline(m[7], d, o); into.append(d); }
    else if (m[8]) { const e = document.createElement("em"); renderInline(m[9], e, o); into.append(e); }
    else if (m[11] !== undefined) {
      const [raw, alias] = m[11].split("|", 2);
      const target = raw.split("#")[0].trim();
      const a = document.createElement("a");
      a.className = `cm-wikilink-w${target && !o.exists(target) ? " missing" : ""}`;
      a.textContent = alias?.trim() || raw.trim();
      a.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      a.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); o.openLink(raw.trim()); });
      into.append(a);
    } else if (m[12] !== undefined) {
      const a = document.createElement("a");
      a.className = "cm-link";
      a.textContent = m[12];
      const href = m[13];
      a.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      a.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        if (isExternalLink(href)) openExternal(href);
        else o.openLink(decodeSafe(href).replace(/^\.\//, "").replace(/#.*$/, ""));
      });
      into.append(a);
    } else if (m[14] !== undefined) {
      const s = document.createElement("span");
      s.innerHTML = renderMath(m[14], false);
      into.append(s);
    } else if (m[0].startsWith("<!--")) {
      // HTML 注释在预览态隐藏
    } else if (m[16] !== undefined) {
      const style = safeStyle(m[16]);
      if (style) {
        const s = document.createElement("span");
        s.setAttribute("style", style);
        if (m[17]) renderInline(m[17], s, o);
        else s.className = "cm-styled-empty";
        into.append(s);
      } else {
        into.append(m[0]);
      }
    } else if (m[18] !== undefined) {
      const anchor = parseSafeAnchorOpen(`<a ${m[18]}>`);
      if (anchor) {
        const a = document.createElement("a");
        a.className = "cm-link";
        renderInline(m[19] ?? "", a, o);
        const href = anchor.href;
        a.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
        a.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          if (isExternalLink(href)) openExternal(href);
          else o.openLink(decodeSafe(href).replace(/^\.\//, "").replace(/#.*$/, ""));
        });
        into.append(a);
      } else {
        into.append(m[0]);
      }
    } else if (m[20] !== undefined) {
      const tag = m[20].toLowerCase();
      if (SAFE_INLINE_TAGS.has(tag)) {
        const el = document.createElement(tag);
        renderInline(m[21] ?? "", el, o);
        into.append(el);
      } else {
        into.append(m[0]);
      }
    } else {
      into.append(document.createElement("br"));
    }
  }
  if (last < text.length) into.append(text.slice(last));
}

export function decodeSafe(s: string) { try { return decodeURIComponent(s); } catch { return s; } }

/// 正在新建 / 改结构的表格：重新渲染后接着编辑哪一格（按表格的新原文认）
let pendingCell: { source: string; r: number; c: number; select?: boolean } | null = null;
export function focusTableCell(source: string, r: number, c: number, select = false) { pendingCell = { source, r, c, select }; }

/// 转成表格时默认的表名：表格上面最近的标题（往上最多 40 行），没有就用笔记名
function defaultTableName(view: EditorView, from: number, o: LiveOptions): string {
  const doc = view.state.doc;
  let n = doc.lineAt(Math.min(from, doc.length)).number - 1;
  for (let k = 0; n >= 1 && k < 40; n--, k++) {
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(doc.line(n).text);
    if (m) return plainCell(m[1]).slice(0, 100);
  }
  const host = o.host?.();
  return host ? baseName(host.path).replace(/\.md$/i, "") : "";
}

const ALIGN_TITLE: Record<"left" | "center" | "right", string> = { left: "这一列左对齐", center: "这一列居中", right: "这一列右对齐" };

/// 表格：所见即所得。点单元格直接改（Tab / Shift+Tab 左右换格，Enter 到下一行，最后一格再按会加一行，Esc 离开），
/// 上方工具条插入 / 删除行列、改这一列的对齐，「原文」进入 Markdown 编辑。改完（离开表格或改结构时）整张表写回原文，可以撤销。
class TableWidget extends WidgetType {
  constructor(readonly source: string, readonly o: LiveOptions, readonly readOnly: boolean) { super(); }
  eq(other: TableWidget) { return other.source === this.source && other.readOnly === this.readOnly; }
  toDOM(view: EditorView) {
    const source = this.source, o = this.o;
    let model = parseTable(source);
    let cur: { r: number; c: number } | null = null;
    let last = { r: 1, c: 0 };
    const wrap = document.createElement("div");
    wrap.className = "cm-table-w";
    const bar = document.createElement("div");
    bar.className = "cm-table-bar";
    if (this.readOnly) bar.hidden = true;
    const scroll = document.createElement("div");
    scroll.className = "cm-table-scroll";
    const table = document.createElement("table");
    scroll.append(table);
    wrap.append(bar, scroll);
    const cellEl = (r: number, c: number) => (table.rows[r]?.cells[c] ?? null) as HTMLTableCellElement | null;

    // 显示：行内 Markdown 排好版
    const show = (td: HTMLElement, r: number, c: number) => {
      td.textContent = "";
      td.className = "";
      td.style.textAlign = model.aligns[c] ?? "left";
      renderInline(model.rows[r][c], td, o);
    };
    const showAll = () => model.rows.forEach((row, r) => row.forEach((_, c) => { if (!(cur && cur.r === r && cur.c === c)) { const td = cellEl(r, c); if (td) show(td, r, c); } }));

    const render = () => {
      table.textContent = "";
      const thead = document.createElement("thead"), tbody = document.createElement("tbody");
      model.rows.forEach((row, r) => {
        const tr = document.createElement("tr");
        row.forEach((_, c) => {
          const td = document.createElement(r === 0 ? "th" : "td");
          td.addEventListener("mousedown", (e) => {
            if (view.state.readOnly) return;
            e.stopPropagation();
            if (cur && cur.r === r && cur.c === c) return;
            e.preventDefault();
            edit(r, c);
          });
          tr.append(td);
        });
        (r === 0 ? thead : tbody).append(tr);
      });
      table.append(thead, tbody);
      showAll();
    };

    // 把正在编辑的格写回 model（不改原文；保留 Shift+Enter 换行为 <br>）
    const finish = () => {
      if (!cur) return;
      const td = cellEl(cur.r, cur.c);
      const ta = td?.querySelector("textarea");
      if (ta) model = setCellMultiline(model, cur.r, cur.c, ta.value);
      cur = null;
      wrap.classList.remove("active");
      showAll();
    };
    // 整张表写回原文；focus：重新渲染后接着编辑的格
    const commit = (focus?: { r: number; c: number; select?: boolean }) => {
      if (view.state.readOnly) return;
      const md = tableMarkdown(model);
      if (md === source) { if (focus) edit(focus.r, focus.c, focus.select); return; }
      let from: number;
      try { from = view.posAtDOM(wrap); } catch { return; }
      if (view.state.doc.sliceString(from, from + source.length) !== source) return;
      if (focus) focusTableCell(md, focus.r, focus.c, focus.select);
      view.dispatch({ changes: { from, to: from + source.length, insert: md }, userEvent: "input.table" });
    };
    // 离开表格：光标放到表格后面
    const leave = (before = false) => {
      finish();
      let from: number;
      try { from = view.posAtDOM(wrap); } catch { return; }
      const md = tableMarkdown(model);
      commit();
      const doc = view.state.doc;
      const end = from + (doc.sliceString(from, from + md.length) === md ? md.length : source.length);
      if (before) view.dispatch({ selection: { anchor: Math.max(0, from - 1) }, scrollIntoView: true });
      else if (!view.state.readOnly) {
        // 表格后面要隔一个空行，光标放在空行下面那一行：接着写的字不会被当成表格的一行
        let k = 0;
        while (k < 3 && doc.sliceString(end + k, end + k + 1) === "\n") k++;
        const insert = k >= 3 ? "" : "\n".repeat(2 - k) + (end + k < doc.length ? "\n" : "");
        view.dispatch({ changes: insert ? { from: end + k, insert } : undefined, selection: { anchor: end + 2 }, scrollIntoView: true, userEvent: "input.table" });
      }
      view.focus();
    };

    const htmlCellText = (cell: Element): string => {
      const cloneEl = cell.cloneNode(true) as Element;
      cloneEl.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
      cloneEl.querySelectorAll("p, div, li").forEach((el, idx) => {
        if (idx > 0) el.before("\n");
      });
      return (cloneEl.textContent ?? "")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    };

    const pasteLimitMessage = (reason: PasteLimitReason): string => {
      if (reason === "rows") return tl("粘贴的表格超过 {n} 行上限，未写入", { n: MAX_PASTE_ROWS });
      if (reason === "cols") return tl("粘贴的表格超过 {n} 列上限，未写入", { n: MAX_PASTE_COLS });
      if (reason === "cells") return tl("粘贴的表格超过 {n} 个单元格上限，未写入", { n: MAX_PASTE_CELLS });
      return tl("粘贴后的表格超过单篇笔记 1 MB 上限，未写入");
    };

    const parseHtmlTableGrid = (html: string): ParsedGridResult => {
      if (!html.includes("<tr") && !html.includes("<TR")) return { kind: "none" };
      try {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const tableEl = doc.querySelector("table");
        const trs = Array.from((tableEl ?? doc).querySelectorAll("tr"));
        if (!trs.length) return { kind: "none" };
        if (trs.length > MAX_PASTE_ROWS) return { kind: "limit", reason: "rows" };
        const grid: string[][] = [];
        const occupied: boolean[][] = [];
        const ensureRow = (ri: number) => {
          while (grid.length <= ri) grid.push([]);
          while (occupied.length <= ri) occupied.push([]);
        };
        let totalCells = 0;
        for (let rIdx = 0; rIdx < trs.length; rIdx++) {
          ensureRow(rIdx);
          const cells = Array.from(trs[rIdx].children).filter((el) => el.tagName === "TD" || el.tagName === "TH");
          let cIdx = 0;
          for (const cell of cells) {
            while (occupied[rIdx][cIdx]) cIdx++;
            const rawColspan = parseInt(cell.getAttribute("colspan") || "1", 10);
            const rawRowspan = parseInt(cell.getAttribute("rowspan") || "1", 10);
            const colspan = Number.isFinite(rawColspan) && rawColspan > 0 ? rawColspan : 1;
            const rowspan = Number.isFinite(rawRowspan) && rawRowspan > 0 ? rawRowspan : 1;
            if (cIdx + colspan > MAX_PASTE_COLS) return { kind: "limit", reason: "cols" };
            if (rIdx + rowspan > MAX_PASTE_ROWS) return { kind: "limit", reason: "rows" };
            const text = htmlCellText(cell);
            for (let dr = 0; dr < rowspan; dr++) {
              const tr = rIdx + dr;
              ensureRow(tr);
              for (let dc = 0; dc < colspan; dc++) {
                const tc = cIdx + dc;
                occupied[tr][tc] = true;
                grid[tr][tc] = dr === 0 && dc === 0 ? text : "";
                totalCells++;
                if (totalCells > MAX_PASTE_CELLS) return { kind: "limit", reason: "cells" };
              }
            }
            cIdx += colspan;
          }
        }
        const maxCols = Math.max(...grid.map((row) => row.length), 0);
        if (!grid.length || (grid.length === 1 && maxCols <= 1)) return { kind: "none" };
        if (grid.length * maxCols > MAX_PASTE_CELLS) return { kind: "limit", reason: "cells" };
        return { kind: "grid", grid: grid.map((row) => Array.from({ length: maxCols }, (_, i) => row[i] ?? "")) };
      } catch {
        return { kind: "none" };
      }
    };

    const edit = (r: number, c: number, select = false) => {
      if (view.state.readOnly) return;
      finish();
      const td = cellEl(r, c);
      if (!td) return;
      cur = { r, c };
      last = { r, c };
      wrap.classList.add("active");
      updateBar();
      td.textContent = "";
      td.classList.add("editing");
      const ta = document.createElement("textarea");
      ta.className = "cm-cell-input";
      ta.rows = 1;
      ta.value = cellToEditorText(model.rows[r][c]);
      ta.spellcheck = false;
      const fit = () => { ta.style.height = "auto"; ta.style.height = `${ta.scrollHeight}px`; };
      ta.addEventListener("input", () => { fit(); });
      ta.addEventListener("paste", (e) => {
        if (view.state.readOnly) return;
        const html = e.clipboardData?.getData("text/html") ?? "";
        const plain = e.clipboardData?.getData("text/plain") ?? "";
        const htmlRes = parseHtmlTableGrid(html);
        const parsed: ParsedGridResult = htmlRes.kind !== "none" ? htmlRes : parseTsvGridResult(plain);
        if (parsed.kind === "none") return;
        e.preventDefault();
        e.stopPropagation();
        if (parsed.kind === "limit") {
          toast(pasteLimitMessage(parsed.reason));
          return;
        }
        const applied = tryPasteTabularGrid(model, r, c, parsed.grid);
        if (!applied.ok) {
          toast(pasteLimitMessage(applied.reason));
          return;
        }
        cur = null;
        wrap.classList.remove("active");
        model = applied.table;
        commit({ r, c });
      });
      ta.addEventListener("mousedown", (e) => e.stopPropagation());
      ta.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.isComposing || e.keyCode === 229) return; // 输入法选字时的回车不算
        const rows = model.rows.length, cols = model.aligns.length;
        const go = (nr: number, nc: number) => { e.preventDefault(); edit(nr, nc, true); };
        const grow = (nr: number, nc: number) => { e.preventDefault(); finish(); model = insertRow(model, rows); commit({ r: nr, c: nc, select: true }); };
        if (e.key === "Tab" && !e.shiftKey) { if (c + 1 < cols) go(r, c + 1); else if (r + 1 < rows) go(r + 1, 0); else grow(r + 1, 0); }
        else if (e.key === "Tab" && e.shiftKey) { if (c > 0) go(r, c - 1); else if (r > 0) go(r - 1, cols - 1); else e.preventDefault(); }
        else if (e.key === "Enter" && !e.shiftKey) { if (r + 1 < rows) go(r + 1, c); else grow(r + 1, c); }
        // Shift+Enter：格内换行（写回时序列化为 <br>）
        else if (e.key === "Escape") { e.preventDefault(); leave(); }
        else if (e.key === "ArrowUp" && !ta.value.slice(0, ta.selectionStart).includes("\n") && ta.selectionStart === ta.selectionEnd && ta.scrollHeight <= 40) { if (r > 0) go(r - 1, c); else { e.preventDefault(); leave(true); } }
        else if (e.key === "ArrowDown" && !ta.value.slice(ta.selectionEnd).includes("\n") && ta.selectionStart === ta.selectionEnd && ta.scrollHeight <= 40) { if (r + 1 < rows) go(r + 1, c); else { e.preventDefault(); leave(); } }
      });
      // 焦点离开整张表：写回原文
      ta.addEventListener("blur", () => setTimeout(() => {
        if (wrap.isConnected && !wrap.contains(document.activeElement) && cur?.r === r && cur?.c === c) { finish(); commit(); }
      }, 0));
      td.append(ta);
      fit();
      ta.focus();
      if (select) ta.select(); else ta.setSelectionRange(ta.value.length, ta.value.length);
    };

    // 工具条
    const btn = (label: string, title: string, run: () => void, cls = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.title = title;
      if (cls) b.className = cls;
      b.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); run(); });
      bar.append(b);
      return b;
    };
    const at = () => cur ?? last;
    const structural = (f: (p: { r: number; c: number }) => { r: number; c: number }) => {
      if (view.state.readOnly) return;
      const p = at();
      finish();
      const focus = f(p);
      commit(focus);
    };
    btn(tl("＋行"), tl("在下面插入一行"), () => structural(({ r, c }) => { const nr = Math.max(1, r + 1); model = insertRow(model, nr); return { r: nr, c }; }));
    btn(tl("＋列"), tl("在右边插入一列"), () => structural(({ r, c }) => { model = insertCol(model, c + 1); return { r, c: c + 1 }; }));
    const moveColLeft = btn("←", tl("这一列左移"), () => structural(({ r, c }) => { const nc = Math.max(0, c - 1); model = moveCol(model, c, nc); return { r, c: nc }; }));
    const moveColRight = btn("→", tl("这一列右移"), () => structural(({ r, c }) => { const nc = Math.min(model.aligns.length - 1, c + 1); model = moveCol(model, c, nc); return { r, c: nc }; }));
    const delRow = btn(tl("删行"), tl("删除这一行"), () => structural(({ r, c }) => { model = deleteRow(model, r); return { r: Math.min(r, model.rows.length - 1), c }; }), "danger");
    const delCol = btn(tl("删列"), tl("删除这一列"), () => structural(({ r, c }) => { model = deleteCol(model, c); return { r, c: Math.min(c, model.aligns.length - 1) }; }), "danger");
    const sep = document.createElement("span");
    sep.className = "sep";
    bar.append(sep);
    const alignBtns = (["left", "center", "right"] as const).map((a) => btn(a === "left" ? "⇤" : a === "center" ? "⇔" : "⇥", tl(ALIGN_TITLE[a]), () => structural(({ r, c }) => { model = setAlign(model, c, model.aligns[c] === a ? null : a); return { r, c }; })));
    const sep2 = document.createElement("span");
    sep2.className = "sep";
    bar.append(sep2);
    btn(tl("原文"), tl("编辑表格的 Markdown 原文"), () => { if (view.state.readOnly) return; finish(); commit(); let from: number; try { from = view.posAtDOM(wrap); } catch { return; } view.dispatch({ selection: { anchor: from } }); view.focus(); });
    if(!o.library && !view.state.readOnly) btn(tl("转成表格…"), tl("升级成正式的表格：列有类型，可以筛选、统计、画图，助理也能查询和记录"), () => convert(), "convert");
    // 转成表格：表名默认用表格上面最近的标题，没有就用笔记名；成功后这里换成 ```view 嵌入（可以撤销）
    const convert = () => {
      finish();
      commit();
      const md = tableMarkdown(model);
      let from: number;
      try { from = view.posAtDOM(wrap); } catch { return; }
      const items = [...bar.children] as HTMLElement[];
      items.forEach((el) => { el.style.display = "none"; });
      wrap.classList.add("converting");
      const form = document.createElement("span");
      form.className = "cm-table-convert";
      const label = document.createElement("span");
      label.textContent = tl("表名");
      const input = document.createElement("input");
      input.value = defaultTableName(view, from, o);
      input.spellcheck = false;
      const msg = document.createElement("span");
      msg.className = "msg";
      const close = () => { form.remove(); items.forEach((el) => { el.style.display = ""; }); wrap.classList.remove("converting"); };
      const ok = document.createElement("button");
      ok.type = "button";
      ok.textContent = tl("转成表格");
      ok.className = "primary";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = tl("取消");
      const go = async () => {
        if (ok.disabled) return;
        ok.disabled = true;
        msg.textContent = "";
        try {
          const t = await Tables.fromMarkdown(input.value.trim(), md);
          useTablesVersion.getState().bump(null);
          const doc = view.state.doc;
          let at = from;
          if (doc.sliceString(at, at + md.length) !== md) at = doc.toString().indexOf(md);
          if (at < 0) { msg.textContent = tl("已建好表格「{name}」，但笔记里的表格已经改过，没有替换", { name: t.name }); ok.disabled = false; return; }
          view.dispatch({ changes: { from: at, to: at + md.length, insert: viewSource(tableViewSpec(t.id)) }, userEvent: "input.table" });
        } catch (e) {
          msg.textContent = (e as Error).message;
          ok.disabled = false;
        }
      };
      for (const el of [input, ok, cancel]) {
        el.addEventListener("mousedown", (e) => e.stopPropagation());
        el.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if ((e as KeyboardEvent).isComposing) return;
          if ((e as KeyboardEvent).key === "Enter") { e.preventDefault(); void go(); }
          else if ((e as KeyboardEvent).key === "Escape") { e.preventDefault(); close(); }
        });
      }
      ok.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); void go(); });
      cancel.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); close(); });
      form.append(label, input, ok, cancel, msg);
      bar.append(form);
      input.focus();
      input.select();
    };
    const updateBar = () => {
      const { r, c } = at();
      delRow.disabled = r < 1;
      delCol.disabled = model.aligns.length <= 1;
      moveColLeft.disabled = c <= 0;
      moveColRight.disabled = c >= model.aligns.length - 1;
      alignBtns.forEach((b, i) => b.classList.toggle("on", model.aligns[c] === (["left", "center", "right"] as const)[i]));
    };

    render();
    updateBar();
    if (pendingCell && pendingCell.source === source) {
      const p = pendingCell;
      pendingCell = null;
      requestAnimationFrame(() => { if (wrap.isConnected) edit(Math.min(p.r, model.rows.length - 1), Math.min(p.c, model.aligns.length - 1), p.select); });
    }
    return wrap;
  }
  ignoreEvent() { return true; }
}

// MARK: 属性

/// ```tasks 查询块：列出符合条件的待办（可以直接勾选、改到期日，点一条打开它所在的笔记）
class TasksQueryWidget extends WidgetType {
  private root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(readonly query: string, readonly open: (target: string) => void,readonly source?:import("./ViewSource").EmbedSource) { super(); }
  eq(o: TasksQueryWidget) { return o.query === this.query; }
  toDOM(view: EditorView) {
    const { dom, mount } = queryShell(view);
    this.root = createRoot(mount);
    this.root.render(this.source ? createElement(NetworkQuery,{source:this.source,query:this.query,open:this.open}):createElement(TaskQueryView, { query: this.query, onOpen: (t: TaskItem) => this.open(t.path.replace(/\.md$/i, "")) }));
    this.resize = observeResize(dom, view);
    return dom;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// ```calendar 查询块：一段时间的日程（只读）
class CalendarQueryWidget extends WidgetType {
  private root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(readonly query: string) { super(); }
  eq(o: CalendarQueryWidget) { return o.query === this.query; }
  toDOM(view: EditorView) {
    const { dom, mount } = queryShell(view);
    this.root = createRoot(mount);
    this.root.render(createElement(CalendarQueryView, { query: this.query }));
    this.resize = observeResize(dom, view);
    return dom;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// ```view 块：嵌入一张表格（只读）
class DataViewWidget extends WidgetType {
  private root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(readonly query: string, readonly source?:import("./ViewSource").EmbedSource) { super(); }
  eq(o: DataViewWidget) { return o.query === this.query && o.source === this.source; }
  toDOM(view: EditorView) {
    const { dom, mount } = queryShell(view);
    this.root = createRoot(mount);
    this.root.render(createElement(DataView, { source: this.query, network:this.source }));
    this.resize = observeResize(dom, view);
    return dom;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// ```pages 查询块：按类型、链接、属性、日期列出页面（点一篇打开）
type PageSelf = { path: string; props: Record<string, PropValue> } | null;
class PagesQueryWidget extends WidgetType {
  private root: Root | null = null;
  private resize: ResizeObserver | null = null;
  private readonly selfKey: string;
  constructor(readonly query: string, readonly self: PageSelf, readonly open: (target: string) => void,readonly source?:import("./ViewSource").EmbedSource) { super(); this.selfKey = JSON.stringify(self); }
  eq(o: PagesQueryWidget) { return o.query === this.query && o.selfKey === this.selfKey; }
  toDOM(view: EditorView) {
    const { dom, mount } = queryShell(view);
    this.root = createRoot(mount);
    this.root.render(this.source ? createElement(NetworkQuery,{source:this.source,query:this.query,open:this.open,self:this.self}):createElement(PagesQueryView, { query: this.query, self: this.self, onOpen: this.open }));
    this.resize = observeResize(dom, view);
    return dom;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

class PropertiesWidget extends WidgetType {
  private root: Root | null = null;
  private resize: ResizeObserver | null = null;
  constructor(readonly fm: string, readonly props: Prop[], readonly entries: FrontmatterEntry[], readonly readOnly: boolean, readonly noteId?: string, readonly tags?: string[]) { super(); }
  eq(other: PropertiesWidget) { return other.fm === this.fm && other.readOnly === this.readOnly && other.noteId === this.noteId; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-props-w";
    this.root = createRoot(dom);
    // 失去焦点时提交可能发生在编辑器更新途中（比如面板正被移除），放到下一轮再改；属性已经被别处改过就不覆盖
    const apply = (entries: FrontmatterEntry[]) => {
      if (view.state.readOnly) return;
      const doc = view.state.doc.toString();
      const cur = splitFrontmatterBlock(doc);
      if ((cur?.fm ?? null) !== this.fm) return;
      const next = setFrontmatterEntries(doc, entries);
      const end = cur ? cur.end : 0;
      const head = next.slice(0, next.length - (doc.length - end));
      view.dispatch({ changes: { from: 0, to: end, insert: head } });
    };
    const commitEntries = (entries: FrontmatterEntry[]) => {
      if (view.state.readOnly) return;
      try { apply(entries); } catch { setTimeout(() => apply(entries), 0); }
    };
    this.root.render(createElement(PropertiesPanel, {
      props: this.props,
      entries: this.entries,
      tags: this.tags,
      noteId: this.noteId,
      onChange: (props) => commitEntries(props.map((prop) => ({ kind: "prop", prop }))),
      onChangeEntries: commitEntries,
      onRaw: () => {
        if (view.state.readOnly) return;
        const line = view.state.doc.line(Math.min(2, view.state.doc.lines));
        view.dispatch({ selection: { anchor: line.from } });
        view.focus();
      },
    }));
    this.resize = observeResize(dom, view);
    return dom;
  }
  destroy() { this.resize?.disconnect(); this.resize = null; const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// 原始 YAML 属性块顶部的快捷栏：点一下把光标移出 frontmatter，切回属性面板（无需手动在 --- 后敲空行）
class RawFrontmatterBarWidget extends WidgetType {
  constructor(readonly fmTo: number) { super(); }
  eq(o: RawFrontmatterBarWidget) { return o.fmTo === this.fmTo; }
  toDOM(view: EditorView) {
    const bar = document.createElement("div");
    bar.className = "cm-fm-raw-bar";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-fm-back-btn";
    btn.textContent = tl("返回属性面板");
    btn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const doc = view.state.doc;
      let end = Math.min(this.fmTo, doc.length);
      if (doc.lines > 1 && doc.line(1).text === "---") {
        for (let i = 2; i <= doc.lines; i++) {
          if (doc.line(i).text.trim() === "---") { end = doc.line(i).to; break; }
        }
      }
      if (end < doc.length) {
        view.dispatch({ selection: { anchor: Math.min(end + 1, doc.length) }, scrollIntoView: true });
      } else {
        view.dispatch({ changes: { from: end, insert: "\n" }, selection: { anchor: end + 1 }, scrollIntoView: true });
      }
      view.focus();
    });
    bar.append(btn);
    return bar;
  }
  ignoreEvent() { return true; }
}

// MARK: 提示框折叠

/// 展开 / 收起提示框（值是提示框第一行的位置）
export const toggleCallout = StateEffect.define<number>();
/// 已经点开的可折叠提示框（默认收起的 [!x]-）和已经收起的（默认展开的 [!x]+）
export const calloutToggled = StateField.define<number[]>({
  create: () => [],
  update(v, tr) {
    let out = tr.docChanged
      ? [...new Set(v.map((p) => tr.changes.mapPos(p, 1, MapMode.TrackDel)).filter((p): p is number => p !== null))]
      : v;
    for (const e of tr.effects) if (e.is(toggleCallout)) out = out.includes(e.value) ? out.filter((x) => x !== e.value) : [...out, e.value];
    return out;
  },
});

export const CALLOUT = /^\s*>\s*\[!([\w-]+)\]([-+]?)[ \t]*(.*)$/;

// MARK: 结构块缓存与按需渲染（文档变更时扫描一次，光标移动仅 O(块数) 比对触碰掩码）

type ParsedBlock =
  | { kind: "table"; from: number; to: number; source: string }
  | { kind: "frontmatter"; from: number; to: number; fm: string; props: Prop[]; entries: FrontmatterEntry[] }
  | { kind: "fence"; from: number; to: number; lang: string; code: string }
  | { kind: "math"; from: number; to: number; src: string }
  | { kind: "comment"; from: number; to: number; lines: number }
  | { kind: "html-comment"; from: number; to: number; lines: number }
  | { kind: "html-svg"; from: number; to: number; svg: string; title: string; caption: string; align: SafeAlign | null }
  | { kind: "html-figure-img"; from: number; to: number; img: SafeImgSpec; caption: string; align: SafeAlign | null }
  | { kind: "html-details"; from: number; to: number; summary: string; body: string; open: boolean }
  | { kind: "html-align"; from: number; to: number; align: SafeAlign; body: string }
  | { kind: "html-hr"; from: number; to: number }
  | { kind: "embed"; from: number; to: number; raw: string; target: string }
  | { kind: "callout"; from: number; to: number; bodyFrom: number; flag: "-" | "+" }
  | { kind: "jot"; pos: number; text: string };

interface ScannedDoc {
  blocks: ParsedBlock[];
  pageProps: Record<string, PropValue>;
}

interface BlockFieldState {
  scanned: ScannedDoc;
  mask: string;
  decos: DecorationSet;
}

export function scanStructuralBlocks(state: EditorState, o: LiveOptions, host: () => NoteMeta | null): ScannedDoc {
  const doc = state.doc;
  const blocks: ParsedBlock[] = [];
  const tableBlocks: { kind: "table"; from: number; to: number; source: string }[] = [];
  let pageProps: Record<string, PropValue> = {};

  // 表格：用语法树（GFM）
  syntaxTree(state).iterate({
    enter: (n) => {
      if (n.name === "FencedCode" || n.name === "CodeBlock") return false;
      if (n.name !== "Table") return;
      const from = doc.lineAt(n.from).from, to = doc.lineAt(n.to).to;
      tableBlocks.push({ kind: "table", from, to, source: doc.sliceString(from, to) });
      return false;
    },
  });

  // 其他按行扫描
  let ln = 1;
  // 开头的属性：使用容错解析，支持在含注释/多行/嵌套 YAML 时仍展示属性面板并无损保留原字段
  if (doc.lines > 1 && doc.line(1).text === "---") {
    for (let i = 2; i <= doc.lines; i++) if (doc.line(i).text.trim() === "---") { ln = i + 1; break; }
    const to = ln > 1 ? doc.line(ln - 1).to : 0;
    const block = ln > 1 ? splitFrontmatterBlock(doc.sliceString(0, to) + "\n") : null;
    if (block) {
      const entries = parseFrontmatterEntries(block.fm);
      const props = entries.filter((e): e is { kind: "prop"; prop: Prop } => e.kind === "prop").map((e) => e.prop);
      pageProps = Object.fromEntries(props.map((p) => [p.key, p.value]));
      blocks.push({ kind: "frontmatter", from: 0, to, fm: block.fm, props, entries });
    }
  }

  const lineText = (i: number) => doc.line(i).text;
  const sliceLines = (a: number, b: number) => doc.sliceString(doc.line(a).from, doc.line(b).to);

  while (ln <= doc.lines) {
    const line = doc.line(ln);
    const t = line.text;
    const fence = /^\s*(```|~~~)\s*([\w+#.-]*)/.exec(t);
    if (fence) {
      let end = ln + 1;
      while (end <= doc.lines && !doc.line(end).text.trimStart().startsWith(fence[1])) end++;
      const last = doc.line(Math.min(end, doc.lines));
      const flang = fence[2].toLowerCase();
      if (end <= doc.lines && !(o.library && ["calendar", "html", "htm", "svg"].includes(flang))) {
        if (flang === "mermaid" || flang === "html" || flang === "htm" || flang === "svg") {
          if (end > ln + 1) {
            const code = doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to);
            if (code.trim()) blocks.push({ kind: "fence", from: line.from, to: last.to, lang: flang, code });
          }
        } else if (flang === "tasks" || flang === "pages" || flang === "view" || flang === "calendar") {
          const code = end > ln + 1 ? doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to) : "";
          blocks.push({ kind: "fence", from: line.from, to: last.to, lang: flang, code });
        }
      }
      ln = end + 1;
      continue;
    }
    // $$ 公式块
    if (/^\s*\$\$/.test(t)) {
      const one = /^\s*\$\$(.+)\$\$\s*$/.exec(t);
      let end = ln, src = "";
      if (one) src = one[1];
      else {
        end = ln + 1;
        while (end <= doc.lines && !doc.line(end).text.includes("$$")) end++;
        if (end > doc.lines) { ln++; continue; }
        const first = t.replace(/^\s*\$\$/, "");
        const lastText = doc.line(end).text.replace(/\$\$\s*$/, "");
        src = [first, ...Array.from({ length: end - ln - 1 }, (_, i) => doc.line(ln + 1 + i).text), lastText].join("\n").trim();
      }
      const last = doc.line(end);
      if (src.trim()) blocks.push({ kind: "math", from: line.from, to: last.to, src });
      ln = end + 1;
      continue;
    }
    // %% 多行注释 %%
    const trimmed = t.trim();
    if (trimmed.startsWith("%%") && !(trimmed.length >= 4 && trimmed.slice(2).includes("%%"))) {
      let end = ln + 1;
      while (end <= doc.lines && !doc.line(end).text.includes("%%")) end++;
      if (end <= doc.lines) {
        const last = doc.line(end);
        blocks.push({ kind: "comment", from: line.from, to: last.to, lines: end - ln + 1 });
        ln = end + 1;
        continue;
      }
    }
    // 安全块级 HTML（<!-- -->、<hr>、<figure>、<svg>、<details>、<div/p align>）
    const htmlBlock = matchSafeHtmlBlockAt(doc.lines, lineText, sliceLines, ln);
    if (htmlBlock) {
      const from = doc.line(htmlBlock.startLine).from;
      const to = doc.line(htmlBlock.endLine).to;
      if (htmlBlock.kind === "html-comment") blocks.push({ kind: "html-comment", from, to, lines: htmlBlock.lines });
      else if (htmlBlock.kind === "html-hr") blocks.push({ kind: "html-hr", from, to });
      else if (htmlBlock.kind === "html-svg") blocks.push({ kind: "html-svg", from, to, svg: htmlBlock.svg, title: htmlBlock.title, caption: htmlBlock.caption, align: htmlBlock.align });
      else if (htmlBlock.kind === "html-figure-img") blocks.push({ kind: "html-figure-img", from, to, img: htmlBlock.img, caption: htmlBlock.caption, align: htmlBlock.align });
      else if (htmlBlock.kind === "html-details") blocks.push({ kind: "html-details", from, to, summary: htmlBlock.summary, body: htmlBlock.body, open: htmlBlock.open });
      else if (htmlBlock.kind === "html-align") blocks.push({ kind: "html-align", from, to, align: htmlBlock.align, body: htmlBlock.body });
      ln = htmlBlock.endLine + 1;
      continue;
    }
    // 整行的嵌入 ![[笔记]]（图片由行内处理）
    const em = /^\s*!\[\[([^\[\]\n|]+?)(?:\|[^\[\]\n]*)?\]\]\s*$/.exec(t);
    if (em) {
      const raw = em[1].trim();
      const target = raw.split("#")[0].trim();
      if (!IMG_EXT.test(target)) {
        blocks.push({ kind: "embed", from: line.from, to: line.to, raw, target });
        ln++;
        continue;
      }
    }
    // 可折叠的提示框：收起时只留第一行
    const co = CALLOUT.exec(t);
    if (co && (co[2] === "-" || co[2] === "+")) {
      let end = ln;
      while (end + 1 <= doc.lines && /^\s*>/.test(doc.line(end + 1).text)) end++;
      if (end > ln) blocks.push({ kind: "callout", from: line.from, to: doc.line(end).to, bodyFrom: line.to + 1, flag: co[2] });
      ln = end + 1;
      continue;
    }
    ln++;
  }

  // 合并 GFM 表格（排除已被外层 HTML 块如 <details>/<div align> 包裹的表格，避免替换区间重叠）
  const ranged = blocks.filter((b): b is Exclude<ParsedBlock, { kind: "jot" }> => b.kind !== "jot");
  for (const tb of tableBlocks) {
    if (!ranged.some((b) => tb.from < b.to && tb.to > b.from)) blocks.push(tb);
  }

  // 「## 随手记」「## 随心聊」里的每一条：行末（鼠标移上去时）显示 转成页面 / 并入… / 写成博客
  const hostNote = host();
  if (hostNote && !o.library) {
    let level = 0;
    for (let i = 1; i <= doc.lines; i++) {
      const line = doc.line(i);
      const h = /^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line.text);
      if (h) { if (level && h[1].length <= level) level = 0; if (!level && JOURNAL_HEADINGS.includes(h[2])) level = h[1].length; continue; }
      if (!level) continue;
      const item = /^[-*+][ \t]+(?!\[[ xX]\])(\S.*)$/.exec(line.text);
      if (!item) continue;
      let text = item[1];
      for (let j = i + 1; j <= doc.lines && /^[ \t]+\S/.test(doc.line(j).text); j++) text += "\n" + doc.line(j).text.trim();
      blocks.push({ kind: "jot", pos: line.to, text });
    }
  }

  return { blocks, pageProps };
}

function computeBlockMask(blocks: ParsedBlock[], state: EditorState, toggled: number[], hostNote: NoteMeta | null, o: LiveOptions): string {
  const ro = state.readOnly;
  const sel = state.selection.ranges;
  const touched = (from: number, to: number) => !ro && sel.some((r) => r.from <= to && r.to >= from);
  let mask = `${ro ? "R" : "E"}:${hostNote?.id ?? ""}:${hostNote?.path ?? ""}:`;
  for (const b of blocks) {
    if (b.kind === "jot") continue;
    if (b.kind === "frontmatter") {
      const inside = !ro && sel.some((r) => r.from > 0 && r.from < b.to);
      mask += inside ? "1" : "0";
    } else if (b.kind === "callout") {
      const isToggled = toggled.includes(b.from);
      const folded = b.flag === "-" ? !isToggled : isToggled;
      mask += folded && !touched(b.from, b.to) ? "F" : "O";
    } else if (b.kind === "embed") {
      const emFile = !o.library && isHtmlFile(b.target) ? fileByName(b.target, hostNote?.path) : undefined;
      mask += touched(b.from, b.to) ? "1" : `0[${emFile ? `${emFile.id}:${emFile.rev}:${emFile.hash}` : "-"}]`;
    } else if (b.kind === "html-figure-img") {
      const isExt = /^https?:|^data:|^blob:/i.test(b.img.src);
      const key = isExt ? `ext:${b.img.src}` : (o.imageKey?.(decodeSafe(b.img.src)) ?? b.img.src);
      mask += touched(b.from, b.to) ? "1" : `0[${key}]`;
    } else {
      mask += touched(b.from, b.to) ? "1" : "0";
    }
  }
  return mask;
}

function buildDecorations(scanned: ScannedDoc, state: EditorState, o: LiveOptions, host: () => NoteMeta | null): DecorationSet {
  const decos: Range<Decoration>[] = [];
  const sel = state.selection.ranges;
  const ro = state.readOnly;
  const touched = (from: number, to: number) => !ro && sel.some((r) => r.from <= to && r.to >= from);
  const toggled = state.field(calloutToggled, false) ?? [];
  const hostNote = host();

  for (const b of scanned.blocks) {
    switch (b.kind) {
      case "table":
        if (!touched(b.from, b.to)) decos.push(Decoration.replace({ widget: new TableWidget(b.source, o, ro), block: true }).range(b.from, b.to));
        break;
      case "frontmatter": {
        const inside = sel.some((r) => r.from > 0 && r.from < b.to);
        if (ro) decos.push(Decoration.replace({ block: true }).range(b.from, b.to));
        else if (!inside) {
          decos.push(Decoration.replace({
            widget: new PropertiesWidget(b.fm, b.props, b.entries, ro, hostNote?.id, o.library ? [...new Set(o.library.list().flatMap((n) => n.tags))] : undefined),
            block: true,
          }).range(b.from, b.to));
        } else {
          decos.push(Decoration.widget({ widget: new RawFrontmatterBarWidget(b.to), block: true, side: -1 }).range(b.from));
        }
        break;
      }
      case "fence":
        if (touched(b.from, b.to)) break;
        if (b.lang === "mermaid") decos.push(Decoration.replace({ widget: new MermaidWidget(b.code), block: true }).range(b.from, b.to));
        else if (b.lang === "html" || b.lang === "htm" || b.lang === "svg") decos.push(Decoration.replace({ widget: new CodePreviewWidget(b.code, b.lang === "svg"), block: true }).range(b.from, b.to));
        else if (b.lang === "tasks") decos.push(Decoration.replace({ widget: new TasksQueryWidget(b.code, o.openLink, o.library?.table), block: true }).range(b.from, b.to));
        else if (b.lang === "pages") {
          const h = o.host?.();
          const self = h ? { path: h.path, props: scanned.pageProps } : null;
          decos.push(Decoration.replace({ widget: new PagesQueryWidget(b.code, self, o.openLink, o.library?.table), block: true }).range(b.from, b.to));
        } else if (b.lang === "view") decos.push(Decoration.replace({ widget: new DataViewWidget(b.code, o.library?.table), block: true }).range(b.from, b.to));
        else if (b.lang === "calendar") decos.push(Decoration.replace({ widget: new CalendarQueryWidget(b.code), block: true }).range(b.from, b.to));
        break;
      case "math":
        if (!touched(b.from, b.to)) decos.push(Decoration.replace({ widget: new MathBlockWidget(b.src), block: true }).range(b.from, b.to));
        break;
      case "comment":
        if (!touched(b.from, b.to)) decos.push(Decoration.replace({ widget: new CommentWidget(b.lines), block: true }).range(b.from, b.to));
        break;
      case "html-comment":
        if (!touched(b.from, b.to)) decos.push(Decoration.replace({ widget: new HtmlCommentWidget(b.lines, ro), block: true }).range(b.from, b.to));
        break;
      case "html-hr":
        if (!touched(b.from, b.to)) decos.push(Decoration.replace({ widget: new HtmlHrWidget(), block: true }).range(b.from, b.to));
        break;
      case "html-svg":
        if (!touched(b.from, b.to)) decos.push(Decoration.replace({ widget: new InlineSvgWidget(b.svg, b.title, b.caption, b.align, ro), block: true }).range(b.from, b.to));
        break;
      case "html-figure-img": {
        if (touched(b.from, b.to)) break;
        const isExt = /^https?:/i.test(b.img.src);
        const isDirect = /^data:|^blob:/i.test(b.img.src);
        const decoded = isExt || isDirect ? b.img.src : decodeSafe(b.img.src);
        const srcPromise = isDirect ? Promise.resolve(b.img.src) : isExt ? (o.library ? null : Promise.resolve(b.img.src)) : o.imageURL(decoded);
        const key = isExt || isDirect ? `ext:${b.img.src}` : (o.imageKey?.(decoded) ?? `local:${decoded}`);
        decos.push(Decoration.replace({ widget: new FigureImgWidget(b.img, b.caption, b.align, srcPromise, key, ro, o.onImageClick), block: true }).range(b.from, b.to));
        break;
      }
      case "html-details":
        if (!touched(b.from, b.to)) decos.push(Decoration.replace({ widget: new DetailsWidget(b.summary, b.body, b.open, ro, o), block: true }).range(b.from, b.to));
        break;
      case "html-align":
        if (!touched(b.from, b.to)) decos.push(Decoration.replace({ widget: new AlignBlockWidget(b.align, b.body, ro, o), block: true }).range(b.from, b.to));
        break;
      case "embed": {
        if (touched(b.from, b.to)) break;
        const emFile = !o.library && isHtmlFile(b.target) ? fileByName(b.target, hostNote?.path) : undefined;
        if (emFile) decos.push(Decoration.replace({ widget: new HtmlEmbedWidget(emFile), block: true }).range(b.from, b.to));
        else decos.push(Decoration.replace({ widget: new EmbedWidget(b.raw, hostNote, o), block: true }).range(b.from, b.to));
        break;
      }
      case "callout": {
        const isToggled = toggled.includes(b.from);
        const folded = b.flag === "-" ? !isToggled : isToggled;
        if (folded && !touched(b.from, b.to)) decos.push(Decoration.replace({ block: true }).range(b.bodyFrom, b.to));
        break;
      }
      case "jot":
        if (hostNote && !o.library) decos.push(Decoration.widget({ widget: new JotActionsWidget(b.text, hostNote.id), side: 1 }).range(b.pos));
        break;
    }
  }
  return Decoration.set(decos, true);
}

/// 随手记一条后面的操作按钮：交给助理侧栏去做
class JotActionsWidget extends WidgetType {
  constructor(readonly text: string, readonly noteId: string) { super(); }
  eq(o: JotActionsWidget) { return o.text === this.text && o.noteId === this.noteId; }
  toDOM() {
    const box = document.createElement("span");
    box.className = "cm-jot-actions";
    for (const a of jotActions()) {
      const b = document.createElement("button");
      b.textContent = tl(a.label);
      b.title = tl(a.hint);
      b.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      b.addEventListener("click", (e) => {
        e.preventDefault();
        useAgentRequest.getState().send({ noteId: this.noteId, prompt: jotPrompt(a.kind, this.text), selection: this.text, output: "note", jot: { kind: a.kind, text: this.text } });
      });
      box.append(b);
    }
    return box;
  }
  ignoreEvent() { return true; }
}

export function blockPreview(o: LiveOptions, host: () => NoteMeta | null) {
  const createState = (state: EditorState): BlockFieldState => {
    const scanned = scanStructuralBlocks(state, o, host);
    const toggled = state.field(calloutToggled, false) ?? [];
    const mask = computeBlockMask(scanned.blocks, state, toggled, host(), o);
    return { scanned, mask, decos: buildDecorations(scanned, state, o, host) };
  };
  return [
    calloutToggled,
    StateField.define<BlockFieldState>({
      create: createState,
      update(value, tr) {
        const treeChanged = syntaxTree(tr.startState) !== syntaxTree(tr.state);
        if (tr.docChanged || treeChanged) return createState(tr.state);
        const roChanged = tr.startState.readOnly !== tr.state.readOnly;
        const calloutChanged = tr.effects.some((e) => e.is(toggleCallout));
        const refreshed = tr.effects.some((e) => e.is(refreshPreview));
        if (!tr.selection && !roChanged && !calloutChanged && !refreshed) return value;
        const toggled = tr.state.field(calloutToggled, false) ?? [];
        const mask = computeBlockMask(value.scanned.blocks, tr.state, toggled, host(), o);
        if (mask === value.mask && !calloutChanged && !refreshed) return value;
        return { scanned: value.scanned, mask, decos: buildDecorations(value.scanned, tr.state, o, host) };
      },
      provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
    }),
  ];
}

