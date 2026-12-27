// Pure spreadsheet grid helpers: range selection, TSV clipboard, fill-handle series,
// frozen column offsets, and column summary presets. Kept free of DOM/Vite asset imports
// so unit tests in Node can exercise every edge case directly.
import type { CellValue, Column, RowOut, SummaryFn } from "../../src/tables/types";

export interface CellCoord {
  row: number;
  col: number;
}

export interface CellRange {
  start: CellCoord;
  end: CellCoord;
}

export interface NormalizedRange {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export function normalizeRange(r: CellRange): NormalizedRange {
  return {
    top: Math.min(r.start.row, r.end.row),
    bottom: Math.max(r.start.row, r.end.row),
    left: Math.min(r.start.col, r.end.col),
    right: Math.max(r.start.col, r.end.col),
  };
}

export function inRange(r: CellRange | null, row: number, col: number): boolean {
  if (!r) return false;
  const n = normalizeRange(r);
  return row >= n.top && row <= n.bottom && col >= n.left && col <= n.right;
}

export function isSingleCell(r: CellRange | null): boolean {
  return !!r && r.start.row === r.end.row && r.start.col === r.end.col;
}

export interface RangeStats {
  count: number;
  filled: number;
  numericCount: number;
  sum: number;
  avg: number;
}

export function rangeStats(r: CellRange | null, rows: RowOut[], columns: Column[]): RangeStats {
  if (!r) return { count: 0, filled: 0, numericCount: 0, sum: 0, avg: 0 };
  const n = normalizeRange(r);
  let count = 0;
  let filled = 0;
  let numericCount = 0;
  let sum = 0;
  for (let ri = Math.max(0, n.top); ri <= Math.min(rows.length - 1, n.bottom); ri++) {
    const row = rows[ri];
    if (!row) continue;
    for (let ci = Math.max(0, n.left); ci <= Math.min(columns.length - 1, n.right); ci++) {
      const col = columns[ci];
      if (!col) continue;
      count++;
      const v = row.values[col.id];
      const isEmpty = v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0) || (col.type === "checkbox" && v === false);
      if (!isEmpty) filled++;
      if (typeof v === "number" && Number.isFinite(v)) {
        numericCount++;
        sum += v;
      }
    }
  }
  return { count, filled, numericCount, sum, avg: numericCount ? sum / numericCount : 0 };
}

function escapeTsvCell(raw: string): string {
  if (/[\t\n\r"]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

export function serializeRangeTsv(
  range: CellRange,
  rows: RowOut[],
  columns: Column[],
  formatCell: (col: Column, row: RowOut) => string,
): string {
  const n = normalizeRange(range);
  const lines: string[] = [];
  for (let ri = Math.max(0, n.top); ri <= Math.min(rows.length - 1, n.bottom); ri++) {
    const row = rows[ri];
    if (!row) continue;
    const cells: string[] = [];
    for (let ci = Math.max(0, n.left); ci <= Math.min(columns.length - 1, n.right); ci++) {
      const col = columns[ci];
      if (!col) continue;
      cells.push(escapeTsvCell(formatCell(col, row)));
    }
    lines.push(cells.join("\t"));
  }
  return lines.join("\n");
}

/// Parse Excel / Google Sheets / Feishu TSV clipboard text, including RFC-4180 quoted multiline cells.
export function parseClipboardTsv(raw: string): string[][] {
  const text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!text) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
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
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  // Excel/Sheets often appends a single trailing newline; drop the trailing empty phantom row.
  if (!(rows.length > 0 && row.length === 1 && row[0] === "")) {
    rows.push(row);
  }
  return rows;
}

export function coercePastedCell(col: Column, raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") {
    if (col.type === "checkbox") return false;
    if (col.type === "multi" || col.type === "relation") return [];
    return null;
  }
  if (col.type === "checkbox") {
    return /^(true|1|yes|y|✓|✔|是|√|checked|on)$/i.test(trimmed);
  }
  if (col.type === "multi") {
    return trimmed.split(/[,，、;；]+/).map((s) => s.trim()).filter(Boolean);
  }
  if (col.type === "relation") {
    return trimmed.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean);
  }
  return raw;
}

