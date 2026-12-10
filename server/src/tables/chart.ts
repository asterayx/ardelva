// ```chart 块：用表格里的数据画图。块里只写「画什么」（哪张表、哪种图、按什么分组、统计什么），
// 数字由服务器按表格的数据算（TablesService.chart，和 table_query 的分组汇总同一套），网页画出来。
// 助理画图也只写这样一个块，不自己编数字。
//
// 每行一项（中英文都认）；第一行没写「表格:」时就是表格名：
//   订单                     表格名或 id
//   type: bar                bar 柱状图 / line 折线图 / share 占比（饼图写成 pie 也行，画成一条分段的占比条）
//   x: 日期:month            按哪一列分组（日期列可加 :year :quarter :month :week :day）
//   y: sum(金额)             统计什么：count、sum(列)、avg(列)、min(列)、max(列)；可以写几个，逗号分开（最多 4 个）
//   series: 渠道             再按这一列拆成几组（只能和一个 y 一起用）
//   where: 状态 = 已付        只算符合条件的行（= ≠ > >= < <= 包含），可以写几行
//   view: 本月               用这个视图的筛选
//   title: 每月销售额         标题
//   limit: 12                最多几组（日期取最近的，其余按数值取最大的），默认 24

import type { AggFn } from "./engine";
import type { FilterOp } from "./types";

export type ChartType = "bar" | "line" | "share";
export const CHART_TYPES: ChartType[] = ["bar", "line", "share"];

export interface ChartMetric { fn: AggFn; column?: string }

export interface ChartQuery {
  table: string;
  type: ChartType;
  x: string;
  y: ChartMetric[];
  series: string;
  where: { column: string; op: FilterOp; value: string }[];
  view: string;
  title: string;
  limit: number;
  errors: string[];
}

export const CHART_DEFAULT_LIMIT = 24;
export const CHART_MAX_LIMIT = 100;
export const CHART_MAX_METRICS = 4;
/// 拆分时最多几组，其余并成「其他」
export const CHART_MAX_SERIES = 6;

const KEYS: Record<string, keyof Omit<ChartQuery, "errors">> = {
  table: "table", "表格": "table", "表": "table",
  type: "type", "类型": "type", "图": "type", chart: "type",
  x: "x", "分组": "x", "横轴": "x", "按": "x", group: "x", by: "x",
  y: "y", "值": "y", "统计": "y", "纵轴": "y", value: "y", values: "y",
  series: "series", "拆分": "series", "系列": "series", split: "series", color: "series",
  where: "where", "条件": "where", "筛选": "where", filter: "where",
  view: "view", "视图": "view",
  title: "title", "标题": "title",
  limit: "limit", "最多": "limit", "组数": "limit",
};

const TYPES: Record<string, ChartType> = {
  bar: "bar", column: "bar", "柱状图": "bar", "柱状": "bar", "柱形图": "bar", "条形图": "bar",
  line: "line", "折线图": "line", "折线": "line", "趋势": "line", area: "line",
  share: "share", pie: "share", donut: "share", "饼图": "share", "占比": "share", "比例": "share",
};

const FNS: Record<string, AggFn> = {
  count: "count", "计数": "count", "数量": "count", "行数": "count",
  sum: "sum", "求和": "sum", "合计": "sum", "总和": "sum",
  avg: "avg", average: "avg", mean: "avg", "平均": "avg",
  min: "min", "最小": "min", max: "max", "最大": "max",
  count_distinct: "count_distinct",
};

/// 「sum(金额)」「count」「金额 求和」→ 统计方式
export function parseMetric(s: string): ChartMetric | null {
  const v = s.trim();
  if (!v) return null;
  let m = /^([\p{L}_]+)\s*[（(]\s*(.*?)\s*[)）]$/u.exec(v);
  if (m) {
    const fn = FNS[m[1].toLowerCase()];
    if (!fn) return null;
    return fn === "count" && !m[2] ? { fn } : m[2] ? { fn, column: m[2].replace(/^\{|\}$/g, "") } : null;
  }
  if (FNS[v.toLowerCase()] === "count") return { fn: "count" };
  m = /^(.+?)\s*(求和|合计|总和|平均|最小|最大)$/.exec(v);
  if (m) return { fn: FNS[m[2]], column: m[1].trim() };
  return null;
}

