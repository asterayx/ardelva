// Markdown 列表的编辑操作（纯函数，网页编辑器用；iOS 的笔记编辑器就是内置的同一个网页编辑器）：
// - 选中多行点「列表 / 编号 / 待办」：每一行都变成这种列表；全部已经是这种列表时变回普通文字（保留缩进）
// - Tab / Shift+Tab：列表项（连同下面的子项）缩进一级 / 退回一级
// - 改动后把受影响的有序列表重新编号（同一级 1. 2. 3.，新的一级从 1 开始）
// 原文始终是标准 Markdown（「- 」「1. 」「- [ ] 」，嵌套用空格缩进到上一项正文开始的列）。

export type ListKind = "bullet" | "ordered" | "todo";

export interface ListLine {
  /// 缩进的列数（制表符按 4 列对齐）
  indent: number;
  kind: ListKind;
  /// 无序列表的符号（- * +）；有序列表是 ""
  bullet: string;
  /// 有序列表的编号；无序列表是 null
  num: number | null;
  /// 有序列表编号后面的「.」或「)」
  delim: string;
  /// 待办的勾选状态（[ ] 里的字符）；不是待办是 null
  task: string | null;
  /// 列表标记（含后面的空格和 [ ] ）在这一行里结束的位置（字符下标），后面是正文
  markEnd: number;
  /// 正文开始的列（子项缩进到这一列）
  contentCol: number;
}

const LIST_RE = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))(?:([ \t]+)(\[[^\]]\](?:[ \t]+|$))?|$)/;
const HR_RE = /^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

/// 一段空白占多少列（制表符跳到下一个 4 的倍数）
export function columns(ws: string, start = 0): number {
  let c = start;
  for (const ch of ws) c = ch === "\t" ? c + 4 - (c % 4) : c + 1;
  return c;
}

const leading = (s: string) => /^[ \t]*/.exec(s)![0];
const indentOf = (s: string) => columns(leading(s));
const blank = (s: string) => !/\S/.test(s);

/// 解析一行列表项；不是列表项返回 null
export function parseListLine(text: string): ListLine | null {
  if (HR_RE.test(text)) return null;
  const m = LIST_RE.exec(text);
  if (!m) return null;
  const indent = columns(m[1]);
  const markerEnd = m[1].length + (m[2] ? 1 : m[3].length + 1);
  const markCol = columns(text.slice(m[1].length, markerEnd), indent);
  // 标记后面超过 4 个空格时算作缩进代码，正文从标记后一个空格开始；行尾只有裸标记（如 "-" / "1."）按 1 格计算
  const spaceCols = m[5] ? columns(m[5], markCol) - markCol : 1;
  const contentCol = markCol + (spaceCols > 4 ? 1 : spaceCols);
  return {
    indent,
    kind: m[6] ? "todo" : m[2] ? "bullet" : "ordered",
    bullet: m[2] ?? "",
    num: m[3] ? Number(m[3]) : null,
    delim: m[4] ?? "",
    task: m[6] ? m[6][1] : null,
    markEnd: m[0].length,
    contentCol,
  };
}

/// 哪些行不按列表处理：代码块（``` 或 ~~~ 之间，含这两行）和开头的属性块（--- 之间）
export function verbatimLines(lines: string[]): boolean[] {
  const out = lines.map(() => false);
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, k) => k > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (end > 0) { for (; i <= end; i++) out[i] = true; }
  }
  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const m = FENCE_RE.exec(lines[i]);
    if (fence) {
      out[i] = true;
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !lines[i].slice(lines[i].indexOf(m[1]) + m[1].length).trim()) fence = null;
    } else if (m) { fence = m[1]; out[i] = true; }
  }
  return out;
}

