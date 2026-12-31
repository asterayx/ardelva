// 笔记编辑器的高频写作微交互增强：
// 1. 选中文字粘贴 URL 自动变为 [文字](url)
// 2. 标题（H1-H6）与嵌套列表子树的折叠（@codemirror/language foldService + foldGutter）
// 3. 本地化、符合设计规范的文内查找与替换面板（含匹配计数与 IME 保护）
// 4. 中英混排字数/选区计数（剥离 Frontmatter）
// 5. 结构化块/列表子树上移与下移（Alt+↑ / Alt+↓）
import { codeFolding, foldGutter, foldKeymap, foldNodeProp, foldService, syntaxTree } from "@codemirror/language";
import type { MarkdownExtension } from "@lezer/markdown";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";
import { type EditorState, type Extension, Prec, RangeSetBuilder } from "@codemirror/state";
import { EditorView, GutterMarker, gutterLineClass, keymap, type Panel } from "@codemirror/view";
import { parseListLine } from "../../../src/notes/lists";
import { splitFrontmatterBlock } from "../../../src/notes/properties";
import { t as tr } from "../../lib/i18n";

// MARK: 0. 图片尺寸语法解析与拖拽写回（纯函数）

export interface ImageSizeSpec {
  alt: string;
  width: number | null;
  height: number | null;
}

/// 解析图片尺寸语法：「400」「400x300」「说明|400」「说明|400x300」
export function parseImageSpec(raw: string): ImageSizeSpec {
  const s = raw.trim();
  if (!s) return { alt: "", width: null, height: null };
  const sizeOnly = /^(\d{2,4})(?:x(\d{2,4}))?$/i.exec(s);
  if (sizeOnly) {
    return { alt: "", width: Math.max(40, Math.min(2400, Number(sizeOnly[1]))), height: sizeOnly[2] ? Math.max(40, Math.min(2400, Number(sizeOnly[2]))) : null };
  }
  const idx = s.lastIndexOf("|");
  if (idx >= 0) {
    const tail = s.slice(idx + 1).trim();
    const m = /^(\d{2,4})(?:x(\d{2,4}))?$/i.exec(tail);
    if (m) {
      return {
        alt: s.slice(0, idx).trim(),
        width: Math.max(40, Math.min(2400, Number(m[1]))),
        height: m[2] ? Math.max(40, Math.min(2400, Number(m[2]))) : null,
      };
    }
  }
  return { alt: s, width: null, height: null };
}

/// 拖拽调宽后写回图片尺寸语法：![[a.png]] → ![[a.png|420]]，![说明](url) → ![说明|420](url)
export function updateImageWidthMarkdown(raw: string, width: number): string {
  const w = Math.max(60, Math.min(1600, Math.round(width)));
  const wiki = /^!\[\[([^\[\]\n]+)\]\]$/.exec(raw);
  if (wiki) {
    const parts = wiki[1].split("|");
    const target = parts[0].trim();
    const rest = parts.slice(1).join("|").trim();
    const parsed = parseImageSpec(rest);
    return parsed.alt ? `![[${target}|${parsed.alt}|${w}]]` : `![[${target}|${w}]]`;
  }
  const md = /^!\[([^\]]*)\]\(([^)\n]+)\)$/.exec(raw);
  if (md) {
    const parsed = parseImageSpec(md[1]);
    const label = parsed.alt ? `${parsed.alt}|${w}` : String(w);
    return `![${label}](${md[2]})`;
  }
  return raw;
}

// MARK: 1. 选中文字粘贴 URL → [selected](url)

const HTTP_URL = /^https?:\/\/[^\s<>"]+$/i;

export function isHttpUrl(raw: string): boolean {
  const s = raw.trim();
  if (!HTTP_URL.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function formatUrlPaste(selected: string, pasted: string): { insert: string; anchorOffset: number; headOffset: number } | null {
  const url = pasted.trim();
  if (!isHttpUrl(url)) return null;
  if (!selected || !selected.trim() || /[\r\n]/.test(selected)) return null;
  if (isHttpUrl(selected.trim())) return null;
  // 若选区本身已是 [文字](旧链接)，直接替换其中的链接地址
  const existing = /^(\s*)\[([^\]]+)\]\([^)\s]+\)(\s*)$/.exec(selected);
  if (existing) {
    const insert = `${existing[1]}[${existing[2]}](${url})${existing[3]}`;
    const start = existing[1].length + 1;
    return { insert, anchorOffset: start, headOffset: start + existing[2].length };
  }
  const leadLen = selected.length - selected.trimStart().length;
  const trailLen = selected.length - selected.trimEnd().length;
  const lead = selected.slice(0, leadLen);
  const trail = trailLen ? selected.slice(selected.length - trailLen) : "";
  const label = selected.trim().replace(/\]/g, "\\]");
  const insert = `${lead}[${label}](${url})${trail}`;
  return { insert, anchorOffset: lead.length + 1, headOffset: lead.length + 1 + label.length };
}