const OPS: [RegExp, FilterOp][] = [
  [/^(.+?)\s*(?:>=|≥)\s*(.*)$/, "gte"], [/^(.+?)\s*(?:<=|≤)\s*(.*)$/, "lte"],
  [/^(.+?)\s*(?:!=|≠|<>)\s*(.*)$/, "ne"], [/^(.+?)\s*>\s*(.*)$/, "gt"], [/^(.+?)\s*<\s*(.*)$/, "lt"],
  [/^(.+?)\s*(?:不包含|not contains)\s*(.*)$/i, "not_contains"], [/^(.+?)\s*(?:包含|contains)\s*(.*)$/i, "contains"],
  [/^(.+?)\s*(?:不为空|is not empty)$/i, "not_empty"], [/^(.+?)\s*(?:为空|is empty)$/i, "empty"],
  [/^(.+?)\s*=\s*(.*)$/, "eq"],
];

export function parseWhere(s: string): { column: string; op: FilterOp; value: string } | null {
  for (const [re, op] of OPS) {
    const m = re.exec(s.trim());
    if (m && m[1].trim()) return { column: m[1].trim().replace(/^\{|\}$/g, ""), op, value: (m[2] ?? "").trim().replace(/^["“「](.*)["”」]$/, "$1") };
  }
  return null;
}

export function parseChart(source: string): ChartQuery {
  const q: ChartQuery = { table: "", type: "bar", x: "", y: [], series: "", where: [], view: "", title: "", limit: CHART_DEFAULT_LIMIT, errors: [] };
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const m = /^([^:：]+)[:：]\s*(.*)$/.exec(line);
    const key = m ? KEYS[m[1].trim().toLowerCase()] : undefined;
    if (!key) {
      if (!q.table) q.table = line;
      else q.errors.push(line);
      continue;
    }
    const v = m![2].trim();
    switch (key) {
      case "table": q.table = v; break;
      case "view": q.view = v; break;
      case "title": q.title = v.slice(0, 200); break;
      case "x": q.x = v.replace(/^\{|\}$/g, ""); break;
      case "series": q.series = v.replace(/^\{|\}$/g, ""); break;
      case "type": {
        const t = TYPES[v.toLowerCase()];
        if (t) q.type = t; else q.errors.push(line);
        break;
      }
      case "y": {
        for (const part of v.split(/[,，、;；]/).map((s) => s.trim()).filter(Boolean)) {
          const mt = parseMetric(part);
          if (mt) q.y.push(mt); else q.errors.push(`${m![1].trim()}: ${part}`);
        }
        break;
      }
      case "where": {
        const w = parseWhere(v);
        if (w) q.where.push(w); else q.errors.push(line);
        break;
      }
      case "limit": {
        const n = Number(v.replace(/[^\d]/g, ""));
        if (Number.isFinite(n) && n > 0) q.limit = Math.min(CHART_MAX_LIMIT, Math.trunc(n));
        else q.errors.push(line);
        break;
      }
    }
  }
  if (!q.y.length) q.y = [{ fn: "count" }];
  if (q.y.length > CHART_MAX_METRICS) q.y = q.y.slice(0, CHART_MAX_METRICS);
  return q;
}

const metricText = (m: ChartMetric) => (m.column ? `${m.fn}(${m.column})` : m.fn);

/// 生成 ```chart 块的源码（表格页的「图表」、助理的 table_chart）
export function chartSource(q: Partial<Omit<ChartQuery, "errors">> & { table: string }): string {
  const lines = [q.table];
  if (q.type && q.type !== "bar") lines.push(`type: ${q.type}`);
  if (q.x) lines.push(`x: ${q.x}`);
  if (q.y?.length && !(q.y.length === 1 && q.y[0].fn === "count")) lines.push(`y: ${q.y.map(metricText).join(", ")}`);
  if (q.series) lines.push(`series: ${q.series}`);
  for (const w of q.where ?? []) lines.push(`where: ${w.column} ${OP_TEXT[w.op] ?? "="}${w.op === "empty" || w.op === "not_empty" ? "" : ` ${w.value}`}`);
  if (q.view) lines.push(`view: ${q.view}`);
  if (q.title) lines.push(`title: ${q.title}`);
  if (q.limit && q.limit !== CHART_DEFAULT_LIMIT) lines.push(`limit: ${q.limit}`);
  return ["```chart", ...lines, "```"].join("\n");
}

const OP_TEXT: Partial<Record<FilterOp, string>> = { eq: "=", ne: "≠", gt: ">", gte: ">=", lt: "<", lte: "<=", contains: "包含", not_contains: "不包含", empty: "为空", not_empty: "不为空" };
