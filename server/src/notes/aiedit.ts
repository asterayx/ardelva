// 笔记里的 AI 指令编辑：用户选中一段文字（或把光标放在某处），输入指令（「加一个表格」「把第 2 行第 3 列改成 50」
// 「把甲方都换成客户」），模型返回若干「原文 → 改后」的替换块，服务器套用到笔记上，得到新的全文交给客户端预览。
// 只让模型输出要改的片段，而不是整篇重写：长笔记也快，没让改的地方不会被模型顺手改掉。

export const SEL_START = "⟦选中⟧";
export const SEL_END = "⟦/选中⟧";
export const CURSOR = "⟦光标⟧";
const MARKERS = [SEL_START, SEL_END, CURSOR];

export const MAX_NOTE_CHARS = 120_000;

export function aiEditPrompt(): string {
  return `你是 Markdown 笔记的编辑助手。用户会发来一篇笔记的全文和一条修改指令，你按指令修改笔记。

笔记里的标记：
- ${SEL_START}……${SEL_END}：用户选中的文字。指令通常针对选中的部分（「改写这段」「翻译」「变成表格」），除非指令明确说的是别处。
- ${CURSOR}：用户的光标位置。用户要求「加」「插入」「写」新内容时，放在这里。

用下面的格式输出修改，一处修改一块，可以有多块：

<<<<<<< 原文
笔记里要被替换的原文，逐字照抄（包括空格、标点、Markdown 符号），要长到在笔记里只出现一次
=======
替换后的文字
>>>>>>> 修改

规则：
- 只改指令要求的地方，其他内容一个字都不要动。
- 原文必须和笔记完全一致；标记可以写进原文里，用来定位（例如原文只写 ${CURSOR}，就是在光标处插入）。
- 改后的文字里不要出现标记。
- 删除内容时，改后的部分留空。
- 表格：保持 Markdown 表格格式，列数对齐；「第 N 行」指表头下面的第 N 行数据（不算表头和分隔行），「第 N 列」从左往右数。以 = 开头的单元格是公式（如 =SUM(B2:B5)，表头算第 1 行），除非指令要求，不要改掉公式。
- 保持笔记原来的语言、格式和风格。
- 所有块之后可以用一句话说明改了什么；不要输出别的内容，不要把整篇笔记重写一遍。`;
}

/// 带标记的笔记全文。from/to 是 UTF-16 偏移（CodeMirror、NSString 一致）
export function markedNote(content: string, from?: number | null, to?: number | null): string {
  const n = content.length;
  if (from == null || !Number.isFinite(from)) return content;
  const a = Math.max(0, Math.min(n, Math.floor(from)));
  const b = Math.max(a, Math.min(n, Math.floor(to ?? a)));
  if (a === b) return content.slice(0, a) + CURSOR + content.slice(a);
  return content.slice(0, a) + SEL_START + content.slice(a, b) + SEL_END + content.slice(b);
}

export function aiEditUserMessage(marked: string, instruction: string): string {
  return `指令：${instruction.trim()}\n\n笔记全文：\n\n${marked}`;
}

export interface AIEdit { search: string; replace: string }

const BLOCK_RE = /^<{5,}[^\n]*\n([\s\S]*?)\n?^={5,}[ \t]*\n([\s\S]*?)\n?^>{5,}[^\n]*$/gm;