export function pasteUrlOverSelection(data: DataTransfer | null, view: EditorView, e: ClipboardEvent): boolean {
  if (view.state.readOnly || !data) return false;
  const sel = view.state.selection.main;
  if (sel.empty) return false;
  const plain = data.getData("text/plain");
  if (!plain) return false;
  const selected = view.state.sliceDoc(sel.from, sel.to);
  const formatted = formatUrlPaste(selected, plain);
  if (!formatted) return false;
  // 代码块或行内代码里按原文粘贴
  for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(view.state).resolveInner(sel.from, -1); n; n = n.parent) {
    if (/^(FencedCode|CodeBlock|InlineCode|CodeText)$/.test(n.name)) return false;
  }
  e.preventDefault();
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: formatted.insert },
    selection: { anchor: sel.from + formatted.anchorOffset, head: sel.from + formatted.headOffset },
    userEvent: "input.paste",
    scrollIntoView: true,
  });
  return true;
}

// MARK: 2. 标题与嵌套列表折叠

function lineIndentWidth(text: string): number {
  let w = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === " ") w += 1;
    else if (ch === "\t") w += 2;
    else break;
  }
  return w;
}

interface FoldIndex {
  /** 1-based line -> 1 if inside fenced code block */
  inFence: Uint8Array;
  /** ordered headings outside code fences */
  headings: { line: number; level: number }[];
}

const foldIndexCache = new WeakMap<EditorState["doc"], FoldIndex>();

function parseFenceOpen(text: string): { ch: string; len: number } | null {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(text);
  if (!m) return null;
  if (m[1][0] === "`" && m[2].includes("`")) return null;
  return { ch: m[1][0], len: m[1].length };
}

function isFenceClose(text: string, open: { ch: string; len: number }): boolean {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(text);
  return !!m && m[1][0] === open.ch && m[1].length >= open.len;
}

