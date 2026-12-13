// 实时预览里跨行的块：表格、嵌入的笔记（![[笔记]] / ![[笔记#标题]] / ![[笔记#^块ID]]）、$$ 公式、Mermaid 图、
// %% 多行注释 %%、折叠的提示框（> [!note]-）。光标不在块里时换成渲染好的样子，点一下进入原文编辑。
// 跨行的替换只能放在 StateField 里（ViewPlugin 不允许替换换行）。
import { isExternalLink, openExternal } from "../../lib/links";
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Range, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import katex from "katex";
import { createRoot, type Root } from "react-dom/client";
import { createElement } from "react";
import { Markdown,MarkdownHost } from "../../markdown/Markdown";
import {NetworkQuery} from "./NetworkQuery";
import { TaskQueryView } from "./Todos";
import { CalendarQueryView } from "./CalendarQuery";
import { PagesQueryView } from "./PagesQuery";
import { TableEmbedView } from "./TableEmbed";
import { Tables, useTablesVersion } from "../../lib/tables";
import { tableEmbedSource, plainCell } from "../../../src/tables/embed";
import { ChartBlock } from "../Chart";
import { JOURNAL_HEADINGS } from "../../../src/notes/journal";
import { JOT_ACTIONS, jotPrompt, useAgentRequest } from "../../lib/agentRequest";
import type { TaskItem } from "../../lib/todo";
import { NotesAPI, baseName, cachedRaw, cachedText, resolveLink, useNotes, type NoteMeta } from "../../lib/notes";
import { CodePreviewCard, HtmlCard, isHtmlFile } from "../HtmlPreview";
import { extractSubpath } from "../../../src/notes/structure";
import { deleteCol, deleteRow, insertCol, insertRow, parseTable, setAlign, setCell, splitRow, tableMarkdown } from "../../../src/notes/table";
import { parseProperties, setFrontmatter, splitFrontmatterBlock, type Prop, type PropValue } from "../../../src/notes/properties";
import { PropertiesPanel } from "./Properties";
import type { LiveOptions } from "./livePreview";
import { t as tl } from "../../lib/i18n";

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
    d.textContent = tl("正在绘制图表…");
    renderMermaid(this.code).then((svg) => { d.innerHTML = svg; view.requestMeasure(); })
      .catch((e) => { d.classList.add("error"); d.textContent = tl("Mermaid 图有错误：{error}", { error: e instanceof Error ? e.message.split("\n")[0] : String(e) }); });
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

    let lastRev = -1, generation=0;
    const load = () => {
      const request=++generation;
      const library=this.o.library;
      const scoped=async()=>{
        if(!library)return embedContent(this.link,this.host,0);
        const [target,sub]=this.link.split("#");
        const notes=library.list().filter(n=>n.kind==="md");
        const path=resolveLink(target,notes.map(n=>n.path),this.host?.path);
        const hit=notes.find(n=>n.path===path);
        if(!hit)return null;
        const {note,content}=await library.read(hit.id);
        const md=content??"";
        const text=extractSubpath(md.slice(splitFrontmatterBlock(md)?.end??0),sub);
        return text===null?null:{note,text};
      };
      scoped().then((r) => {
        if(request!==generation||!wrap.isConnected)return;
        this.root??=createRoot(body);
        body.classList.toggle("missing",!r);
        if(!r){this.root.render(tl("找不到「{name}」",{name:this.link}));return}
        lastRev=r.note.rev;
        const markdown=createElement(Markdown,{text:r.text,className:"embed-md"});
        this.root.render(library?createElement(MarkdownHost.Provider,{value:{
          openNote:this.o.openLink,
          chart:source=>createElement(ChartBlock,{source,network:library.table})
        }},markdown):markdown);
        setTimeout(()=>view.requestMeasure(),50);
      }).catch(()=>{
        if(request!==generation||!wrap.isConnected)return;
        this.root??=createRoot(body);
        this.root.render(tl("载入失败"));
      });
    };
    load();
    if(this.o.library)this.unsub=this.o.library.table.subscribe(()=>{
      this.root?.render(null);
      load();
    });
    // 被嵌入的笔记改了：重新载入
    if(!this.o.library)this.unsub = useNotes.subscribe((s, prev) => {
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
export const tableCells = splitRow;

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
        if (isExternalLink(href)) openExternal(href);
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
  constructor(readonly source: string, readonly o: LiveOptions) { super(); }
  eq(other: TableWidget) { return other.source === this.source; }
  toDOM(view: EditorView) {
    const source = this.source, o = this.o;
    let model = parseTable(source);
    let cur: { r: number; c: number } | null = null;
    let last = { r: 1, c: 0 };
    const wrap = document.createElement("div");
    wrap.className = "cm-table-w";
    const bar = document.createElement("div");
    bar.className = "cm-table-bar";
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

    // 把正在编辑的格写回 model（不改原文）
    const finish = () => {
      if (!cur) return;
      const td = cellEl(cur.r, cur.c);
      const ta = td?.querySelector("textarea");
      if (ta) model = setCell(model, cur.r, cur.c, ta.value);
      cur = null;
      wrap.classList.remove("active");
      showAll();
    };
    // 整张表写回原文；focus：重新渲染后接着编辑的格
    const commit = (focus?: { r: number; c: number; select?: boolean }) => {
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
      else {
        // 表格后面要隔一个空行，光标放在空行下面那一行：接着写的字不会被当成表格的一行
        let k = 0;
        while (k < 3 && doc.sliceString(end + k, end + k + 1) === "\n") k++;
        const insert = k >= 3 ? "" : "\n".repeat(2 - k) + (end + k < doc.length ? "\n" : "");
        view.dispatch({ changes: insert ? { from: end + k, insert } : undefined, selection: { anchor: end + 2 }, scrollIntoView: true, userEvent: "input.table" });
      }
      view.focus();
    };

    const edit = (r: number, c: number, select = false) => {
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
      ta.value = model.rows[r][c];
      ta.spellcheck = false;
      const fit = () => { ta.style.height = "auto"; ta.style.height = `${ta.scrollHeight}px`; };
      ta.addEventListener("input", () => { ta.value = ta.value.replace(/\r?\n/g, " "); fit(); });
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
        else if (e.key === "Enter") e.preventDefault();
        else if (e.key === "Escape") { e.preventDefault(); leave(); }
        else if (e.key === "ArrowUp" && !ta.value.slice(0, ta.selectionStart).includes("\n") && ta.selectionStart === ta.selectionEnd && ta.scrollHeight <= 40) { if (r > 0) go(r - 1, c); else { e.preventDefault(); leave(true); } }
        else if (e.key === "ArrowDown" && ta.selectionStart === ta.selectionEnd && ta.scrollHeight <= 40) { if (r + 1 < rows) go(r + 1, c); else { e.preventDefault(); leave(); } }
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
      const p = at();
      finish();
      const focus = f(p);
      commit(focus);
    };
    btn(tl("＋行"), tl("在下面插入一行"), () => structural(({ r, c }) => { const nr = Math.max(1, r + 1); model = insertRow(model, nr); return { r: nr, c }; }));
    btn(tl("＋列"), tl("在右边插入一列"), () => structural(({ r, c }) => { model = insertCol(model, c + 1); return { r, c: c + 1 }; }));
    const delRow = btn(tl("删行"), tl("删除这一行"), () => structural(({ r, c }) => { model = deleteRow(model, r); return { r: Math.min(r, model.rows.length - 1), c }; }), "danger");
    const delCol = btn(tl("删列"), tl("删除这一列"), () => structural(({ r, c }) => { model = deleteCol(model, c); return { r, c: Math.min(c, model.aligns.length - 1) }; }), "danger");
    const sep = document.createElement("span");
    sep.className = "sep";
    bar.append(sep);
    const alignBtns = (["left", "center", "right"] as const).map((a) => btn(a === "left" ? "⇤" : a === "center" ? "⇔" : "⇥", tl(ALIGN_TITLE[a]), () => structural(({ r, c }) => { model = setAlign(model, c, model.aligns[c] === a ? null : a); return { r, c }; })));
    const sep2 = document.createElement("span");
    sep2.className = "sep";
    bar.append(sep2);
    btn(tl("原文"), tl("编辑表格的 Markdown 原文"), () => { finish(); commit(); let from: number; try { from = view.posAtDOM(wrap); } catch { return; } view.dispatch({ selection: { anchor: from } }); view.focus(); });
    if(!o.library && !view.state.readOnly) btn(tl("转成表格…"), tl("升级成正式的表格：列有类型，可以筛选、统计、画图，助理也能查询和记录"), () => convert(), "convert");
    // 转成表格：表名默认用表格上面最近的标题，没有就用笔记名；成功后这里换成 ```table 嵌入（可以撤销）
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
          view.dispatch({ changes: { from: at, to: at + md.length, insert: tableEmbedSource(t.name) }, userEvent: "input.table" });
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
  constructor(readonly query: string, readonly open: (target: string) => void,readonly source?:import("./TableEmbed").EmbedSource) { super(); }
  eq(o: TasksQueryWidget) { return o.query === this.query; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-tasks-query";
    dom.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(dom);
    this.root.render(this.source ? createElement(NetworkQuery,{source:this.source,query:this.query,open:this.open}):createElement(TaskQueryView, { query: this.query, onOpen: (t: TaskItem) => this.open(t.path.replace(/\.md$/i, "")) }));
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

/// ```table 块：嵌入一张表格（只读）
class TableEmbedWidget extends WidgetType {
  private root: Root | null = null;
  constructor(readonly query: string,readonly source?:import("./TableEmbed").EmbedSource) { super(); }
  eq(o: TableEmbedWidget) { return o.query === this.query; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-tasks-query";
    dom.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(dom);
    this.root.render(createElement(TableEmbedView, { query: this.query,source:this.source }));
    setTimeout(() => view.requestMeasure(), 50);
    return dom;
  }
  destroy() { const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

/// ```chart 块：用表格的数据画图（src/tables/chart.ts 是写法）
class ChartWidget extends WidgetType {
  private root: Root | null = null;
  constructor(readonly source: string,readonly network?:import("./TableEmbed").EmbedSource) { super(); }
  eq(o: ChartWidget) { return o.source === this.source; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-tasks-query";
    dom.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(dom);
    this.root.render(createElement(ChartBlock, { source: this.source, network:this.network }));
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
  constructor(readonly query: string, readonly self: PageSelf, readonly open: (target: string) => void,readonly source?:import("./TableEmbed").EmbedSource) { super(); this.selfKey = JSON.stringify(self); }
  eq(o: PagesQueryWidget) { return o.query === this.query && o.selfKey === this.selfKey; }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-tasks-query";
    dom.addEventListener("mousedown", (e) => e.stopPropagation());
    this.root = createRoot(dom);
    this.root.render(this.source ? createElement(NetworkQuery,{source:this.source,query:this.query,open:this.open,self:this.self}):createElement(PagesQueryView, { query: this.query, self: this.self, onOpen: this.open }));
    setTimeout(() => view.requestMeasure(), 50);
    return dom;
  }
  destroy() { const r = this.root; this.root = null; if (r) setTimeout(() => r.unmount(), 0); }
  ignoreEvent() { return true; }
}

class PropertiesWidget extends WidgetType {
  private root: Root | null = null;
  constructor(readonly fm: string, readonly props: Prop[],readonly tags?:string[]) { super(); }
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
      props: this.props,tags:this.tags,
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
  // 只读（App 的阅读模式）：点到哪里都不露出原文
  const ro = state.readOnly;
  const touched = (from: number, to: number) => !ro && sel.some((r) => r.from <= to && r.to >= from);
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
    if (block && ro) decos.push(Decoration.replace({block:true}).range(0,to));
    else if (block && props && !inside) decos.push(Decoration.replace({ widget: new PropertiesWidget(block.fm, props,o.library?[...new Set(o.library.list().flatMap(n=>n.tags))]:undefined), block: true }).range(0, to));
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
      // These widgets use personal stores. Never invoke them for a network note.
      if (o.library && ["calendar","html","htm","svg"].includes(flang)) {
        ln=end+1;
        continue;
      }
      if ((flang === "html" || flang === "htm" || flang === "svg") && end <= doc.lines && end > ln + 1 && !touched(line.from, last.to)) {
        const code = doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to);
        if (code.trim()) decos.push(Decoration.replace({ widget: new CodePreviewWidget(code, flang === "svg"), block: true }).range(line.from, last.to));
      }
      if (fence[2].toLowerCase() === "tasks" && end <= doc.lines && !touched(line.from, last.to)) {
        const code = end > ln + 1 ? doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to) : "";
        decos.push(Decoration.replace({ widget: new TasksQueryWidget(code, o.openLink,o.library?.table), block: true }).range(line.from, last.to));
      }
      if (fence[2].toLowerCase() === "pages" && end <= doc.lines && !touched(line.from, last.to)) {
        const code = end > ln + 1 ? doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to) : "";
        const host = o.host?.();
        const self = host ? { path: host.path, props: pageProps } : null;
        decos.push(Decoration.replace({ widget: new PagesQueryWidget(code, self, o.openLink,o.library?.table), block: true }).range(line.from, last.to));
      }
      if (fence[2].toLowerCase() === "table" && end <= doc.lines && !touched(line.from, last.to)) {
        const code = end > ln + 1 ? doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to) : "";
        decos.push(Decoration.replace({ widget: new TableEmbedWidget(code,o.library?.table), block: true }).range(line.from, last.to));
      }
      if (fence[2].toLowerCase() === "chart" && end <= doc.lines && !touched(line.from, last.to)) {
        const code = end > ln + 1 ? doc.sliceString(doc.line(ln + 1).from, doc.line(end - 1).to) : "";
        decos.push(Decoration.replace({ widget: new ChartWidget(code,o.library?.table), block: true }).range(line.from, last.to));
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
    const emFile = !o.library && em && isHtmlFile(em[1].split("#")[0].trim()) ? fileByName(em[1].split("#")[0].trim(), host()?.path) : undefined;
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
  return [
    calloutToggled,
    StateField.define<DecorationSet>({
      create: (state) => build(state, o, host),
      update(value, tr) {
        if (tr.docChanged || tr.selection || tr.startState.readOnly !== tr.state.readOnly || tr.effects.some((e) => e.is(toggleCallout)) || syntaxTree(tr.startState) !== syntaxTree(tr.state)) return build(tr.state, o, host);
        return value;
      },
      provide: (f) => EditorView.decorations.from(f),
    }),
  ];
}

