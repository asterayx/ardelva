// Pure helpers for Phase 2 multi-views (Board, Calendar, Cards, Stats), row grouping,
// and rule-based conditional formatting. Zero Vite/DOM dependencies for direct Node testing.
import { resolveFilterValue, testFilter } from "../../src/tables/engine";
import type { Val } from "../../src/tables/formula";
import type { ViewSpecV1 } from "../../src/views/protocol";
import type { Column, CondColor, CondFormatRule, DashboardChart, FilterGroup, RowOut, ViewFilter } from "../../src/tables/types";

// 行移位、增删或深分页以外的变化不能证明已加载区间仍然完整，交给常规分页重读。
export function patchGridRows(rows:RowOut[], total:number, delta:{total:number; rows:RowOut[]; positions:number[]}) {
  if (total !== delta.total || delta.rows.length !== delta.positions.length) return null;
  const next = rows.slice();
  for (const [i, row] of delta.rows.entries()) {
    const at = delta.positions[i];
    if (rows[at]?.id !== row.id || rows[at].rev > row.rev) return null;
    next[at] = row;
  }
  return next;
}

export interface RowCondResult {
  rowColor?: CondColor;
  cellColors: Record<string, CondColor>;
}

export function localTodayIso(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function rowEvalValue(col: Column, row: RowOut): Val {
  if (row.errors?.[col.id]) return { err: row.errors[col.id] };
  if (col.type === "relation") {
    return (row.links[col.id] ?? []).filter((l) => !l.missing).map((l) => l.title);
  }
  const v = row.values[col.id];
  if (col.type === "checkbox") return v === true;
  if (col.type === "multi") return Array.isArray(v) ? v : v == null ? [] : [String(v)];
  if (v === undefined) return null;
  return v as Val;
}

const colMapCache = new WeakMap<Column[], Map<string, Column>>();
function columnMap(columns: Column[]): Map<string, Column> {
  let map = colMapCache.get(columns);
  if (!map) {
    map = new Map(columns.map((c) => [c.id, c]));
    colMapCache.set(columns, map);
  }
  return map;
}

export function evalCondFormats(
  rules: CondFormatRule[] | undefined,
  columns: Column[],
  row: RowOut,
  today = localTodayIso(),
): RowCondResult {
  const cellColors: Record<string, CondColor> = {};
  let rowColor: CondColor | undefined;
  if (!rules?.length) return { cellColors };
  const colById = columnMap(columns);
  for (const rule of rules) {
    const col = colById.get(rule.column);
    if (!col) continue;
    const val = rowEvalValue(col, row);
    const target = resolveFilterValue(rule.value, today);
    if (!testFilter(col, val, rule.op, target)) continue;
    if (rule.scope === "row") {
      if (!rowColor) rowColor = rule.color;
    } else {
      if (!cellColors[col.id]) cellColors[col.id] = rule.color;
    }
  }
  return { rowColor, cellColors };
}

export interface RowGroup {
  key: string;
  label: string;
  color?: string;
  rows: RowOut[];
}

export function groupTableRows(
  rows: RowOut[],
  col: Column,
  opts: { includeEmptyChoices?: boolean; emptyLabel?: string; checkedLabel?: string; uncheckedLabel?: string } = {},
): RowGroup[] {
  const emptyLabel = opts.emptyLabel ?? "未分组";
  const checkedLabel = opts.checkedLabel ?? "已勾选";
  const uncheckedLabel = opts.uncheckedLabel ?? "未勾选";
  const buckets = new Map<string, RowOut[]>();
  const colorOf = new Map<string, string>();

  if (col.type === "select" && col.choices?.length) {
    for (const ch of col.choices) {
      colorOf.set(ch.name, ch.color || "gray");
      if (opts.includeEmptyChoices) buckets.set(ch.name, []);
    }
  }

  for (const r of rows) {
    const raw = r.values[col.id];
    let key = "";
    if (col.type === "checkbox") {
      key = raw === true ? "__true" : "__false";
    } else if (col.type === "date") {
      key = typeof raw === "string" && raw.length >= 7 ? raw.slice(0, 7) : "";
    } else if (col.type === "relation") {
      const first = (r.links[col.id] ?? []).find((l) => !l.missing);
      key = first?.title ?? "";
    } else if (col.type === "multi") {
      key = Array.isArray(raw) && raw.length ? String(raw[0]) : "";
    } else if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
      key = String(raw);
    }
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(r);
  }

  const orderedKeys: string[] = [];
  if (col.type === "select" && col.choices?.length) {
    for (const ch of col.choices) {
      if (buckets.has(ch.name)) orderedKeys.push(ch.name);
    }
    for (const k of buckets.keys()) {
      if (k !== "" && !orderedKeys.includes(k)) orderedKeys.push(k);
    }
    if (buckets.has("") && (buckets.get("")!.length > 0 || orderedKeys.length === 0)) orderedKeys.push("");
  } else if (col.type === "checkbox") {
    if (buckets.has("__true")) orderedKeys.push("__true");
    if (buckets.has("__false")) orderedKeys.push("__false");
  } else {
    const nonEmpty = [...buckets.keys()].filter((k) => k !== "").sort((a, b) => a.localeCompare(b, "zh", { numeric: true }));
    orderedKeys.push(...nonEmpty);
    if (buckets.has("")) orderedKeys.push("");
  }

  return orderedKeys.map((key) => ({
    key,
    label:
      key === ""
        ? emptyLabel
        : key === "__true"
          ? checkedLabel
          : key === "__false"
            ? uncheckedLabel
            : key,
    color: colorOf.get(key),
    rows: buckets.get(key) ?? [],
  }));
}