function getFoldIndex(doc: EditorState["doc"]): FoldIndex {
  const cached = foldIndexCache.get(doc);
  if (cached) return cached;
  const inFence = new Uint8Array(doc.lines + 1);
  const headings: { line: number; level: number }[] = [];
  let fence: { ch: string; len: number } | null = null;
  for (let i = 1; i <= doc.lines; i++) {
    const lt = doc.line(i).text;
    if (!fence) {
      const open = parseFenceOpen(lt);
      if (open) {
        fence = open;
        inFence[i] = 1;
        continue;
      }
      const hm = /^(#{1,6})[ \t]+\S/.exec(lt);
      if (hm) headings.push({ line: i, level: hm[1].length });
    } else {
      inFence[i] = 1;
      if (isFenceClose(lt, fence)) fence = null;
    }
  }
  const idx: FoldIndex = { inFence, headings };
  foldIndexCache.set(doc, idx);
  return idx;
}

/// 纯函数计算某一行（1-based）可折叠的文档字符范围（按 Text WeakMap 缓存围栏与标题索引，支持严格围栏长度匹配）
export function markdownFoldRange(doc: EditorState["doc"], lineNumber: number): { from: number; to: number } | null {
  if (lineNumber < 1 || lineNumber > doc.lines) return null;
  const startLine = doc.line(lineNumber);
  const text = startLine.text;

  // 1) ATX 标题（# ~ ######）：折叠到下一个同级或更高级标题之前
  const heading = /^(#{1,6})[ \t]+\S/.exec(text);
  if (heading) {
    const idx = getFoldIndex(doc);
    if (idx.inFence[lineNumber]) return null;

    const level = heading[1].length;
    // 二分找到当前标题在 headings 数组中的位置，O(log H) + 短遍历，避免 5000 标题重复全扫
    let lo = 0;
    let hi = idx.headings.length - 1;
    let pos = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cur = idx.headings[mid].line;
      if (cur === lineNumber) { pos = mid; break; }
      if (cur < lineNumber) lo = mid + 1;
      else hi = mid - 1;
    }
    let endLine = doc.lines;
    if (pos >= 0) {
      for (let k = pos + 1; k < idx.headings.length; k++) {
        if (idx.headings[k].level <= level) {
          endLine = idx.headings[k].line - 1;
          break;
        }
      }
    }
    // 去掉章节末尾多余空行，保留视觉间隔
    while (endLine > lineNumber && doc.line(endLine).text.trim() === "") endLine--;
    if (endLine <= lineNumber) return null;
    return { from: startLine.to, to: doc.line(endLine).to };
  }

  // 2) 嵌套列表项：折叠其更深缩进的子树
  const list = parseListLine(text);
  if (list) {
    const idx = getFoldIndex(doc);
    if (idx.inFence[lineNumber]) return null;
    const baseIndent = lineIndentWidth(text);
    let lastContentLine = lineNumber;
    for (let i = lineNumber + 1; i <= doc.lines; i++) {
      const lt = doc.line(i).text;
      if (lt.trim() === "") continue;
      if (lineIndentWidth(lt) > baseIndent) {
        lastContentLine = i;
      } else {
        break;
      }
    }
    if (lastContentLine <= lineNumber) return null;
    return { from: startLine.to, to: doc.line(lastContentLine).to };
  }

  return null;
}

const CALLOUT_FOLDABLE_LINE = /^\s*>\s*\[![a-zA-Z0-9_-]+\][+-]/;

/// 屏蔽 @codemirror/lang-markdown 默认给普通多行段落 / 列表项 / 链接引用 / 可折叠提示框挂的语法折叠：
/// 标题与嵌套列表子树由 markdownFoldRange 负责，避免连续两行无空行段落或可折叠提示框冒出多余三角
export const markdownFoldParserExtension: MarkdownExtension = {
  props: [
    foldNodeProp.add({
      Paragraph: () => null,
      ListItem: () => null,
      LinkReference: () => null,
      Blockquote: (node, state) => {
        const firstLine = state.doc.lineAt(node.from);
        if (CALLOUT_FOLDABLE_LINE.test(firstLine.text)) return null;
        return { from: firstLine.to, to: node.to };
      },
    }),
  ],
};

class FoldLineClassMarker extends GutterMarker {
  constructor(readonly elementClass: string) { super(); }
  eq(other: FoldLineClassMarker) { return this.elementClass === other.elementClass; }
}

const HEADING_GUTTER_CLASSES = [
  "",
  "cm-fold-h cm-fold-h1",
  "cm-fold-h cm-fold-h2",
  "cm-fold-h cm-fold-h3",
  "cm-fold-h cm-fold-h4",
  "cm-fold-h cm-fold-h5",
  "cm-fold-h cm-fold-h6",
].map((cls) => (cls ? new FoldLineClassMarker(cls) : null));

const headingGutterLineClass = gutterLineClass.compute(["doc"], (state) => {
  const builder = new RangeSetBuilder<GutterMarker>();
  const idx = getFoldIndex(state.doc);
  for (const h of idx.headings) {
    const marker = HEADING_GUTTER_CLASSES[h.level];
    if (!marker) continue;
    const pos = state.doc.line(h.line).from;
    builder.add(pos, pos, marker);
  }
  return builder.finish();
});

export function markdownFoldingExtension(): Extension {
  return [
    foldService.of((state, lineStart) => {
      const line = state.doc.lineAt(lineStart);
      return markdownFoldRange(state.doc, line.number);
    }),
    headingGutterLineClass,
    codeFolding({
      placeholderText: "···",
    }),
    foldGutter({
      openText: "▾",
      closedText: "▸",
      markerDOM: (open) => {
        const el = document.createElement("span");
        el.className = `cm-fold-marker ${open ? "open" : "closed"}`;
        const glyph = document.createElement("span");
        glyph.className = "cm-fold-marker-glyph";
        glyph.textContent = open ? "▾" : "▸";
        el.appendChild(glyph);
        el.title = open ? tr("收起") : tr("展开");
        return el;
      },
    }),
    keymap.of(foldKeymap),
  ];
}

// MARK: 3. 本地化文内查找与替换面板

function isUnsafeSearchRegex(pattern: string): boolean {
  if (pattern.length > 200) return true;
  // 检测典型嵌套量词回溯模式，例如 (a+)+ / (.*a){2,}
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern)) return true;
  if (/\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern)) return true;
  return false;
}