export interface PastePlan {
  updates: { id: string; values: Record<string, unknown> }[];
  inserts: Record<string, unknown>[];
  appliedCells: number;
  skippedFormula: number;
  skippedCols: number;
  truncatedRows: number;
}

export function buildPastePlan(
  matrix: string[][],
  anchor: CellCoord,
  rows: RowOut[],
  columns: Column[],
  editable: (col: Column, row?: RowOut) => boolean,
  maxRows = 500,
  allowAppend = true,
): PastePlan {
  const updates: { id: string; values: Record<string, unknown> }[] = [];
  const inserts: Record<string, unknown>[] = [];
  let appliedCells = 0;
  let skippedFormula = 0;
  let skippedCols = 0;
  const effectiveRows = Math.min(matrix.length, maxRows);
  let truncatedRows = Math.max(0, matrix.length - maxRows);

  for (let rOff = 0; rOff < effectiveRows; rOff++) {
    const line = matrix[rOff];
    const targetRowIdx = anchor.row + rOff;
    const existing = rows[targetRowIdx];
    if (!existing && !allowAppend) {
      truncatedRows++;
      continue;
    }
    const values: Record<string, unknown> = {};
    for (let cOff = 0; cOff < line.length; cOff++) {
      const targetColIdx = anchor.col + cOff;
      const col = columns[targetColIdx];
      if (!col) {
        skippedCols++;
        continue;
      }
      if (!editable(col, existing)) {
        skippedFormula++;
        continue;
      }
      values[col.id] = coercePastedCell(col, line[cOff]);
      appliedCells++;
    }
    if (!Object.keys(values).length) continue;
    if (existing) updates.push({ id: existing.id, values });
    else inserts.push(values);
  }
  return { updates, inserts, appliedCells, skippedFormula, skippedCols, truncatedRows };
}

function parseIsoDay(v: CellValue): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (!m) return null;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

function formatIsoDay(dayNum: number): string {
  return new Date(dayNum * 86_400_000).toISOString().slice(0, 10);
}

function nextSeriesValue(col: Column, seed: CellValue[], offsetFromSeedEnd: number): CellValue {
  if (!seed.length) return null;
  if (seed.length === 1) return seed[0];
  // Arithmetic number series: e.g. 10, 20 -> 30, 40
  if (col.type === "number" && seed.every((v) => typeof v === "number" && Number.isFinite(v))) {
    const nums = seed as number[];
    const step = nums[1] - nums[0];
    const linear = nums.every((v, i) => i === 0 || Math.abs(v - nums[i - 1] - step) < 1e-9);
    if (linear) return Math.round((nums[nums.length - 1] + step * (offsetFromSeedEnd + 1)) * 1e9) / 1e9;
  }
  // Date day-step series: e.g. 2026-01-01, 2026-01-02 -> 2026-01-03
  if (col.type === "date" && !col.time) {
    const days = seed.map(parseIsoDay);
    if (days.every((d): d is number => d !== null)) {
      const step = days[1] - days[0];
      const linear = days.every((d, i) => i === 0 || d - days[i - 1] === step);
      if (linear) return formatIsoDay(days[days.length - 1] + step * (offsetFromSeedEnd + 1));
    }
  }
  // Numbered text suffix series: e.g. "Task 1", "Task 2" -> "Task 3"
  if (col.type === "text" && seed.every((v) => typeof v === "string")) {
    const parts = (seed as string[]).map((s) => /^(.*?)(\d+)$/.exec(s));
    if (parts.every((p): p is RegExpExecArray => !!p) && parts.every((p) => p[1] === parts[0][1])) {
      const nums = parts.map((p) => Number(p[2]));
      const step = nums[1] - nums[0];
      const linear = nums.every((v, i) => i === 0 || v - nums[i - 1] === step);
      if (linear) {
        const nextNum = nums[nums.length - 1] + step * (offsetFromSeedEnd + 1);
        const width = parts[0][2].length;
        const formatted = parts[0][2].startsWith("0") && nextNum >= 0 ? String(nextNum).padStart(width, "0") : String(nextNum);
        return `${parts[0][1]}${formatted}`;
      }
    }
  }
  return seed[offsetFromSeedEnd % seed.length];
}

