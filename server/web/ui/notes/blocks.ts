// 实时预览里跨行的块：表格、嵌入的笔记（![[笔记]] / ![[笔记#标题]] / ![[笔记#^块ID]]）、$$ 公式、Mermaid 图、
// %% 多行注释 %%、折叠的提示框（> [!note]-）。光标不在块里时换成渲染好的样子，点一下进入原文编辑。
// 跨行的替换只能放在 StateField 里（ViewPlugin 不允许替换换行）。
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Range, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import katex from "katex";
import { createRoot, type Root } from "react-dom/client";
import { createElement } from "react";
import { Markdown } from "../../markdown/Markdown";
import { TaskQueryView } from "./Todos";
import { CalendarQueryView } from "./CalendarQuery";
import { PagesQueryView } from "./PagesQuery";
import { JOURNAL_HEADINGS } from "../../../src/notes/journal";
import { JOT_ACTIONS, jotPrompt, useAgentRequest } from "../../lib/agentRequest";
import type { TaskItem } from "../../lib/todo";
import { NotesAPI, baseName, cachedRaw, cachedText, resolveLink, useNotes, type NoteMeta } from "../../lib/notes";
import { CodePreviewCard, HtmlCard, isHtmlFile } from "../HtmlPreview";
import { extractSubpath } from "../../../src/notes/structure";
import { evaluateTable, isFormula, FORMULA_ERRORS } from "../../../src/notes/formula";
import { parseProperties, setFrontmatter, splitFrontmatterBlock, type Prop, type PropValue } from "../../../src/notes/properties";
import { PropertiesPanel } from "./Properties";
import type { LiveOptions } from "./livePreview";

export const IMG_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/i;