function countMatches(state: EditorState, query: SearchQuery): { total: number; current: number; capped: boolean; unsafe?: boolean } {
  if (!query.valid || !query.search) return { total: 0, current: 0, capped: false };
  if (query.regexp && isUnsafeSearchRegex(query.search)) {
    return { total: 0, current: 0, capped: true, unsafe: true };
  }
  const cursor = query.getCursor(state.doc);
  const sel = state.selection.main;
  let total = 0;
  let current = 0;
  const CAP = 1000;
  const BUDGET_MS = 12;
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  for (let step = cursor.next(); !step.done; step = cursor.next()) {
    total++;
    if (step.value.from === sel.from && step.value.to === sel.to) current = total;
    else if (!current && step.value.from >= sel.from) current = total;
    if (total >= CAP) return { total: CAP, current, capped: true };
    if ((total & 31) === 0) {
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (now - started > BUDGET_MS) return { total: total + 1, current, capped: true };
    }
  }
  return { total, current, capped: false };
}

export function createNoteSearchPanel(view: EditorView): Panel {
  const dom = document.createElement("div");
  dom.className = "cm-note-search";
  dom.setAttribute("role", "search");
  dom.setAttribute("aria-label", tr("查找与替换"));

  const row1 = document.createElement("div");
  row1.className = "cm-search-row";

  const toggleRep = document.createElement("button");
  toggleRep.type = "button";
  toggleRep.className = "cm-search-icon-btn";
  toggleRep.textContent = "▸";
  toggleRep.title = tr("展开替换");
  toggleRep.setAttribute("aria-expanded", "false");

  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "cm-search-input";
  searchInput.placeholder = tr("查找…");
  searchInput.setAttribute("main-field", "true");
  searchInput.setAttribute("aria-label", tr("查找内容"));

  const countEl = document.createElement("span");
  countEl.className = "cm-search-count";

  const makeToggle = (label: string, title: string, onClick: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cm-search-opt";
    b.textContent = label;
    b.title = title;
    b.addEventListener("click", (e) => { e.preventDefault(); onClick(); });
    return b;
  };

  let caseSensitive = false;
  let wholeWord = false;
  let regexp = false;
  let showReplace = false;

  const commitQuery = () => {
    const next = new SearchQuery({
      search: searchInput.value,
      replace: replaceInput.value,
      caseSensitive,
      wholeWord,
      regexp,
    });
    if (!next.eq(getSearchQuery(view.state))) {
      view.dispatch({ effects: setSearchQuery.of(next) });
    }
  };

  const caseBtn = makeToggle("Aa", tr("区分大小写"), () => { caseSensitive = !caseSensitive; syncToggles(); commitQuery(); });
  const wordBtn = makeToggle("W", tr("全词匹配"), () => { wholeWord = !wholeWord; syncToggles(); commitQuery(); });
  const reBtn = makeToggle(".*", tr("正则表达式"), () => { regexp = !regexp; syncToggles(); commitQuery(); });

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "cm-search-icon-btn";
  prevBtn.textContent = "↑";
  prevBtn.title = tr("上一个");
  prevBtn.addEventListener("click", () => { commitQuery(); findPrevious(view); });

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "cm-search-icon-btn";
  nextBtn.textContent = "↓";
  nextBtn.title = tr("下一个");
  nextBtn.addEventListener("click", () => { commitQuery(); findNext(view); });

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "cm-search-icon-btn";
  closeBtn.textContent = "×";
  closeBtn.title = tr("关闭");
  closeBtn.addEventListener("click", () => { closeSearchPanel(view); view.focus(); });

  row1.append(toggleRep, searchInput, countEl, caseBtn, wordBtn, reBtn, prevBtn, nextBtn, closeBtn);

  const row2 = document.createElement("div");
  row2.className = "cm-search-row cm-search-replace-row";
  row2.hidden = true;

  const replaceInput = document.createElement("input");
  replaceInput.type = "text";
  replaceInput.className = "cm-search-input";
  replaceInput.placeholder = tr("替换为…");
  replaceInput.setAttribute("aria-label", tr("替换"));

  const repOneBtn = document.createElement("button");
  repOneBtn.type = "button";
  repOneBtn.className = "cm-search-action";
  repOneBtn.textContent = tr("替换");
  repOneBtn.addEventListener("click", () => { if (view.state.readOnly) return; commitQuery(); replaceNext(view); });

  const repAllBtn = document.createElement("button");
  repAllBtn.type = "button";
  repAllBtn.className = "cm-search-action";
  repAllBtn.textContent = tr("全部替换");
  repAllBtn.addEventListener("click", () => { if (view.state.readOnly) return; commitQuery(); replaceAll(view); });

  row2.append(replaceInput, repOneBtn, repAllBtn);
  dom.append(row1, row2);

  const setReplaceVisible = (visible: boolean) => {
    showReplace = visible && !view.state.readOnly;
    row2.hidden = !showReplace;
    toggleRep.textContent = showReplace ? "▾" : "▸";
    toggleRep.title = showReplace ? tr("收起替换") : tr("展开替换");
    toggleRep.setAttribute("aria-expanded", showReplace ? "true" : "false");
  };

  toggleRep.addEventListener("click", () => {
    if (view.state.readOnly) return;
    setReplaceVisible(!showReplace);
    if (showReplace) replaceInput.focus();
  });

  const syncToggles = () => {
    caseBtn.classList.toggle("on", caseSensitive);
    wordBtn.classList.toggle("on", wholeWord);
    reBtn.classList.toggle("on", regexp);
  };

  const syncFromState = () => {
    const q = getSearchQuery(view.state);
    if (document.activeElement !== searchInput && searchInput.value !== q.search) searchInput.value = q.search;
    if (document.activeElement !== replaceInput && replaceInput.value !== q.replace) replaceInput.value = q.replace;
    caseSensitive = q.caseSensitive;
    wholeWord = q.wholeWord;
    regexp = q.regexp;
    syncToggles();
    const ro = view.state.readOnly;
    toggleRep.hidden = ro;
    if (ro) setReplaceVisible(false);
    if (!q.search) {
      countEl.textContent = "";
      countEl.classList.remove("empty");
    } else if (!q.valid) {
      countEl.textContent = tr("语法无效");
      countEl.classList.add("empty");
    } else {
      const { total, current, capped, unsafe } = countMatches(view.state, q);
      if (unsafe) {
        countEl.textContent = tr("正则过复杂");
        countEl.classList.add("empty");
      } else if (total === 0) {
        countEl.textContent = tr("无匹配");
        countEl.classList.add("empty");
      } else {
        countEl.textContent = `${current || 1} / ${capped ? `${total - 1}+` : total}`;
        countEl.classList.remove("empty");
      }
    }
  };

  searchInput.addEventListener("input", commitQuery);
  replaceInput.addEventListener("input", commitQuery);

  searchInput.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      commitQuery();
      if (e.shiftKey) findPrevious(view);
      else findNext(view);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeSearchPanel(view);
      view.focus();
    }
  });

  replaceInput.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (view.state.readOnly) return;
      commitQuery();
      if (e.altKey || e.metaKey || e.ctrlKey) replaceAll(view);
      else replaceNext(view);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeSearchPanel(view);
      view.focus();
    }
  });

  syncFromState();
  return {
    top: true,
    dom,
    update(u) {
      if (u.docChanged || u.selectionSet || u.startState.readOnly !== u.state.readOnly || !getSearchQuery(u.startState).eq(getSearchQuery(u.state))) {
        syncFromState();
      }
    },
    mount() {
      searchInput.focus();
      searchInput.select();
    },
  };
}