/// 嵌套层级（从 1 开始）：往上找缩进更小的列表项（上一级）。iOS 实时预览按这个规则算圆点样式
export function listLevel(lines: string[], idx: number): number {
  const p = parseListLine(lines[idx] ?? "");
  if (!p) return 0;
  let level = 1, ind = p.indent;
  for (let k = idx - 1; k >= 0 && ind > 0; k--) {
    if (blank(lines[k])) continue;
    const q = parseListLine(lines[k]);
    if (q) { if (q.indent < ind) { level++; ind = q.indent; } continue; }
    if (indentOf(lines[k]) < ind) break;
  }
  return level;
}

/// 圆点按层级换样子：● ○ ■ 循环
export const BULLET_GLYPHS = ["●", "○", "■"];
export const bulletGlyph = (level: number) => BULLET_GLYPHS[(Math.max(1, level) - 1) % 3];

/// 和第 idx 行同一组的有序列表项（同一级、连续、同样的「.」或「)」），按顺序
function orderedGroup(lines: string[], idx: number, skip: boolean[]): number[] {
  const p = parseListLine(lines[idx]);
  if (!p || p.num === null || skip[idx]) return [];
  const member = (k: number): "yes" | "skip" | "stop" => {
    if (skip[k]) return "stop";
    if (blank(lines[k])) return "skip";
    const q = parseListLine(lines[k]);
    if (q) {
      if (q.indent > p.indent) return "skip";
      if (q.indent < p.indent) return "stop";
      return q.num !== null && q.delim === p.delim ? "yes" : "stop";
    }
    return indentOf(lines[k]) > p.indent ? "skip" : "stop";
  };
  const before: number[] = [];
  for (let k = idx - 1; k >= 0; k--) { const r = member(k); if (r === "stop") break; if (r === "yes") before.unshift(k); }
  const after: number[] = [];
  for (let k = idx + 1; k < lines.length; k++) { const r = member(k); if (r === "stop") break; if (r === "yes") after.push(k); }
  return [...before, idx, ...after];
}

/// 第 idx 行是某组有序列表的第一项时返回它的编号（用来保留「从 5 开始」的列表）
export function groupStart(lines: string[], idx: number, skip = verbatimLines(lines)): number | null {
  const g = orderedGroup(lines, idx, skip);
  return g[0] === idx ? parseListLine(lines[idx])!.num : null;
}

/// 把 [a, b] 行范围碰到的有序列表各自重新编号（原地修改 lines）。
/// 每组从 startOf(第一项) 开始；startOf 返回 null 时从 1 开始。返回改过的行号
export function renumber(lines: string[], a: number, b: number, startOf: (first: number) => number | null): number[] {
  const skip = verbatimLines(lines);
  const done = new Set<number>(), changed: number[] = [];
  for (let i = Math.max(0, a); i <= Math.min(b, lines.length - 1); i++) {
    if (done.has(i)) continue;
    const g = orderedGroup(lines, i, skip);
    if (!g.length) continue;
    let n = startOf(g[0]) ?? 1;
    for (const k of g) {
      done.add(k);
      const m = /^([ \t]*)(\d+)/.exec(lines[k])!;
      if (Number(m[2]) !== n || m[2] !== String(n)) {
        lines[k] = m[1] + n + lines[k].slice(m[0].length);
        changed.push(k);
      }
      n++;
    }
  }
  return changed;
}

const MARKER: Record<ListKind, string> = { bullet: "- ", ordered: "1. ", todo: "- [ ] " };

/// 选中的 [a, b] 行切换成 kind 列表；全部已经是这种列表时变回普通文字。返回新的行（没有变化时返回 null）
export function toggleList(lines: string[], a: number, b: number, kind: ListKind): string[] | null {
  const skip = verbatimLines(lines);
  let idxs: number[] = [];
  for (let i = a; i <= b; i++) if (!skip[i] && !blank(lines[i])) idxs.push(i);
  if (!idxs.length) { if (a !== b || skip[a]) return null; idxs = [a]; }
  const all = idxs.every((i) => parseListLine(lines[i])?.kind === kind);
  const out = lines.slice();
  for (const i of idxs) {
    const text = lines[i], p = parseListLine(text);
    const ws = leading(text);
    const body = p ? text.slice(p.markEnd) : text.slice(ws.length);
    if (all) { out[i] = ws + body; continue; }
    if (p?.kind === kind) continue;
    if (kind === "bullet") out[i] = ws + (p?.bullet || "-") + " " + body;
    else if (kind === "ordered") out[i] = ws + "1" + (p?.delim || ".") + " " + body;
    else out[i] = ws + (p?.bullet || "-") + " [ ] " + body;
    if (!p && blank(text)) out[i] = ws + MARKER[kind];
  }
  const oldSkip = skip;
  renumber(out, a, b + 1, (k) => (parseListLine(lines[k])?.num != null ? groupStart(lines, k, oldSkip) : null));
  return out.every((l, i) => l === lines[i]) ? null : out;
}