/// 解析模型的输出：替换块，以及块外的一句说明
export function parseAIEdits(output: string): { edits: AIEdit[]; summary: string } {
  const text = output.replace(/\r\n/g, "\n");
  const edits: AIEdit[] = [];
  let rest = "";
  let last = 0;
  for (const m of text.matchAll(BLOCK_RE)) {
    rest += text.slice(last, m.index);
    last = m.index! + m[0].length;
    edits.push({ search: m[1], replace: m[2] });
  }
  rest += text.slice(last);
  const summary = rest.replace(/^```[^\n]*$/gm, "").trim().split("\n").map((l) => l.trim()).filter(Boolean).join(" ").slice(0, 300);
  return { edits, summary };
}

const stripMarkers = (s: string) => MARKERS.reduce((t, m) => t.split(m).join(""), s);

/// 在 text 里找 search：只出现一次就用它；出现多次时取离标记最近的一处
function locate(text: string, search: string): number {
  const first = text.indexOf(search);
  if (first < 0) return -1;
  const hits: number[] = [];
  for (let i = first; i >= 0 && hits.length < 1000; i = text.indexOf(search, i + 1)) hits.push(i);
  if (hits.length === 1) return first;
  const anchors = MARKERS.map((m) => text.indexOf(m)).filter((i) => i >= 0);
  if (!anchors.length) return first;
  const dist = (i: number) => Math.min(...anchors.map((a) => Math.abs(a - i)));
  return hits.reduce((best, i) => dist(i) < dist(best) ? i : best, hits[0]);
}

/// 逐行比较（忽略行尾空白和标记），找到原文所在的行范围，返回 [起点, 终点)
function locateLines(text: string, search: string): [number, number] | null {
  const want = stripMarkers(search).split("\n").map((l) => l.trimEnd());
  while (want.length && !want[want.length - 1]) want.pop();
  while (want.length && !want[0]) want.shift();
  if (!want.length) return null;
  const lines = text.split("\n");
  const starts: number[] = [];
  let off = 0;
  for (const l of lines) { starts.push(off); off += l.length + 1; }
  const norm = lines.map((l) => stripMarkers(l).trimEnd());
  for (let i = 0; i + want.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < want.length && ok; j++) ok = norm[i + j] === want[j];
    if (ok) {
      const end = i + want.length - 1;
      return [starts[i], starts[end] + lines[end].length];
    }
  }
  return null;
}

/// 光标在空行上插入内容时，前后补空行，免得和上下的段落、表格粘在一起（Markdown 的块要用空行隔开）
function padOnBlankLine(text: string, at: number, end: number, insert: string): string {
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  let lineEnd = text.indexOf("\n", end);
  if (lineEnd < 0) lineEnd = text.length;
  if (stripMarkers(text.slice(lineStart, lineEnd)).trim() || !insert.trim()) return insert;
  const body = insert.replace(/^\n+/, "").replace(/\n+$/, "");
  const before = stripMarkers(text.slice(0, lineStart));
  const after = stripMarkers(text.slice(lineEnd));
  const prevBlank = !before.trim() || before.endsWith("\n\n");
  const nextBlank = !after.trim() || after.startsWith("\n\n");
  return (prevBlank ? "" : "\n") + body + (nextBlank ? "" : "\n");
}

export interface AIEditResult { content: string; applied: number; failed: string[] }

/// 把替换块依次套用到带标记的笔记上，返回去掉标记的新全文
export function applyAIEdits(marked: string, edits: AIEdit[]): AIEditResult {
  let text = marked;
  let applied = 0;
  const failed: string[] = [];
  for (const e of edits) {
    const replace = stripMarkers(e.replace);
    if (!stripMarkers(e.search).trim() && !MARKERS.some((m) => e.search.includes(m))) {
      // 原文留空：插在光标处；有选区时放在选区后面；都没有就接在末尾
      const at = [CURSOR, SEL_END].map((m) => text.indexOf(m)).find((i) => i >= 0);
      if (at == null) text = text.replace(/\n*$/, "") + (text.trim() ? "\n\n" : "") + replace + "\n";
      else text = text.slice(0, at) + padOnBlankLine(text, at, at, replace) + text.slice(at);
      applied++;
      continue;
    }
    let i = locate(text, e.search);
    if (i >= 0) {
      // 原文里带的标记保留在原位，后面的修改还能用来定位
      const kept = MARKERS.filter((m) => e.search.includes(m) && !replace.includes(m)).join("");
      const rep = stripMarkers(e.search).trim() ? replace : padOnBlankLine(text, i, i + e.search.length, replace);
      text = text.slice(0, i) + kept + rep + text.slice(i + e.search.length);
      applied++;
      continue;
    }
    // 模型漏写或多写了标记：去掉标记再找
    const bare = stripMarkers(e.search);
    const plain = stripMarkers(text);
    i = bare ? locate(plain, bare) : -1;
    if (i >= 0) {
      text = plain.slice(0, i) + replace + plain.slice(i + bare.length);
      applied++;
      continue;
    }
    // 行尾空白不一致：按行匹配
    const r = locateLines(text, e.search);
    if (r) {
      // 行范围不含最后的换行，改后的文字也去掉末尾换行
      const rep = replace.replace(/\n$/, "");
      text = text.slice(0, r[0]) + rep + text.slice(r[1]);
      applied++;
      continue;
    }
    failed.push(bare.slice(0, 80));
  }
  return { content: stripMarkers(text), applied, failed };
}