// MARK: 4. 中英混排字数与阅读时长统计

export interface DocumentStats {
  words: number;
  chars: number;
  readingMin: number;
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;

export function countDocumentStats(raw: string, stripFrontmatter = true): DocumentStats {
  const fm = stripFrontmatter ? splitFrontmatterBlock(raw) : null;
  const text = fm ? raw.slice(fm.end) : raw;
  const cjk = text.match(CJK_RE)?.length ?? 0;
  const latin = text.replace(CJK_RE, " ").match(LATIN_WORD_RE)?.length ?? 0;
  const words = cjk + latin;
  const chars = text.replace(/\s+/g, "").length;
  const readingMin = words > 0 ? Math.max(1, Math.ceil(words / 300)) : 0;
  return { words, chars, readingMin };
}

// MARK: 5. 结构化块 / 列表子树上移与下移（Alt+↑ / Alt+↓）

function findFenceBlockAt(lines: string[], targetLine: number): [number, number] | null {
  let open: { start: number; ch: string; len: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (!open) {
      const f = parseFenceOpen(lines[i]);
      if (f) open = { start: i, ch: f.ch, len: f.len };
    } else if (isFenceClose(lines[i], open)) {
      if (targetLine >= open.start && targetLine <= i) return [open.start, i];
      open = null;
    }
    if (!open && i > targetLine) break;
  }
  if (open && targetLine >= open.start) return [open.start, lines.length - 1];
  return null;
}

function findListItemEnd(lines: string[], startLine: number, baseIndent: number): number {
  let end = startLine;
  let i = startLine + 1;
  while (i < lines.length) {
    if (lines[i].trim() === "") {
      // 仅当空行后紧接的首个非空行缩进更深（仍属该列表项子树）时纳入空行与后续子树
      let k = i;
      while (k < lines.length && lines[k].trim() === "") k++;
      if (k < lines.length && lineIndentWidth(lines[k]) > baseIndent) {
        end = k;
        i = k + 1;
        continue;
      }
      break;
    }
    if (lineIndentWidth(lines[i]) > baseIndent) {
      end = i;
      i++;
      continue;
    }
    break;
  }
  return end;
}

function findStructuredBlockRange(lines: string[], fromLine: number, toLine: number): [number, number] {
  if (fromLine !== toLine) {
    // 若末行是列表项，一并带上其完整子节点（含空行分隔的延续段落/子列表）
    let end = toLine;
    if (parseListLine(lines[toLine])) {
      end = findListItemEnd(lines, toLine, lineIndentWidth(lines[toLine]));
    }
    return [fromLine, end];
  }
  const line = lines[fromLine];

  // 1) 代码围栏内：严格按围栏字符与长度整块移动
  const fenceRange = findFenceBlockAt(lines, fromLine);
  if (fenceRange) return fenceRange;

  // 2) 列表项（带完整嵌套子树，含空行分隔的延续段落/子列表）
  if (parseListLine(line)) {
    return [fromLine, findListItemEnd(lines, fromLine, lineIndentWidth(line))];
  }

  // 3) 引用块 / Callout
  if (/^\s*>/.test(line)) {
    let start = fromLine;
    let end = fromLine;
    while (start > 0 && /^\s*>/.test(lines[start - 1])) start--;
    while (end + 1 < lines.length && /^\s*>/.test(lines[end + 1])) end++;
    return [start, end];
  }

  // 4) 表格行
  if (/^\s*\|.*\|\s*$/.test(line)) {
    let start = fromLine;
    let end = fromLine;
    while (start > 0 && /^\s*\|.*\|\s*$/.test(lines[start - 1])) start--;
    while (end + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[end + 1])) end++;
    if (end > start) return [start, end];
  }

