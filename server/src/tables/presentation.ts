import {validMerges,type Merge} from "./merges";
import {validPaint,type PaintMap} from "./paint";
import {FILTER_OPS, type Column, type FilterOp} from "./types";

export const layouts = ["grid", "board", "cards", "calendar", "stats"] as const;
export const SUMMARY_FNS = ["count", "sum", "avg", "min", "max", "count_distinct", "count_empty", "count_filled"] as const;
export type SummaryFn = (typeof SUMMARY_FNS)[number];
export const COND_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray"] as const;
export type CondColor = (typeof COND_COLORS)[number];

export interface CondFormatRule {
  id: string;
  column: string;
  op: FilterOp;
  value?: unknown;
  color: CondColor;
  scope?: "cell" | "row";
}

export const DASHBOARD_BUCKETS = ["day", "week", "month", "quarter", "year"] as const;
export const DASHBOARD_CHART_TYPES = ["bar", "line", "share"] as const;
export const DASHBOARD_METRIC_FNS = ["count", "sum", "avg", "min", "max"] as const;

export interface DashboardChart {
  id: string;
  title?: string;
  chartType: (typeof DASHBOARD_CHART_TYPES)[number];
  groupBy: string;
  bucket?: (typeof DASHBOARD_BUCKETS)[number];
  fn: (typeof DASHBOARD_METRIC_FNS)[number];
  metricCol?: string;
  seriesCol?: string;
}

export function validCondFormats(rules: unknown): rules is CondFormatRule[] {
  return Array.isArray(rules) && rules.length <= 20 && rules.every((r) =>
    !!r && typeof r === "object" && !Array.isArray(r) &&
    typeof (r as CondFormatRule).id === "string" && (r as CondFormatRule).id.length > 0 && (r as CondFormatRule).id.length <= 32 &&
    typeof (r as CondFormatRule).column === "string" &&
    FILTER_OPS.includes((r as CondFormatRule).op) &&
    (COND_COLORS as readonly string[]).includes((r as CondFormatRule).color) &&
    ((r as CondFormatRule).scope === undefined || (r as CondFormatRule).scope === "cell" || (r as CondFormatRule).scope === "row"),
  );
}

export function validDashboardCharts(charts: unknown): charts is DashboardChart[] {
  return Array.isArray(charts) && charts.length <= 12 && charts.every((c) =>
    !!c && typeof c === "object" && !Array.isArray(c) &&
    typeof (c as DashboardChart).id === "string" && (c as DashboardChart).id.length > 0 && (c as DashboardChart).id.length <= 32 &&
    ((c as DashboardChart).title === undefined || (typeof (c as DashboardChart).title === "string" && (c as DashboardChart).title!.length <= 80)) &&
    (DASHBOARD_CHART_TYPES as readonly string[]).includes((c as DashboardChart).chartType) &&
    typeof (c as DashboardChart).groupBy === "string" &&
    ((c as DashboardChart).bucket === undefined || (DASHBOARD_BUCKETS as readonly string[]).includes((c as DashboardChart).bucket!)) &&
    (DASHBOARD_METRIC_FNS as readonly string[]).includes((c as DashboardChart).fn) &&
    ((c as DashboardChart).metricCol === undefined || typeof (c as DashboardChart).metricCol === "string") &&
    ((c as DashboardChart).seriesCol === undefined || typeof (c as DashboardChart).seriesCol === "string"),
  );
}

export function validFilterGroups(value: unknown): value is import("./types").FilterGroup[] {
  if (!Array.isArray(value) || value.length > 10) return false;
  return value.every(
    (g) =>
      g &&
      typeof g === "object" &&
      ((g as { match?: unknown }).match === "all" || (g as { match?: unknown }).match === "any") &&
      Array.isArray((g as { filters?: unknown }).filters) &&
      (g as { filters: unknown[] }).filters.length <= 20 &&
      (g as { filters: unknown[] }).filters.every(
        (f) => f && typeof f === "object" && typeof (f as { column?: unknown }).column === "string" && FILTER_OPS.includes((f as { op?: unknown }).op as FilterOp),
      ),
  );
}

export const MAX_FROZEN_COLS = 5;
export const MAX_FROZEN_ROWS = 8;

const COL_ID_RE = /^c[a-z0-9]{6}$/;
const ROW_ID_RE = /^r[a-z0-9]{9}$/;

