// Markdown 表格（GFM）的解析、生成和行列操作：笔记编辑器里所见即所得地改表格时用（网页；规则和 iOS 一致）。
// 单元格里的「|」写成「\|」；单元格不能换行，换行变成空格。
import { MAX_NOTE_BYTES } from "./paths";

export type Align = "left" | "center" | "right" | null;

export interface MdTable {
  /// 每列的对齐（null = 没写冒号，默认左对齐）
  aligns: Align[];
  /// 第 0 行是表头；每行的列数和 aligns 一样多
  rows: string[][];
}

/// 一行拆成单元格：去掉两头的「|」，「\|」还原成「|」，行内代码里的「|」不算分隔
export function splitRow(row: string): string[] {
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

const alignOf = (c: string): Align => {
  const t = c.trim();
  const l = t.startsWith(":"), r = t.endsWith(":");
  return l && r ? "center" : r ? "right" : l ? "left" : null;
};

export function parseTable(src: string): MdTable {
  const lines = src.split("\n").filter((l) => l.trim());
  const header = splitRow(lines[0] ?? "");
  const aligns = splitRow(lines[1] ?? "").map(alignOf);
  const bodyRows = lines.slice(2).map(splitRow);
  const cols = Math.max(header.length, aligns.length, ...bodyRows.map((r) => r.length), 1);
  const fit = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] ?? "");
  return {
    aligns: Array.from({ length: cols }, (_, i) => aligns[i] ?? null),
    rows: [fit(header), ...bodyRows.map(fit)],
  };
}

/// 单元格文字写回 Markdown：换行变空格，「|」转义
export function escapeCell(s: string): string {
  return s.replace(/\r?\n/g, " ").replace(/(?<!\\)\|/g, "\\|").trim();
}

export function tableMarkdown(t: MdTable): string {
  const sep = t.aligns.map((a) => (a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---"));
  const line = (cells: string[]) => `| ${cells.map((c) => escapeCell(c)).join(" | ")} |`;
  return [line(t.rows[0]), `| ${sep.join(" | ")} |`, ...t.rows.slice(1).map(line)].join("\n");
}

const clone = (t: MdTable): MdTable => ({ aligns: [...t.aligns], rows: t.rows.map((r) => [...r]) });

/// 在第 at 行之前插入空行（at 至少是 1：表头上面不能插）
export function insertRow(t: MdTable, at: number): MdTable {
  const n = clone(t);
  n.rows.splice(Math.max(1, Math.min(at, n.rows.length)), 0, n.aligns.map(() => ""));
  return n;
}

/// 删第 r 行（表头不能删；删到只剩表头时留一个空行）
export function deleteRow(t: MdTable, r: number): MdTable {
  if (r < 1 || r >= t.rows.length) return t;
  const n = clone(t);
  n.rows.splice(r, 1);
  if (n.rows.length === 1) n.rows.push(n.aligns.map(() => ""));
  return n;
}

/// 在第 at 列之前插入空列
export function insertCol(t: MdTable, at: number): MdTable {
  const n = clone(t);
  const i = Math.max(0, Math.min(at, n.aligns.length));
  n.aligns.splice(i, 0, null);
  n.rows.forEach((r) => r.splice(i, 0, ""));
  return n;
}

/// 删第 c 列（至少留一列）
export function deleteCol(t: MdTable, c: number): MdTable {
  if (t.aligns.length <= 1 || c < 0 || c >= t.aligns.length) return t;
  const n = clone(t);
  n.aligns.splice(c, 1);
  n.rows.forEach((r) => r.splice(c, 1));
  return n;
}

export function setAlign(t: MdTable, c: number, a: Align): MdTable {
  const n = clone(t);
  if (c >= 0 && c < n.aligns.length) n.aligns[c] = a;
  return n;
}

export function setCell(t: MdTable, r: number, c: number, text: string): MdTable {
  const n = clone(t);
  if (n.rows[r] && c >= 0 && c < n.aligns.length) n.rows[r][c] = text.replace(/\r?\n/g, " ");
  return n;
}

/// 单元格文本转为编辑器多行文本（<br> → \n）
export function cellToEditorText(cell: string): string {
  return cell.replace(/<br\s*\/?>/gi, "\n");
}

function formatMultilineCell(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, "<br>");
}

/// 多行单元格写回（保留 Shift+Enter 换行为 <br>，避免破坏 GFM 表格行结构）
export function setCellMultiline(t: MdTable, r: number, c: number, text: string): MdTable {
  const n = clone(t);
  if (n.rows[r] && c >= 0 && c < n.aligns.length) {
    n.rows[r][c] = formatMultilineCell(text);
  }
  return n;
}

/// 左右移动整列（同步移动对齐方式与每一行对应单元格）
export function moveCol(t: MdTable, from: number, to: number): MdTable {
  const cols = t.aligns.length;
  if (from === to || from < 0 || from >= cols || to < 0 || to >= cols) return t;
  const n = clone(t);
  const [align] = n.aligns.splice(from, 1);
  n.aligns.splice(to, 0, align);
  for (const row of n.rows) {
    const [cell] = row.splice(from, 1);
    row.splice(to, 0, cell);
  }
  return n;
}

export const MAX_PASTE_ROWS = 500;
export const MAX_PASTE_COLS = 100;
export const MAX_PASTE_CELLS = 20_000;
export const MAX_PASTE_CHARS = 512_000;
export const MAX_PASTE_MD_BYTES = MAX_NOTE_BYTES;

export type PasteLimitReason = "rows" | "cols" | "cells" | "size";

export type ParsedGridResult =
  | { kind: "none" }
  | { kind: "grid"; grid: string[][] }
  | { kind: "limit"; reason: PasteLimitReason };

export type TablePasteResult =
  | { ok: true; table: MdTable; markdown: string }
  | { ok: false; reason: PasteLimitReason };

const textEncoder = new TextEncoder();

/// 解析来自 Excel / 飞书 / 表格工具的 RFC-4180 TSV 多格粘贴（超限时返回明确原因，不静默截断）
export function parseTsvGridResult(plain: string): ParsedGridResult {
  const normalized = plain.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
  if (!normalized || !normalized.includes("\t")) return { kind: "none" };
  if (normalized.length > MAX_PASTE_CHARS || textEncoder.encode(normalized).byteLength > MAX_PASTE_MD_BYTES) {
    return { kind: "limit", reason: "size" };
  }

  const grid: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let fieldStart = true;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }
    if (ch === "\t") {
      row.push(cell.trim());
      if (row.length > MAX_PASTE_COLS) return { kind: "limit", reason: "cols" };
      cell = "";
      fieldStart = true;
      continue;
    }
    if (ch === "\n") {
      row.push(cell.trim());
      if (row.length > MAX_PASTE_COLS) return { kind: "limit", reason: "cols" };
      grid.push(row);
      row = [];
      cell = "";
      fieldStart = true;
      if (grid.length > MAX_PASTE_ROWS) return { kind: "limit", reason: "rows" };
      continue;
    }
    cell += ch;
    fieldStart = false;
  }
  row.push(cell.trim());
  if (row.length > MAX_PASTE_COLS) return { kind: "limit", reason: "cols" };
  grid.push(row);
  if (grid.length > MAX_PASTE_ROWS) return { kind: "limit", reason: "rows" };

  if (grid.length === 1 && grid[0].length <= 1) return { kind: "none" };
  return { kind: "grid", grid };
}