  return [fromLine, toLine];
}

function renumberOrderedPreservingStart(lines: string[], regionStart: number, regionEnd: number, targetIndent: number, startNumber: number): void {
  let num = startNumber;
  for (let i = regionStart; i <= regionEnd && i < lines.length; i++) {
    const p = parseListLine(lines[i]);
    if (!p) {
      if (lines[i].trim() !== "" && lineIndentWidth(lines[i]) <= targetIndent) break;
      continue;
    }
    const ind = lineIndentWidth(lines[i]);
    if (ind < targetIndent) break;
    if (ind > targetIndent) continue;
    if (p.kind !== "ordered") break;
    lines[i] = lines[i].replace(/^([ \t]*)\d{1,9}([.)])/, `$1${num++}$2`);
  }
}

function orderedRunStart(lines: string[], anchorLine: number, indent: number): { runStart: number; startNum: number } | null {
  const first = parseListLine(lines[anchorLine]);
  if (!first || first.kind !== "ordered") return null;
  let runStart = anchorLine;
  let startNum = first.num ?? 1;
  for (let i = anchorLine - 1; i >= 0; i--) {
    const raw = lines[i];
    if (raw.trim() === "") {
      // 跳过属于上方同级有序项子树的内部空行
      let k = i - 1;
      while (k >= 0 && lines[k].trim() === "") k--;
      if (k >= 0 && (lineIndentWidth(lines[k]) > indent || (lineIndentWidth(lines[k]) === indent && parseListLine(lines[k])?.kind === "ordered"))) {
        continue;
      }
      break;
    }
    const ind = lineIndentWidth(raw);
    if (ind < indent) break;
    if (ind > indent) continue;
    const p = parseListLine(raw);
    if (!p || p.kind !== "ordered") break;
    runStart = i;
    startNum = p.num ?? 1;
  }
  return { runStart, startNum };
}