/// 进入原文编辑：把光标放到块的开头
function enter(view: EditorView, dom: HTMLElement) {
  const pos = view.posAtDOM(dom);
  view.dispatch({ selection: { anchor: pos } });
  view.focus();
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

const mermaidCache = new Map<string, string>();
let mermaidSeq = 0;
let mermaidLoad: Promise<typeof import("mermaid").default> | null = null;

export async function renderMermaid(code: string): Promise<string> {
  const dark = document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const key = `${dark ? "d" : "l"}:${code}`;
  const hit = mermaidCache.get(key);
  if (hit) return hit;
  mermaidLoad ??= import("mermaid").then((m) => m.default);
  const mermaid = await mermaidLoad;
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default", fontFamily: "inherit" });
  const { svg } = await mermaid.render(`mmd-${++mermaidSeq}`, code);
  mermaidCache.set(key, svg);
  return svg;
}

class MermaidWidget extends WidgetType {
  constructor(readonly code: string) { super(); }
  eq(o: MermaidWidget) { return o.code === this.code; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-mermaid";
    d.textContent = "正在绘制图表…";
    renderMermaid(this.code).then((svg) => { d.innerHTML = svg; view.requestMeasure(); })
      .catch((e) => { d.classList.add("error"); d.textContent = `Mermaid 图有错误：${e instanceof Error ? e.message.split("\n")[0] : String(e)}`; });
    d.addEventListener("mousedown", (e) => { e.preventDefault(); enter(view, d); });
    return d;
  }
  ignoreEvent() { return true; }
}

// MARK: 网页 / SVG

/// ```html / ```svg 代码块：显示预览（网页在沙盒外壳页里运行），「编辑代码」进入原文
class CodePreviewWidget extends WidgetType {
  root: Root | null = null;
  constructor(readonly code: string, readonly svg: boolean) { super(); }
  eq(o: CodePreviewWidget) { return o.code === this.code && o.svg === this.svg; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-html-block";
    d.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(d);
    this.root.render(createElement(CodePreviewCard, { code: this.code, svg: this.svg, onEdit: () => enter(view, d) }));
    setTimeout(() => view.requestMeasure(), 50);
    return d;
  }
  destroy() { const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// 整行的 ![[页面.html]]：附件里的网页直接显示
class HtmlEmbedWidget extends WidgetType {
  root: Root | null = null;
  constructor(readonly note: NoteMeta) { super(); }
  eq(o: HtmlEmbedWidget) { return o.note.id === this.note.id && o.note.rev === this.note.rev; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-html-block";
    d.addEventListener("mousedown", (e) => e.stopPropagation());
    const n = this.note;
    const download = () => void cachedRaw(n).then((u) => { const a = document.createElement("a"); a.href = u; a.download = baseName(n.path); a.click(); });
    this.root = createRoot(d);
    this.root.render(createElement(HtmlCard, { load: () => cachedText(n), title: baseName(n.path), onDownload: download, onEdit: () => enter(view, d) }));
    setTimeout(() => view.requestMeasure(), 50);
    return d;
  }
  destroy() { const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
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
    d.textContent = `%% 注释（${this.lines} 行，阅读时不显示）`;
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
  const notes = Object.values(useNotes.getState().notes);
  const hit = resolveLink(target, notes.filter((n) => n.kind === "md").map((n) => n.path), from?.path);
  const n = hit ? notes.find((x) => x.path === hit) : undefined;
  if (!n) return null;
  const r = await NotesAPI.read(n.id);
  const part = extractSubpath(r.content ?? "", sub);
  if (part === null) return null;
  return { note: r.note, text: await embedMarkdown(part, r.note, depth) };
}

class EmbedWidget extends WidgetType {
  root: Root | null = null;
  unsub: (() => void) | null = null;
  constructor(readonly link: string, readonly host: NoteMeta | null, readonly o: LiveOptions) { super(); }
  eq(o: EmbedWidget) { return o.link === this.link; }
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
    edit.textContent = "编辑链接";
    edit.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); enter(view, wrap); });
    head.append(title, edit);
    const body = document.createElement("div");
    body.className = "cm-embed-body";
    body.textContent = "正在载入…";
    wrap.append(head, body);
    // 嵌入内容里的链接在应用里打开
    body.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest("a");
      const href = a?.getAttribute("href") ?? "";
      if (href.startsWith("#note:")) { e.preventDefault(); e.stopPropagation(); this.o.openLink(decodeURIComponent(href.slice(6))); }
    }, true);
    body.addEventListener("mousedown", (e) => e.stopPropagation());

    let lastRev = -1;
    const load = () => {
      embedContent(this.link, this.host, 0).then((r) => {
        if (!wrap.isConnected && lastRev !== -1) return;
        if (!r) { body.textContent = `找不到「${this.link}」`; body.classList.add("missing"); return; }
        lastRev = r.note.rev;
        body.textContent = "";
        this.root ??= createRoot(body);
        this.root.render(createElement(Markdown, { text: r.text, className: "embed-md" }));
        setTimeout(() => view.requestMeasure(), 50);
      }).catch(() => { body.textContent = "载入失败"; });
    };
    load();
    // 被嵌入的笔记改了：重新载入
    this.unsub = useNotes.subscribe((s, prev) => {
      if (s.notes === prev.notes || lastRev < 0) return;
      const target = this.link.split("#")[0].trim();
      const all = Object.values(s.notes);
      const hit = resolveLink(target, all.filter((n) => n.kind === "md").map((n) => n.path), this.host?.path);
      const n = hit ? all.find((x) => x.path === hit) : undefined;
      if (n && n.rev !== lastRev) load();
    });
    return wrap;
  }
  destroy() {
    this.unsub?.();
    const r = this.root;
    this.root = null;
    if (r) setTimeout(() => r.unmount(), 0);
  }
  ignoreEvent() { return true; }
}

// MARK: 表格

/// 一行表格 → 单元格（去掉首尾的 |，\| 不算分隔，行内代码里的 | 也不算）
export function tableCells(row: string): string[] {
  let s = row.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const out: string[] = [];
  let cur = "", code = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (c === "`") code = !code;
    if (c === "|" && !code) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out;
}

