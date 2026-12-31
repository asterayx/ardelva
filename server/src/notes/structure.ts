// 笔记的结构：标题、段落（块）、块 ID（^abc123）、章节。
// 服务器（改标题时更新链接、嵌入内容）和网页（大纲、跳转、补全、嵌入）共用；iOS 的 NoteStructure.swift 是同一套规则，
// 两边用 test/fixtures/note-structure.json 里的同一组用例对照。

export interface Heading {
  level: number;
  /// 标题文字（去掉 # 和结尾的 #）
  text: string;
  /// 第几行（从 0 开始）
  line: number;
  /// 这一行在全文里的起止位置
  from: number;
  to: number;
}

export interface Block {
  /// 块 ID（不含 ^），没有为 undefined
  id?: string;
  /// 块的文字（去掉结尾的 ^id）
  text: string;
  startLine: number;
  endLine: number;
  /// 整块在全文里的起止位置（含 ^id）
  from: number;
  to: number;
  kind: "paragraph" | "list" | "quote" | "table";
}

export interface NoteStructure {
  headings: Heading[];
  blocks: Block[];
}

interface Line { text: string; from: number; to: number }

function splitLines(md: string): Line[] {
  const out: Line[] = [];
  let from = 0;
  for (const raw of md.split("\n")) {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    out.push({ text, from, to: from + text.length });
    from += raw.length + 1;
  }
  return out;
}