export function computeBlockMove(
  lines: string[],
  selFromLine: number,
  selToLine: number,
  dir: -1 | 1,
): { lines: string[]; fromLine: number; toLine: number } | null {
  if (!lines.length) return null;
  const [start, end] = findStructuredBlockRange(lines, selFromLine, selToLine);
  const block = lines.slice(start, end + 1);
  const activeList = parseListLine(lines[start]);
  const activeIsList = !!activeList;
  const activeIndent = activeIsList ? lineIndentWidth(lines[start]) : -1;
  const orderedMeta = activeList?.kind === "ordered" ? orderedRunStart(lines, start, activeIndent) : null;

  if (dir === -1) {
    if (start === 0) return null;
    let targetStart = start - 1;
    if (activeIsList) {
      const prevRaw = lines[targetStart];
      if (prevRaw.trim() !== "") {
        const prevInd = lineIndentWidth(prevRaw);
        // 禁止子列表首项向上越过父项（隐式跨层）
        if (activeIndent > 0 && prevInd < activeIndent) return null;
        if (prevInd > activeIndent) {
          // 回溯到上方同级兄弟项的开头（跳过子树内部的空行与缩进行）
          while (targetStart > 0 && (lines[targetStart].trim() === "" || lineIndentWidth(lines[targetStart]) > activeIndent)) {
            targetStart--;
          }
          if (lines[targetStart].trim() === "" || lineIndentWidth(lines[targetStart]) !== activeIndent) return null;
        } else {
          // 同级非列表块（围栏代码/引用/表格等）：计算其完整块范围，避免插入到围栏内部
          const [prevStart] = findStructuredBlockRange(lines, targetStart, targetStart);
          targetStart = prevStart;
        }
      }
    } else {
      const [prevStart] = findStructuredBlockRange(lines, targetStart, targetStart);
      targetStart = prevStart;
    }
    const prevBlock = lines.slice(targetStart, start);
    const next = [...lines.slice(0, targetStart), ...block, ...prevBlock, ...lines.slice(end + 1)];
    // 仅对移动的有序列表自身层级重编号，绝不触碰嵌套子列表或其他层级的起始编号
    if (orderedMeta && parseListLine(next[targetStart])?.kind === "ordered") {
      const runStart = Math.min(orderedMeta.runStart, targetStart);
      renumberOrderedPreservingStart(next, runStart, Math.min(next.length - 1, end + 1), activeIndent, orderedMeta.startNum);
    }
    return { lines: next, fromLine: targetStart, toLine: targetStart + block.length - 1 };
  }

  if (end >= lines.length - 1) return null;
  let targetEnd = end + 1;
  if (activeIsList) {
    const nextRaw = lines[targetEnd];
    if (nextRaw.trim() !== "") {
      const nextInd = lineIndentWidth(nextRaw);
      // 禁止子列表末项向下越出父项作用域
      if (activeIndent > 0 && nextInd < activeIndent) return null;
      // 无论下方是同级列表项还是围栏代码/引用/表格，均计算其完整块范围，禁止把列表项塞进围栏里
      const [, nextBlockEnd] = findStructuredBlockRange(lines, targetEnd, targetEnd);
      targetEnd = nextBlockEnd;
    }
  } else {
    const [, nextEnd] = findStructuredBlockRange(lines, targetEnd, targetEnd);
    targetEnd = nextEnd;
  }
  const nextBlock = lines.slice(end + 1, targetEnd + 1);
  const next = [...lines.slice(0, start), ...nextBlock, ...block, ...lines.slice(targetEnd + 1)];
  const newStart = start + nextBlock.length;
  // 仅对移动的有序列表自身层级重编号，绝不触碰嵌套子列表或其他层级的起始编号
  if (orderedMeta && parseListLine(next[start])?.kind === "ordered") {
    renumberOrderedPreservingStart(next, orderedMeta.runStart, Math.min(next.length - 1, targetEnd + 1), activeIndent, orderedMeta.startNum);
  }
  return { lines: next, fromLine: newStart, toLine: newStart + block.length - 1 };
}