export function buildFillPlan(
  source: CellRange,
  target: CellRange,
  rows: RowOut[],
  columns: Column[],
  editable: (col: Column, row?: RowOut) => boolean,
): { updates: { id: string; values: Record<string, unknown> }[]; appliedCells: number; skippedFormula: number } {
  const s = normalizeRange(source);
  const t = normalizeRange(target);
  const byRow = new Map<string, Record<string, unknown>>();
  let appliedCells = 0;
  let skippedFormula = 0;

  const setCell = (ri: number, ci: number, val: CellValue) => {
    const row = rows[ri];
    const col = columns[ci];
    if (!row || !col) return;
    if (!editable(col, row)) {
      skippedFormula++;
      return;
    }
    const existing = byRow.get(row.id) ?? {};
    existing[col.id] = val;
    byRow.set(row.id, existing);
    appliedCells++;
  };

  // Vertical fill (down or up)
  if (t.bottom > s.bottom || t.top < s.top) {
    for (let ci = s.left; ci <= s.right; ci++) {
      const col = columns[ci];
      if (!col) continue;
      const seed: CellValue[] = [];
      for (let ri = s.top; ri <= s.bottom; ri++) {
        seed.push(rows[ri]?.values[col.id] ?? null);
      }
      if (t.bottom > s.bottom) {
        for (let ri = s.bottom + 1; ri <= Math.min(rows.length - 1, t.bottom); ri++) {
          setCell(ri, ci, nextSeriesValue(col, seed, ri - s.bottom - 1));
        }
      }
      if (t.top < s.top) {
        const revSeed = [...seed].reverse();
        for (let ri = s.top - 1; ri >= Math.max(0, t.top); ri--) {
          setCell(ri, ci, nextSeriesValue(col, revSeed, s.top - 1 - ri));
        }
      }
    }
  }
  // Horizontal fill (right or left): only copy across columns with matching type so numbers never inject choices into select columns
  if (t.right > s.right || t.left < s.left) {
    const srcWidth = s.right - s.left + 1;
    for (let ri = s.top; ri <= s.bottom; ri++) {
      const row = rows[ri];
      if (!row) continue;
      if (t.right > s.right) {
        for (let ci = s.right + 1; ci <= Math.min(columns.length - 1, t.right); ci++) {
          const srcCol = columns[s.left + ((ci - s.right - 1) % srcWidth)];
          const dstCol = columns[ci];
          if (!srcCol || !dstCol || srcCol.type !== dstCol.type) {
            skippedFormula++;
            continue;
          }
          setCell(ri, ci, row.values[srcCol.id] ?? null);
        }
      }
      if (t.left < s.left) {
        for (let ci = s.left - 1; ci >= Math.max(0, t.left); ci--) {
          const srcCol = columns[s.right - ((s.left - 1 - ci) % srcWidth)];
          const dstCol = columns[ci];
          if (!srcCol || !dstCol || srcCol.type !== dstCol.type) {
            skippedFormula++;
            continue;
          }
          setCell(ri, ci, row.values[srcCol.id] ?? null);
        }
      }
    }
  }

  return {
    updates: [...byRow.entries()].map(([id, values]) => ({ id, values })),
    appliedCells,
    skippedFormula,
  };
}

export const MAX_FROZEN_COLS = 5;
export const MAX_FROZEN_ROWS = 8;

export interface FrozenColumnsState {
  ids: string[];
  leftByIndex: Map<number, number>;
  lastIndex: number;
  totalWidth: number;
  explicit: boolean;
  contiguousPrefix: number;
  isContiguous: boolean;
}

export interface FrozenRowsState {
  ids: string[];
  indices: number[];
  topByIndex: Map<number, number>;
  topById: Map<string, number>;
  lastIndex: number;
  totalHeight: number;
}