/// 改一行的缩进（按列数，结果用空格）
function shift(text: string, delta: number): string {
  if (blank(text) || !delta) return text;
  const ws = leading(text);
  return " ".repeat(Math.max(0, columns(ws) + delta)) + text.slice(ws.length);
}

/// 第 i 行列表项连同子项（下面缩进更深的行）到哪一行结束
function subtreeEnd(lines: string[], i: number, indent: number): number {
  let end = i;
  for (let j = i + 1; j < lines.length; j++) {
    if (blank(lines[j])) continue;
    if (indentOf(lines[j]) <= indent) break;
    end = j;
  }
  return end;
}

/// [a, b] 行里的列表项缩进一级（dir = 1）或退回一级（dir = -1），子项跟着走，再重新编号。
/// 范围里没有列表项返回 null（调用方按普通 Tab 处理）；有列表项但不能再移动时返回原样的行
export function indentList(lines: string[], a: number, b: number, dir: 1 | -1): string[] | null {
  const skip = verbatimLines(lines);
  const out = lines.slice();
  let any = false, done = -1, last = b;
  for (let i = a; i <= b; i++) {
    if (i <= done || skip[i]) continue;
    const p = parseListLine(out[i]);
    if (!p) continue;
    any = true;
    let target = p.indent;
    if (dir > 0) {
      // 上一个同级的项：缩进到它的正文那一列（它已经有子项时对齐子项）
      let sib = -1;
      for (let k = i - 1; k >= 0; k--) {
        if (skip[k]) break;
        if (blank(out[k])) continue;
        const q = parseListLine(out[k]);
        if (q) { if (q.indent <= p.indent) { if (q.indent === p.indent) sib = k; break; } continue; }
        if (indentOf(out[k]) <= p.indent) break;
      }
      if (sib >= 0) {
        let child = Infinity;
        for (let k = sib + 1; k < i; k++) {
          const q = parseListLine(out[k]);
          if (q && !skip[k] && q.indent > p.indent) child = Math.min(child, q.indent);
        }
        target = Number.isFinite(child) ? child : parseListLine(out[sib])!.contentCol;
      } else target = p.contentCol;
    } else {
      if (p.indent === 0) continue;
      target = 0;
      for (let k = i - 1; k >= 0; k--) {
        if (skip[k]) break;
        if (blank(out[k])) continue;
        const q = parseListLine(out[k]);
        if (q) { if (q.indent < p.indent) { target = q.indent; break; } continue; }
        if (indentOf(out[k]) < p.indent) break;
      }
    }
    const end = subtreeEnd(out, i, p.indent);
    for (let k = i; k <= end; k++) if (!skip[k]) out[k] = shift(out[k], target - p.indent);
    done = end;
    last = Math.max(last, end);
  }
  if (!any) return null;
  renumber(out, a, last + 1, (k) => (parseListLine(lines[k])?.num != null ? groupStart(lines, k, skip) : null));
  return out;
}

/// 有序列表在实时预览 / 阅读视图里显示的编号：同一级 1 2 3，嵌套在有序列表里的显示成 1.2、1.2.1
export const hierarchicalLabel = (path: number[], delim = ".") => (path.length > 1 ? path.join(".") : `${path[0]}${delim}`);