export function moveBlockCommand(dir: -1 | 1) {
  return (view: EditorView): boolean => {
    if (view.state.readOnly) return false;
    const doc = view.state.doc;
    const sel = view.state.selection.main;
    const fromLine = doc.lineAt(sel.from).number - 1;
    let toLine = doc.lineAt(sel.to).number - 1;
    if (toLine > fromLine && doc.lineAt(sel.to).from === sel.to) toLine--;
    const lines = doc.toString().split("\n");
    const res = computeBlockMove(lines, fromLine, toLine, dir);
    if (!res) return false;
    const nextText = res.lines.join("\n");
    const oldText = doc.toString();
    if (nextText === oldText) return false;
    // 只替换变化的范围，保持撤销记录精简
    let a = 0;
    while (a < oldText.length && a < nextText.length && oldText[a] === nextText[a]) a++;
    let b = 0;
    while (b < oldText.length - a && b < nextText.length - a && oldText[oldText.length - 1 - b] === nextText[nextText.length - 1 - b]) b++;
    const colOffset = sel.head - doc.line(fromLine + 1).from;
    const tr = view.state.update({
      changes: { from: a, to: oldText.length - b, insert: nextText.slice(a, nextText.length - b) },
      userEvent: "move.block",
      scrollIntoView: true,
    });
    const destLine = tr.state.doc.line(Math.min(res.fromLine + 1, tr.state.doc.lines));
    const anchor = Math.min(destLine.from + colOffset, destLine.to);
    view.dispatch({
      changes: tr.changes,
      selection: sel.empty
        ? { anchor }
        : { anchor: destLine.from, head: tr.state.doc.line(Math.min(res.toLine + 1, tr.state.doc.lines)).to },
      userEvent: "move.block",
      scrollIntoView: true,
    });
    return true;
  };
}

export function blockMoveKeymap(): Extension {
  return Prec.high(keymap.of([
    { key: "Alt-ArrowUp", run: moveBlockCommand(-1) },
    { key: "Alt-ArrowDown", run: moveBlockCommand(1) },
  ]));
}

export type SaveOutcome =
  | { status: "saved"; rev: number; content: string }
  | { status: "unchanged"; rev: number; content: string }
  | { status: "conflict"; rev: number; content: string; conflictPath?: string }
  | { status: "error" }
  | { status: "skipped" };

export type MentionLinkOutcome = "applied" | "stale" | "readonly" | "conflict" | "error";

/// 通过已打开的编辑器视图原子替换裸提及为双链并核验真实保存结果（冲突或未落库绝不返回 applied）
export async function commitMentionLinkInView(
  view: Pick<EditorView, "state" | "dispatch">,
  isCurrent: () => boolean,
  getRev: () => number,
  saveNow: () => Promise<SaveOutcome>,
  from: number,
  to: number,
  expected: string,
  replacement: string,
): Promise<MentionLinkOutcome> {
  if (!isCurrent()) return "stale";
  if (view.state.readOnly) return "readonly";
  const docText = view.state.doc.toString();
  if (from < 0 || to > docText.length || docText.slice(from, to) !== expected) return "stale";
  const expectedText = docText.slice(0, from) + replacement + docText.slice(to);
  const revBefore = getRev();
  view.dispatch({ changes: { from, to, insert: replacement }, userEvent: "input.link" });
  const res = await saveNow();
  if (res.status === "conflict") return "conflict";
  if (res.status !== "saved") return "error";
  if (!isCurrent()) return "error";
  if (res.rev <= revBefore) return "conflict";
  if (res.content !== expectedText && !res.content.includes(replacement)) return "conflict";
  return "applied";
}