export function computeFrozenColumns(
  columns: Column[],
  widths: Record<string, number> | undefined,
  defaultWidthFn: (col: Column, first: boolean) => number,
  opts: { frozen?: number; frozenCols?: string[]; narrow?: boolean; indexWidth?: number } = {},
): FrozenColumnsState {
  const indexWidth = opts.indexWidth ?? 44;
  let explicit = false;
  let chosen: Set<string>;
  if (Array.isArray(opts.frozenCols)) {
    explicit = true;
    chosen = new Set(opts.frozenCols.slice(0, MAX_FROZEN_COLS));
  } else if (typeof opts.frozen === "number") {
    explicit = true;
    const n = Math.max(0, Math.min(3, Math.min(columns.length, Math.trunc(opts.frozen))));
    chosen = new Set(columns.slice(0, n).map((c) => c.id));
  } else if (opts.narrow) {
    chosen = new Set();
  } else {
    chosen = new Set(columns.length ? [columns[0].id] : []);
  }

  const ids: string[] = [];
  const leftByIndex = new Map<number, number>();
  let x = indexWidth;
  let lastIndex = -1;
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i];
    if (!chosen.has(c.id)) continue;
    if (ids.length >= MAX_FROZEN_COLS) break;
    ids.push(c.id);
    leftByIndex.set(i, x);
    lastIndex = i;
    x += widths?.[c.id] ?? defaultWidthFn(c, i === 0);
  }
  let contiguousPrefix = 0;
  while (contiguousPrefix < columns.length && leftByIndex.has(contiguousPrefix)) contiguousPrefix++;
  const isContiguous = contiguousPrefix === leftByIndex.size;
  return { ids, leftByIndex, lastIndex, totalWidth: x, explicit, contiguousPrefix, isContiguous };
}

export function computeFrozenRows(
  rows: readonly { id: string }[],
  frozenRows: string[] | undefined,
  opts: { headerHeight?: number; rowHeight: number; rowHeights?: ReadonlyMap<string, number> },
): FrozenRowsState {
  const headerHeight = opts.headerHeight ?? 34;
  if (!frozenRows?.length || !rows.length) {
    return {
      ids: [],
      indices: [],
      topByIndex: new Map(),
      topById: new Map(),
      lastIndex: -1,
      totalHeight: headerHeight,
    };
  }
  const wanted = new Set(frozenRows.slice(0, MAX_FROZEN_ROWS));
  const ids: string[] = [];
  const indices: number[] = [];
  const topByIndex = new Map<number, number>();
  const topById = new Map<string, number>();
  let y = headerHeight;
  let lastIndex = -1;
  for (let i = 0; i < rows.length; i++) {
    const id = rows[i].id;
    if (!wanted.has(id)) continue;
    if (ids.length >= MAX_FROZEN_ROWS) break;
    ids.push(id);
    indices.push(i);
    topByIndex.set(i, y);
    topById.set(id, y);
    lastIndex = i;
    y += opts.rowHeights?.get(id) ?? opts.rowHeight;
  }
  return { ids, indices, topByIndex, topById, lastIndex, totalHeight: y };
}

export function computeFrozenOffsets(
  columns: Column[],
  widths: Record<string, number> | undefined,
  defaultWidthFn: (col: Column, first: boolean) => number,
  frozen: number,
  indexWidth = 44,
): { count: number; lefts: number[]; totalWidth: number } {
  const count = Math.max(0, Math.min(3, Math.min(columns.length, Math.trunc(frozen))));
  const lefts: number[] = [];
  let x = indexWidth;
  for (let i = 0; i < count; i++) {
    lefts.push(x);
    x += widths?.[columns[i].id] ?? defaultWidthFn(columns[i], i === 0);
  }
  return { count, lefts, totalWidth: x };
}

export function summaryFnsForColumn(col: Column): SummaryFn[] {
  if (col.type === "number" || col.type === "formula" || col.type === "rating" || col.type === "progress" || col.type === "rollup") {
    return ["sum", "avg", "min", "max", "count_filled", "count_empty", "count_distinct", "count"];
  }
  if (col.type === "date" || col.type === "created_time" || col.type === "updated_time") {
    return ["min", "max", "count_filled", "count_empty", "count_distinct", "count"];
  }
  return ["count_filled", "count_empty", "count_distinct", "count"];
}

export const DATE_FILTER_PRESETS = [
  { value: "today", zh: "今天", en: "Today" },
  { value: "today-1", zh: "昨天", en: "Yesterday" },
  { value: "today-7", zh: "7 天前", en: "7 days ago" },
  { value: "today-30", zh: "30 天前", en: "30 days ago" },
  { value: "today+7", zh: "7 天后", en: "In 7 days" },
  { value: "today+30", zh: "30 天后", en: "In 30 days" },
] as const;