const FM_DELIM = /^---[ \t]*$/;
const HEADING = /^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^\s*(```|~~~)/;
const LIST = /^(\s*)([-*+]|\d+[.)])[ \t]+/;
const QUOTE = /^\s*>/;
const TABLE = /^\s*\|/;
const BLOCK_ID = /(?:^|\s)\^([A-Za-z0-9-]+)[ \t]*$/;

/// 解析标题和块。跳过开头的 YAML 属性和代码块
export function parseStructure(md: string): NoteStructure {
  const lines = splitLines(md);
  const headings: Heading[] = [];
  const blocks: Block[] = [];
  let i = 0;
  if (lines[0] && FM_DELIM.test(lines[0].text)) {
    for (i = 1; i < lines.length && !FM_DELIM.test(lines[i].text); i++);
    i = i < lines.length ? i + 1 : 0;
  }
  let cur: { kind: Block["kind"]; start: number; end: number; indent: number } | null = null;
  const close = () => {
    if (!cur) return;
    const from = lines[cur.start].from, to = lines[cur.end].to;
    const raw = md.slice(from, to);
    const m = BLOCK_ID.exec(lines[cur.end].text);
    blocks.push({
      id: m?.[1], text: m ? raw.slice(0, raw.length - (lines[cur.end].text.length - m.index)).trimEnd() : raw,
      startLine: cur.start, endLine: cur.end, from, to, kind: cur.kind,
    });
    cur = null;
  };
  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const t = lines[i].text;
    const f = FENCE.exec(t);
    if (fence) { if (f && f[1] === fence) fence = null; continue; }
    if (f) { close(); fence = f[1]; continue; }
    if (!t.trim()) { close(); continue; }
    const h = HEADING.exec(t);
    if (h) {
      close();
      headings.push({ level: h[1].length, text: h[2].trim(), line: i, from: lines[i].from, to: lines[i].to });
      continue;
    }
    const li = LIST.exec(t);
    const kind: Block["kind"] = li ? "list" : QUOTE.test(t) ? "quote" : TABLE.test(t) ? "table" : "paragraph";
    const indent = t.length - t.trimStart().length;
    if (cur) {
      // 列表项：每项单独一块，缩进的续行（不是新的列表项）跟着上一项
      const continues = kind === "list" ? false
        : cur.kind === "list" ? indent > cur.indent || kind === "paragraph"
        : cur.kind === kind || (cur.kind === "paragraph" && kind === "paragraph");
      if (continues && !BLOCK_ID.test(lines[cur.end].text)) { cur.end = i; continue; }
      close();
    }
    cur = { kind, start: i, end: i, indent };
  }
  close();
  return { headings, blocks };
}

/// 标题匹配用的键：去掉链接里不能写的字符（# | ^ : [ ]），合并空白，小写
export function headingKey(s: string): string {
  return s.normalize("NFC").replace(/[#|^:[\]]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

/// 标题写进 [[笔记#标题]] 时的样子（Obsidian 的做法：不能写的字符换成空格）
export function headingLinkText(s: string): string {
  return s.replace(/[#|^:[\]]/g, " ").replace(/\s+/g, " ").trim();
}

/// 链接里的子目标：「标题」「上级#标题」「^块ID」
export function parseSubpath(sub: string | undefined): { heading?: string; block?: string } {
  if (!sub) return {};
  const s = sub.trim();
  if (s.startsWith("^")) return { block: s.slice(1) };
  const parts = s.split("#").map((x) => x.trim()).filter(Boolean);
  return parts.length ? { heading: parts[parts.length - 1] } : {};
}

export function findHeading(md: string, heading: string): Heading | null {
  const k = headingKey(heading);
  return parseStructure(md).headings.find((h) => headingKey(h.text) === k) ?? null;
}

/// 章节：从这个标题到下一个同级或更高级的标题之前
export function findSection(md: string, heading: string): { heading: Heading; from: number; to: number; text: string } | null {
  const { headings } = parseStructure(md);
  const k = headingKey(heading);
  const idx = headings.findIndex((h) => headingKey(h.text) === k);
  if (idx < 0) return null;
  const h = headings[idx];
  const next = headings.slice(idx + 1).find((x) => x.level <= h.level);
  const to = next ? next.from : md.length;
  return { heading: h, from: h.from, to, text: md.slice(h.from, to).replace(/\s+$/, "") };
}

export function findBlock(md: string, id: string): Block | null {
  return parseStructure(md).blocks.find((b) => b.id === id) ?? null;
}

/// 「笔记#子目标」指向的内容：整篇（去掉属性）、某一节或某一块
export function extractSubpath(md: string, sub: string | undefined): string | null {
  const { heading, block } = parseSubpath(sub);
  if (block) return findBlock(md, block)?.text ?? null;
  if (heading) return findSection(md, heading)?.text ?? null;
  const fm = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(\r?\n|$)/.exec(md);
  return fm ? md.slice(fm[0].length).replace(/^\s+/, "") : md;
}

/// 新的块 ID：6 位小写字母数字
export function newBlockId(rand: () => number = Math.random): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(rand() * 36)];
  return s;
}

/// 给包含第 line 行的块加上块 ID（已有就用已有的）。返回新文本和 ID；那一行不在任何块里返回 null
export function ensureBlockId(md: string, line: number, id: string = newBlockId()): { text: string; id: string } | null {
  const b = parseStructure(md).blocks.find((x) => line >= x.startLine && line <= x.endLine);
  if (!b) return null;
  if (b.id) return { text: md, id: b.id };
  // 表格的 ID 要单独放在表格下一行，其他块放在最后一行末尾
  if (b.kind === "table") return { text: `${md.slice(0, b.to)}\n\n^${id}${md.slice(b.to)}`, id };
  const end = b.to;
  return { text: `${md.slice(0, end).replace(/[ \t]+$/, "")} ^${id}${md.slice(end)}`, id };
}

/// 保存前后对比：同一位置只有一个标题改了文字时，返回 [旧, 新]；其他情况（增删标题、改了多个）返回 null
export function headingRename(before: string, after: string): [string, string] | null {
  const a = parseStructure(before).headings, b = parseStructure(after).headings;
  if (a.length !== b.length) return null;
  let found: [string, string] | null = null;
  for (let i = 0; i < a.length; i++) {
    if (headingKey(a[i].text) === headingKey(b[i].text)) continue;
    if (found || a[i].level !== b[i].level) return null;
    found = [a[i].text, b[i].text];
  }
  return found;
}

/// 把指向某篇笔记某个标题的链接改成新标题。resolves(target) 判断链接目标是不是那篇笔记；没改返回 null
export function rewriteHeadingLinks(md: string, resolves: (target: string) => boolean, oldHeading: string, newHeading: string): string | null {
  const oldKey = headingKey(oldHeading);
  const nh = headingLinkText(newHeading);
  let changed = false;
  const out = md.replace(/(!?)\[\[([^\[\]\n]+?)\]\]/g, (all, bang: string, inner: string) => {
    const bar = inner.indexOf("|");
    const raw = bar >= 0 ? inner.slice(0, bar) : inner;
    const alias = bar >= 0 ? inner.slice(bar) : "";
    const hash = raw.indexOf("#");
    if (hash < 0) return all;
    const target = raw.slice(0, hash).trim();
    const sub = raw.slice(hash + 1);
    if (sub.trim().startsWith("^") || !target || !resolves(target)) return all;
    const parts = sub.split("#");
    if (headingKey(parts[parts.length - 1]) !== oldKey) return all;
    parts[parts.length - 1] = nh;
    changed = true;
    return `${bang}[[${raw.slice(0, hash)}#${parts.join("#")}${alias}]]`;
  });
  return changed ? out : null;
}