/// 解析来自 Excel / 飞书 / 表格工具的 RFC-4180 TSV 多格粘贴（支持引号内换行与转义引号；普通多行无制表符文本不按矩阵拆行，留在当前格）
export function parseTsvGrid(plain: string): string[][] | null {
  const r = parseTsvGridResult(plain);
  return r.kind === "grid" ? r.grid : null;
}

/// 将二维单元格矩阵从 (startRow, startCol) 起贴入表格（一次性克隆并预检行列、格数与序列化后 UTF-8 字节上限，超限时原子拒绝并返回原因）
export function tryPasteTabularGrid(t: MdTable, startRow: number, startCol: number, grid: string[][]): TablePasteResult {
  if (!grid.length) return { ok: true, table: t, markdown: tableMarkdown(t) };
  const maxGridCols = Math.max(...grid.map((r) => r.length), 1);
  if (grid.length > MAX_PASTE_ROWS) return { ok: false, reason: "rows" };
  if (maxGridCols > MAX_PASTE_COLS) return { ok: false, reason: "cols" };
  let totalCells = 0;
  let totalChars = 0;
  for (const r of grid) {
    totalCells += r.length;
    if (totalCells > MAX_PASTE_CELLS) return { ok: false, reason: "cells" };
    for (const c of r) {
      totalChars += (c ?? "").length;
      if (totalChars > MAX_PASTE_CHARS) return { ok: false, reason: "size" };
    }
  }

  const n = clone(t);
  const needCols = startCol + maxGridCols;
  if (n.aligns.length < needCols) {
    const add = needCols - n.aligns.length;
    for (let k = 0; k < add; k++) n.aligns.push(null);
    for (const r of n.rows) {
      for (let k = 0; k < add; k++) r.push("");
    }
  }
  const needRows = startRow + grid.length;
  while (n.rows.length < needRows) {
    n.rows.push(new Array<string>(n.aligns.length).fill(""));
  }
  for (let dr = 0; dr < grid.length; dr++) {
    const targetRow = n.rows[startRow + dr];
    if (!targetRow) continue;
    const srcRow = grid[dr];
    for (let dc = 0; dc < srcRow.length; dc++) {
      const col = startCol + dc;
      if (col >= 0 && col < n.aligns.length) {
        targetRow[col] = formatMultilineCell(srcRow[dc] ?? "");
      }
    }
  }
  const markdown = tableMarkdown(n);
  if (textEncoder.encode(markdown).byteLength > MAX_PASTE_MD_BYTES) {
    return { ok: false, reason: "size" };
  }
  return { ok: true, table: n, markdown };
}

/// 将二维单元格矩阵从 (startRow, startCol) 起贴入表格，超出上限时返回原表
export function pasteTabularGrid(t: MdTable, startRow: number, startCol: number, grid: string[][]): MdTable {
  const res = tryPasteTabularGrid(t, startRow, startCol, grid);
  return res.ok ? res.table : t;
}

/// 新插入的空表格：cols 列、rows 行数据（不算表头）
export function newTable(cols = 3, rows = 2): string {
  return tableMarkdown({ aligns: Array(cols).fill(null), rows: [Array.from({ length: cols }, (_, i) => `列 ${i + 1}`), ...Array.from({ length: rows }, () => Array(cols).fill(""))] });
}