export function validFrozenCols(v: unknown): v is string[] {
  if (!Array.isArray(v) || v.length > MAX_FROZEN_COLS) return false;
  const seen = new Set<string>();
  for (const id of v) {
    if (typeof id !== "string" || !COL_ID_RE.test(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

export function validFrozenRows(v: unknown): v is string[] {
  if (!Array.isArray(v) || v.length > MAX_FROZEN_ROWS) return false;
  const seen = new Set<string>();
  for (const id of v) {
    if (typeof id !== "string" || !ROW_ID_RE.test(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

export interface Presentation {
  layout?: (typeof layouts)[number];
  groupBy?: string;
  paint?:PaintMap;
  merges?:Merge[];
  widths?: Record<string, number>;
  summaries?: Record<string, SummaryFn>;
  frozen?: number;
  frozenCols?: string[];
  frozenRows?: string[];
  wrap?: Record<string, boolean>;
  condFormats?: CondFormatRule[];
  charts?: DashboardChart[];
}
export function presentation(value: unknown, fields: Column[]): Presentation {
  if (!value || typeof value !== "object") return {};
  const { layout, groupBy, widths, paint, merges, summaries, frozen, frozenCols, frozenRows, wrap, condFormats, charts } = value as Presentation;
  const visible = new Set(fields.map((f) => f.id));
  const cleanSummaries = summaries && typeof summaries === "object" && !Array.isArray(summaries)
    ? Object.fromEntries(
        Object.entries(summaries).filter(([id, fn]) => visible.has(id) && (SUMMARY_FNS as readonly string[]).includes(fn as string)),
      ) as Record<string, SummaryFn>
    : undefined;
  const cleanFrozenCols = Array.isArray(frozenCols)
    ? [...new Set(frozenCols.filter((id): id is string => typeof id === "string" && visible.has(id)))].slice(0, MAX_FROZEN_COLS)
    : undefined;
  const cleanFrozenRows = Array.isArray(frozenRows)
    ? [...new Set(frozenRows.filter((id): id is string => typeof id === "string" && ROW_ID_RE.test(id)))].slice(0, MAX_FROZEN_ROWS)
    : undefined;
  const cleanWrap = wrap && typeof wrap === "object" && !Array.isArray(wrap)
    ? Object.fromEntries(
        Object.entries(wrap).filter(([id, on]) => visible.has(id) && on === true),
      )
    : undefined;
  const cleanCond = Array.isArray(condFormats)
    ? condFormats
        .filter((r) => r && typeof r === "object" && visible.has(r.column) && FILTER_OPS.includes(r.op) && (COND_COLORS as readonly string[]).includes(r.color))
        .slice(0, 20)
        .map((r, idx) => ({
          id: typeof r.id === "string" && r.id.trim() ? r.id.slice(0, 32) : `cf${idx + 1}`,
          column: r.column,
          op: r.op,
          ...(r.value !== undefined ? { value: r.value } : {}),
          color: r.color,
          ...(r.scope === "row" ? { scope: "row" as const } : {}),
        }))
    : undefined;
  const cleanCharts = Array.isArray(charts)
    ? charts
        .filter((c) => c && typeof c === "object" && visible.has(c.groupBy) &&
          (DASHBOARD_CHART_TYPES as readonly string[]).includes(c.chartType) &&
          (DASHBOARD_METRIC_FNS as readonly string[]).includes(c.fn) &&
          (c.fn === "count" || (!!c.metricCol && visible.has(c.metricCol))))
        .slice(0, 12)
        .map((c, idx) => ({
          id: typeof c.id === "string" && c.id.trim() ? c.id.slice(0, 32) : `ch${idx + 1}`,
          ...(typeof c.title === "string" && c.title.trim() ? { title: c.title.trim().slice(0, 80) } : {}),
          chartType: c.chartType,
          groupBy: c.groupBy,
          ...(c.bucket && (DASHBOARD_BUCKETS as readonly string[]).includes(c.bucket) ? { bucket: c.bucket } : {}),
          fn: c.fn,
          ...(c.fn !== "count" && c.metricCol && visible.has(c.metricCol) ? { metricCol: c.metricCol } : {}),
          ...(c.chartType !== "share" && c.seriesCol && visible.has(c.seriesCol) && c.seriesCol !== c.groupBy ? { seriesCol: c.seriesCol } : {}),
        }))
    : undefined;
  return {
    ...(merges?.length && validMerges(merges) ? {merges:merges.filter(m=>m.columns.every(id=>visible.has(id)))} : {}),
    ...(paint && validPaint(paint) ? {paint:Object.fromEntries(Object.entries(paint).filter(([k])=>
      k.startsWith("r/") || visible.has(k.split("/").at(-1)!)))} : {}),
    ...(layout && layouts.includes(layout) ? { layout } : {}),
    ...(groupBy && visible.has(groupBy) ? { groupBy } : {}),
    ...(cleanSummaries && Object.keys(cleanSummaries).length ? { summaries: cleanSummaries } : {}),
    ...(cleanFrozenCols?.length
      ? { frozenCols: cleanFrozenCols }
      : typeof frozen === "number" && Number.isInteger(frozen) && frozen >= 0 && frozen <= 3 && frozen !== 1
        ? { frozen }
        : {}),
    ...(cleanFrozenRows?.length ? { frozenRows: cleanFrozenRows } : {}),
    ...(cleanWrap && Object.keys(cleanWrap).length ? { wrap: cleanWrap } : {}),
    ...(cleanCond?.length ? { condFormats: cleanCond } : {}),
    ...(cleanCharts?.length ? { charts: cleanCharts } : {}),
    ...(widths && typeof widths === "object"
      ? {
          widths: Object.fromEntries(
            Object.entries(widths)
              .filter(([id, w]) => visible.has(id) && Number.isFinite(w))
              .map(([id, w]) => [id, Math.max(60, Math.min(800, Math.round(w)))]),
          ),
        }
      : {}),
  };
}