export function shiftYearMonth(ym: string, deltaMonths: number): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + deltaMonths, 1)).toISOString().slice(0, 7);
}

export function applyCalendarDate(prevValue: unknown, targetIsoDay: string, hasTime?: boolean): string {
  if (hasTime && typeof prevValue === "string") {
    const m = /^\d{4}-\d{2}-\d{2}([\sT]\d{2}:\d{2}(?::\d{2})?)/.exec(prevValue.trim());
    if (m) return `${targetIsoDay}${m[1].replace("T", " ")}`;
  }
  return targetIsoDay;
}

export interface CalendarMonthData {
  year: number;
  month: number;
  offset: number;
  days: number;
  byDay: Map<string, RowOut[]>;
  undated: RowOut[];
}

export function buildCalendarMonth(rows: RowOut[], dateCol: Column, yearMonth: string): CalendarMonthData {
  const [year, month] = yearMonth.split("-").map(Number);
  const offset = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const byDay = new Map<string, RowOut[]>();
  const undated: RowOut[] = [];
  for (const r of rows) {
    const raw = r.values[dateCol.id];
    const s = typeof raw === "string" ? raw.trim() : "";
    const day = /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "";
    if (!day) {
      undated.push(r);
      continue;
    }
    let list = byDay.get(day);
    if (!list) {
      list = [];
      byDay.set(day, list);
    }
    list.push(r);
  }
  return { year, month, offset, days, byDay, undated };
}

function cleanViewFilter(f: ViewFilter): ViewFilter | null {
  if (!f.column) return null;
  if (f.op === "empty" || f.op === "not_empty") return { column: f.column, op: f.op };
  if (f.value === undefined) return null;
  if (f.op === "in" && !Array.isArray(f.value)) return null;
  return { column: f.column, op: f.op, value: f.value };
}

export type DashboardViewSpec = ViewSpecV1 & {
  query: ViewSpecV1["query"] & { search?: string };
};

export function dashboardChartToViewSpec(
  tableId: string,
  viewId: string | undefined,
  chart: DashboardChart,
  columns: Column[],
  local?: { filters?: ViewFilter[]; filterGroups?: FilterGroup[]; match?: "all" | "any"; search?: string },
): DashboardViewSpec {
  const gCol = columns.find((c) => c.id === chart.groupBy);
  const isDate = gCol?.type === "date";
  const cleanFilters = (local?.filters ?? []).map(cleanViewFilter).filter((x): x is ViewFilter => !!x);
  const cleanGroups = (local?.filterGroups ?? [])
    .map((g) => ({
      match: g.match,
      filters: (g.filters ?? []).map(cleanViewFilter).filter((x): x is ViewFilter => !!x),
    }))
    .filter((g) => g.filters.length > 0);
  const trimmedSearch = local?.search?.trim();
  return {
    version: 1,
    source: { kind: "table", tableId, ...(viewId ? { viewId } : {}) },
    query: {
      kind: "aggregate",
      groupBy: [{ columnId: chart.groupBy, ...(isDate && chart.bucket ? { bucket: chart.bucket } : {}) }],
      metrics: [
        {
          id: "value",
          fn: chart.fn,
          ...(chart.fn !== "count" && chart.metricCol ? { columnId: chart.metricCol } : {}),
        },
      ],
      ...(chart.chartType !== "share" && chart.seriesCol && chart.seriesCol !== chart.groupBy
        ? { seriesColumnId: chart.seriesCol }
        : {}),
      ...(cleanFilters.length ? { filters: cleanFilters } : {}),
      ...(cleanGroups.length ? { filterGroups: cleanGroups } : {}),
      ...(local?.match && (cleanFilters.length || cleanGroups.length) ? { match: local.match } : {}),
      ...(trimmedSearch ? { search: trimmedSearch } : {}),
    },
    presentation: { kind: "chart", chartType: chart.chartType },
  };
}