/// 单元格里的行内 Markdown：加粗、斜体、删除线、高亮、行内代码、公式、[[双链]]、[链接](地址)
export function renderInline(text: string, into: HTMLElement, o: LiveOptions) {
  const re = /(`[^`]+`)|(\*\*|__)(.+?)\2|(~~)(.+?)~~|(==)(.+?)==|(?<![*\w])([*_])([^*_]+?)\8(?![*\w])|(!?)\[\[([^\[\]]+?)\]\]|\[([^\]]*)\]\(([^)\s]+)\)|\$([^$\n]+?)\$|<br\s*\/?>/g;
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
        if (/^[a-z][a-z0-9+.-]*:/i.test(href)) window.open(href, "_blank", "noopener,noreferrer");
        else o.openLink(decodeSafe(href).replace(/^\.\//, "").replace(/#.*$/, ""));
      });
      into.append(a);
    } else if (m[14] !== undefined) {
      const s = document.createElement("span");
      s.innerHTML = renderMath(m[14], false);
      into.append(s);
    } else into.append(document.createElement("br"));
  }
  if (last < text.length) into.append(text.slice(last));
}

export function decodeSafe(s: string) { try { return decodeURIComponent(s); } catch { return s; } }

class TableWidget extends WidgetType {
  constructor(readonly source: string, readonly o: LiveOptions) { super(); }
  eq(other: TableWidget) { return other.source === this.source; }
  toDOM(view: EditorView) {
    const rows = this.source.split("\n");
    const aligns = tableCells(rows[1] ?? "").map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left"));
    const cols = Math.max(aligns.length, 1);
    const wrap = document.createElement("div");
    wrap.className = "cm-table-w";
    const table = document.createElement("table");
    const add = (parent: HTMLElement, cells: string[], tag: "th" | "td") => {
      const tr = document.createElement("tr");
      for (let c = 0; c < cols; c++) {
        const cell = document.createElement(tag);
        cell.style.textAlign = aligns[c] ?? "left";
        renderInline(cells[c] ?? "", cell, this.o);
        tr.append(cell);
      }
      parent.append(tr);
    };
    // 以「=」开头的单元格是公式：显示计算结果，鼠标停留看公式
    const raw = [rows[0], ...rows.slice(2)].map(tableCells);
    const values = raw.some((r) => r.some(isFormula)) ? evaluateTable(raw) : raw;
    const decorate = (tr: HTMLElement, r: number) => {
      raw[r].forEach((cell, c) => {
        if (!isFormula(cell) || c >= cols) return;
        const td = tr.children[c] as HTMLElement;
        td.textContent = values[r][c];
        td.classList.add("cm-formula");
        if (FORMULA_ERRORS.includes(values[r][c])) td.classList.add("error");
        if (td.style.textAlign === "left" && !FORMULA_ERRORS.includes(values[r][c]) && /^-?[\d.]+(e[-+]?\d+)?$/.test(values[r][c])) td.style.textAlign = "right";
        td.title = cell.trim();
      });
    };
    const thead = document.createElement("thead");
    add(thead, raw[0], "th");
    decorate(thead.lastElementChild as HTMLElement, 0);
    const tbody = document.createElement("tbody");
    raw.slice(1).forEach((cells, i) => { add(tbody, cells, "td"); decorate(tbody.lastElementChild as HTMLElement, i + 1); });
    table.append(thead, tbody);
    wrap.append(table);
    wrap.addEventListener("mousedown", (e) => { e.preventDefault(); enter(view, wrap); });
    return wrap;
  }
  ignoreEvent() { return true; }
}

// MARK: 属性

/// ```tasks 查询块：列出符合条件的待办（可以直接勾选、改到期日，点一条打开它所在的笔记）
class TasksQueryWidget extends WidgetType {
  private root: Root | null = null;
  constructor(readonly query: string, readonly open: (target: string) => void) { super(); }
  eq(o: TasksQueryWidget) { return o.query === this.query; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-tasks-query";
    dom.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(dom);
    this.root.render(createElement(TaskQueryView, { query: this.query, onOpen: (t: TaskItem) => this.open(t.path.replace(/\.md$/i, "")) }));
    setTimeout(() => view.requestMeasure(), 50);
    return dom;
  }
  destroy() { const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// ```calendar 查询块：一段时间的日程（只读）
class CalendarQueryWidget extends WidgetType {
  private root: Root | null = null;
  constructor(readonly query: string) { super(); }
  eq(o: CalendarQueryWidget) { return o.query === this.query; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-tasks-query";
    dom.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(dom);
    this.root.render(createElement(CalendarQueryView, { query: this.query }));
    setTimeout(() => view.requestMeasure(), 50);
    return dom;
  }
  destroy() { const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// ```pages 查询块：按类型、链接、属性、日期列出页面（点一篇打开）
type PageSelf = { path: string; props: Record<string, PropValue> } | null;
class PagesQueryWidget extends WidgetType {
  private root: Root | null = null;
  private readonly selfKey: string;
  constructor(readonly query: string, readonly self: PageSelf, readonly open: (target: string) => void) { super(); this.selfKey = JSON.stringify(self); }
  eq(o: PagesQueryWidget) { return o.query === this.query && o.selfKey === this.selfKey; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-tasks-query";
    dom.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(dom);
    this.root.render(createElement(PagesQueryView, { query: this.query, self: this.self, onOpen: this.open }));
    setTimeout(() => view.requestMeasure(), 50);
    return dom;
  }
  destroy() { const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

class PropertiesWidget extends WidgetType {
  private root: Root | null = null;
  constructor(readonly fm: string, readonly props: Prop[]) { super(); }
  eq(other: PropertiesWidget) { return other.fm === this.fm; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-props-w";
    this.root = createRoot(dom);
    // 失去焦点时提交可能发生在编辑器更新途中（比如面板正被移除），放到下一轮再改；属性已经被别处改过就不覆盖
    const apply = (props: Prop[]) => {
      const doc = view.state.doc.toString();
      const cur = splitFrontmatterBlock(doc);
      if ((cur?.fm ?? null) !== this.fm) return;
      const next = setFrontmatter(doc, props);
      const end = cur ? cur.end : 0;
      const head = next.slice(0, next.length - (doc.length - end));
      view.dispatch({ changes: { from: 0, to: end, insert: head } });
    };
    const commit = (props: Prop[]) => {
      try { apply(props); } catch { setTimeout(() => apply(props), 0); }
    };
    this.root.render(createElement(PropertiesPanel, {
      props: this.props,
      onChange: commit,
      onRaw: () => { view.dispatch({ selection: { anchor: 4 } }); view.focus(); },
    }));
    return dom;
  }
  destroy() { const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

// MARK: 提示框折叠

/// 展开 / 收起提示框（值是提示框第一行的位置）
export const toggleCallout = StateEffect.define<number>();
/// 已经点开的可折叠提示框（默认收起的 [!x]-）和已经收起的（默认展开的 [!x]+）
export const calloutToggled = StateField.define<number[]>({
  create: () => [],
  update(v, tr) {
    let out = tr.docChanged ? v.map((p) => tr.changes.mapPos(p)) : v;
    for (const e of tr.effects) if (e.is(toggleCallout)) out = out.includes(e.value) ? out.filter((x) => x !== e.value) : [...out, e.value];
    return out;
  },
});

export const CALLOUT = /^\s*>\s*\[!([\w-]+)\]([-+]?)[ \t]*(.*)$/;

// MARK: 扫描

function build(state: EditorState, o: LiveOptions, host: () => NoteMeta | null): DecorationSet {
  const doc = state.doc;
  const decos: Range<Decoration>[] = [];
  const sel = state.selection.ranges;
  const touched = (from: number, to: number) => sel.some((r) => r.from <= to && r.to >= from);
  const toggled = state.field(calloutToggled, false) ?? [];

  // 表格：用语法树（GFM）
  syntaxTree(state).iterate({
    enter: (n) => {
      if (n.name === "FencedCode" || n.name === "CodeBlock") return false;
      if (n.name !== "Table") return;
      const from = doc.lineAt(n.from).from, to = doc.lineAt(n.to).to;
      if (!touched(from, to)) decos.push(Decoration.replace({ widget: new TableWidget(doc.sliceString(from, to), o), block: true }).range(from, to));
      return false;
    },
  });

  // 其他按行扫描
  let ln = 1;
  let pageProps: Record<string, PropValue> = {};
  // 开头的属性：光标不在里面时显示成属性面板（不支持的写法显示原文）
  if (doc.lines > 1 && doc.line(1).text === "---") {
    for (let i = 2; i <= doc.lines; i++) if (doc.line(i).text.trim() === "---") { ln = i + 1; break; }
    const to = ln > 1 ? doc.line(ln - 1).to : 0;
    const block = ln > 1 ? splitFrontmatterBlock(doc.sliceString(0, to) + "\n") : null;
    const props = block ? parseProperties(block.fm) : null;
    const inside = sel.some((r) => r.from > 0 && r.from < to);
    if (props) pageProps = Object.fromEntries(props.map((p) => [p.key, p.value]));
    if (block && props && !inside) decos.push(Decoration.replace({ widget: new PropertiesWidget(block.fm, props), block: true }).range(0, to));
  }
  while (ln <= doc.lines) {
    const line = doc.line(ln);
    const t = line.text;
    const fence = /^\s*(```|~~~)\s*([\w+#.-]*)/.exec(t);
    if (fence) {
      let end = ln + 1;
      while (end <= doc.lines && !doc.line(end).text.trimStart().startsWith(fence[1])) end++;
      const last = doc.line(Math.min(end, doc.lines));
      if (fence[2].toLowerCase() === "mermaid" && end <= doc.lines && end > ln + 1 && !touched(line.from, last.to)) {
        const code = doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to);
        if (code.trim()) decos.push(Decoration.replace({ widget: new MermaidWidget(code), block: true }).range(line.from, last.to));
      }
      const flang = fence[2].toLowerCase();
      if ((flang === "html" || flang === "htm" || flang === "svg") && end <= doc.lines && end > ln + 1 && !touched(line.from, last.to)) {
        const code = doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to);
        if (code.trim()) decos.push(Decoration.replace({ widget: new CodePreviewWidget(code, flang === "svg"), block: true }).range(line.from, last.to));
      }
      if (fence[2].toLowerCase() === "tasks" && end <= doc.lines && !touched(line.from, last.to)) {
        const code = end > ln + 1 ? doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to) : "";
        decos.push(Decoration.replace({ widget: new TasksQueryWidget(code, o.openLink), block: true }).range(line.from, last.to));
      }
      if (fence[2].toLowerCase() === "pages" && end <= doc.lines && !touched(line.from, last.to)) {
        const code = end > ln + 1 ? doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to) : "";
        const host = o.host?.();
        const self = host ? { path: host.path, props: pageProps } : null;
        decos.push(Decoration.replace({ widget: new PagesQueryWidget(code, self, o.openLink), block: true }).range(line.from, last.to));
      }
      if (fence[2].toLowerCase() === "calendar" && end <= doc.lines && !touched(line.from, last.to)) {
        const code = end > ln + 1 ? doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to) : "";
        decos.push(Decoration.replace({ widget: new CalendarQueryWidget(code), block: true }).range(line.from, last.to));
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
      if (!touched(line.from, last.to) && src.trim()) decos.push(Decoration.replace({ widget: new MathBlockWidget(src), block: true }).range(line.from, last.to));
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
        if (!touched(line.from, last.to)) decos.push(Decoration.replace({ widget: new CommentWidget(end - ln + 1), block: true }).range(line.from, last.to));
        ln = end + 1;
        continue;
      }
    }
    // 整行的嵌入 ![[笔记]]（图片由行内处理）
    const em = /^\s*!\[\[([^\[\]\n|]+?)(?:\|[^\[\]\n]*)?\]\]\s*$/.exec(t);
    const emFile = em && isHtmlFile(em[1].split("#")[0].trim()) ? fileByName(em[1].split("#")[0].trim(), host()?.path) : undefined;
    if (emFile && !touched(line.from, line.to)) {
      decos.push(Decoration.replace({ widget: new HtmlEmbedWidget(emFile), block: true }).range(line.from, line.to));
      ln++;
      continue;
    }
    if (em && !IMG_EXT.test(em[1].split("#")[0].trim()) && !touched(line.from, line.to)) {
      decos.push(Decoration.replace({ widget: new EmbedWidget(em[1].trim(), host(), o), block: true }).range(line.from, line.to));
      ln++;
      continue;
    }
    // 可折叠的提示框：收起时只留第一行
    const co = CALLOUT.exec(t);
    if (co && co[2]) {
      let end = ln;
      while (end + 1 <= doc.lines && /^\s*>/.test(doc.line(end + 1).text)) end++;
      const isToggled = toggled.includes(line.from);
      const folded = co[2] === "-" ? !isToggled : isToggled;
      if (folded && end > ln && !touched(line.from, doc.line(end).to)) {
        decos.push(Decoration.replace({ block: true }).range(line.to + 1, doc.line(end).to));
      }
      ln = end + 1;
      continue;
    }
    ln++;
  }
  // 「## 随手记」「## 对话记」里的每一条：行末（鼠标移上去时）显示 转成页面 / 并入… / 写成博客
  const hostNote = host();
  if (hostNote) {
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
      decos.push(Decoration.widget({ widget: new JotActionsWidget(text, hostNote.id), side: 1 }).range(line.to));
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
    for (const a of JOT_ACTIONS) {
      const b = document.createElement("button");
      b.textContent = a.label;
      b.title = a.hint;
      b.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      b.addEventListener("click", (e) => {
        e.preventDefault();
        useAgentRequest.getState().send({ noteId: this.noteId, prompt: jotPrompt(a.kind, this.text), selection: this.text, output: "note" });
      });
      box.append(b);
    }
    return box;
  }
  ignoreEvent() { return true; }
}

export function blockPreview(o: LiveOptions, host: () => NoteMeta | null) {
  return [
    calloutToggled,
    StateField.define<DecorationSet>({
      create: (state) => build(state, o, host),
      update(value, tr) {
        if (tr.docChanged || tr.selection || tr.effects.some((e) => e.is(toggleCallout)) || syntaxTree(tr.startState) !== syntaxTree(tr.state)) return build(tr.state, o, host);
        return value;
      },
      provide: (f) => EditorView.decorations.from(f),
    }),
  ];
}

