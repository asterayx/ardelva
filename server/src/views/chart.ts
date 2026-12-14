import type { TablesService } from '../tables';
import type { TableMeta } from '../tables/types';
import { parseNumber } from '../tables/engine';
import type { Val } from '../tables/formula';
import { fillBuckets } from './buckets';
import type { ViewSpecV1, ChartData } from './protocol';
const CHART_MAX_SERIES = 6;
type ChartMetric = { fn: string; column?: string };
export function renderChart(svc: TablesService, t: TableMeta, spec: ViewSpecV1 & { query: { kind: 'aggregate' } }, ids: string[], en: boolean): ChartData {
  const query = spec.query;
  const xcol = t.columns.find(c => c.id === query.groupBy[0].columnId)!;
  const bucket = query.groupBy[0].bucket ?? null;
  const scol = query.seriesColumnId ? t.columns.find(c => c.id === query.seriesColumnId)! : null;
  const metrics = query.metrics.map(m => ({ fn: m.fn, column: m.columnId }));
  const q = { title: spec.presentation.title ?? '', limit: query.groupLimit ?? 24 };
  const type = spec.presentation.kind === 'chart' ? spec.presentation.chartType : 'bar';
  const r = svc.summarize(t.id, { ids, groupBy: [bucket ? `${xcol.id}:${bucket}` : xcol.id, ...(scol ? [scol.id] : [])], metrics });
  const xKind: ChartData["xKind"] = xcol.type === "date" || bucket ? "date" : xcol.type === "number" ? "number" : "category";
  const num = (v: Val): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const blank = en ? "(empty)" : "（空）";
  const groups = r.groups.filter((g) => !(xKind === "date" && !g.key[0]));
  let labels = [...new Set(groups.map((g) => g.key[0]))];
  if (xKind === "date") labels.sort();
  if (xKind === "number") labels.sort((a, b) => (parseNumber(a) ?? 0) - (parseNumber(b) ?? 0));
  // 按月、季度、年时补上中间没有数据的月份（画折线时不断开、不跳）
  if (xKind === "date" && labels.length > 1 && (bucket === "month" || bucket === "quarter" || bucket === "year")) labels = fillBuckets(labels, bucket);
  const metricName = (m: ChartMetric) => {
    const c = m.column ? t.columns.find((x) => x.id === m.column) : null;
    if (!c || m.fn === "count") return en ? "Rows" : "行数";
    const fnName = en ? ({ sum: "total", avg: "average", min: "min", max: "max", count_distinct: "distinct" } as Record<string, string>)[m.fn] ?? m.fn
      : ({ sum: "合计", avg: "平均", min: "最小", max: "最大", count_distinct: "不同值个数" } as Record<string, string>)[m.fn] ?? m.fn;
    return en ? `${c.name} (${fnName})` : `${c.name}${fnName}`;
  };
  let series: ChartData["series"];
  if (scol) {
    const totals = new Map<string, number>();
    for (const g of groups) totals.set(g.key[1], (totals.get(g.key[1]) ?? 0) + (num(g.values[0]) ?? 0));
    let names = [...totals.keys()].sort((a, b) => (totals.get(b)! - totals.get(a)!));
    const other = en ? "Other" : "其他";
    const keep = names.length > CHART_MAX_SERIES ? new Set(names.slice(0, CHART_MAX_SERIES - 1)) : new Set(names);
    if (names.length > CHART_MAX_SERIES) names = [...names.slice(0, CHART_MAX_SERIES - 1), other];
    // 其他：数值相加（计数、合计可以加；平均等加起来没有意义时不画「其他」）
    const additive = metrics[0].fn === "count" || metrics[0].fn === "sum";
    if (!additive) names = names.filter((n) => n !== other);
    series = names.map((n) => ({
      name: n || blank,
      values: labels.map((l) => {
        const hit = groups.filter((g) => g.key[0] === l && (n === other ? !keep.has(g.key[1]) : g.key[1] === n));
        if (!hit.length) return xKind === "date" && additive ? 0 : null;
        return hit.reduce((a, g) => a + (num(g.values[0]) ?? 0), 0);
      }),
    }));
  } else {
    series = metrics.map((m, i) => ({
      name: metricName(m),
      values: labels.map((l) => {
        const g = groups.find((x) => x.key[0] === l);
        return g ? num(g.values[i]) : m.fn === "count" || m.fn === "sum" ? 0 : null;
      }),
    }));
  }
  // 组太多：日期、数字取最近（最后）的几组；类别按数值从大到小取前几组
  let more = 0;
  if (labels.length > q.limit) {
    more = labels.length - q.limit;
    let idx = labels.map((_, i) => i);
    if (xKind === "date") idx = idx.slice(-q.limit);
    else if (xKind === "number") idx = idx.slice(0, q.limit);
    else {
      const tot = (i: number) => series.reduce((a, s) => a + (s.values[i] ?? 0), 0);
      idx = idx.sort((a, b) => tot(b) - tot(a)).slice(0, q.limit);
    }
    labels = idx.map((i) => labels[i]);
    series = series.map((s) => ({ ...s, values: idx.map((i) => s.values[i]) }));
  } else if (xKind === "category" && (type === "share" || type === "bar") && !scol) {
    // 类别：按数值从大到小排
    const idx = labels.map((_, i) => i).sort((a, b) => (series[0].values[b] ?? 0) - (series[0].values[a] ?? 0));
    labels = idx.map((i) => labels[i]);
    series = series.map((s) => ({ ...s, values: idx.map((i) => s.values[i]) }));
  }
  labels = labels.map((l) => l || blank);
  const m0 = metrics[0];
  const c0 = m0.column ? t.columns.find((x) => x.id === m0.column) : null;
  const format = c0 && ["sum", "avg", "min", "max"].includes(m0.fn) && (c0.type === "number" || c0.type === "formula") ? c0.format ?? null : null;
  const bucketName = bucket ? (en ? { year: "year", quarter: "quarter", month: "month", week: "week", day: "day" } : { year: "年", quarter: "季度", month: "月", week: "周", day: "天" } as Record<string, string>)[bucket] : "";
  const x = bucket ? (en ? `${xcol.name} (by ${bucketName})` : `${xcol.name}（按${bucketName}）`) : xcol.name;
  const title = q.title || (scol
    ? (en ? `${series.length ? metricName(metrics[0]) : ""} by ${x} and ${scol.name}` : `各${scol.name}的${metricName(metrics[0])}（按${bucket ? `${bucketName}` : xcol.name}）`)
    : (en ? `${series.map((s) => s.name).join(", ")} by ${x}` : `${series.map((s) => s.name).join("、")}（按${bucket ? bucketName : xcol.name}）`));
  const total = svc.summarize(t.id, { ids, metrics: [{ fn: "count" }] }).groups[0]?.count ?? 0;
  return {
    type, stacked: !!scol && (metrics[0].fn === "count" || metrics[0].fn === "sum"), title, x, xKind, labels, series, format, rows: total, more,
  };
}
