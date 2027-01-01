// Declarative content only: no expressions, imports, URLs or executable renderers.
import { FILTER_OPS, type Column, type FilterGroup, type RowOut, type ViewFilter, type ViewSort, type NumberFormat } from '../tables/types';
export type ChartType = 'bar' | 'line' | 'share';
export type Bucket = 'day' | 'week' | 'month' | 'quarter' | 'year';
export type Metric = { id: string; fn: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'count_distinct'; columnId?: string };
type QueryBase = { filters?: ViewFilter[]; filterGroups?: FilterGroup[]; match?: 'all' | 'any' };
export type RowsQuery = QueryBase & { kind: 'rows'; columns?: string[]; sorts?: ViewSort[]; pageSize?: number };
export type AggregateQuery = QueryBase & { kind: 'aggregate'; groupBy: [{ columnId: string; bucket?: Bucket }]; metrics: Metric[]; seriesColumnId?: string; groupLimit?: number };
type Base = { version: 1; source: { kind: 'table'; tableId: string; viewId?: string } };
export type ViewSpecV1 = Base & (
  { query: RowsQuery; presentation: { kind: 'table'; title?: string; density?: 'normal' | 'compact' } } |
  { query: AggregateQuery; presentation: { kind: 'chart'; chartType: ChartType; title?: string } }
);
/// 聚合视图的展示数据
export interface ChartData {
  type: "bar" | "line" | "share";
  /// 标题（块里写的，或按统计内容生成的）
  title: string;
  /// 横轴是什么：列名（按月时带「（月）」）
  x: string;
  /// 横轴是日期、数字还是类别（日期、数字按顺序排，不按大小）
  xKind: "date" | "number" | "category";
  labels: string[];
  series: { name: string; values: (number | null)[] }[];
  /// 拆分出的几组可以叠起来画（计数、合计按拆分列分组时）
  stacked: boolean;
  /// 数值的显示格式（统计的是数字列的合计、平均等时沿用那一列的格式）
  format: NumberFormat | null;
  /// 参与统计的行数
  rows: number;
  /// 超出 limit 没画出来的组数
  more: number;
}

export type RowsData = { kind: 'rows'; columns: Column[]; rows: RowOut[]; total: number };
export interface ViewResultV1 {
  version: 1;
  source: { revision?:string; origin?:string; table: { id: string; name: string }; view: { id: string; name: string } | null };
  data: RowsData | { kind: 'aggregate'; chart: ChartData };
  page: { offset: number; size: number; total: number; hasMore: boolean } | null;
  dependencies: { tablesSeq: number };
  generatedAt: string;
  warnings: string[];
  markdown: string;
}
export type ViewErrorCode = 'INVALID_SPEC' | 'UNSUPPORTED_VERSION' | 'INVALID_REFERENCE' | 'SOURCE_UNAVAILABLE' | 'QUERY_LIMIT_EXCEEDED';
export const VIEW_MESSAGES: Record<ViewErrorCode, string> = {
  INVALID_SPEC: '视图配置无效，请检查后重试。',
  UNSUPPORTED_VERSION: '当前版本不支持此视图，请更新应用。',
  INVALID_REFERENCE: '视图引用的字段或保存视图已失效。',
  SOURCE_UNAVAILABLE: '无法访问此视图的数据源。',
  QUERY_LIMIT_EXCEEDED: '视图查询超出限制，请减少数据量。',
};
export class ViewError extends Error {
  constructor(public code: ViewErrorCode, public path: string, message: string = VIEW_MESSAGES[code], public status = 400) { super(message); }
}
function invalid(path: string): never { throw new ViewError('INVALID_SPEC', path); }
function obj(v: unknown, keys: string[], path: string): Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return invalid(path);
  for (const k of Object.keys(v)) if (!keys.includes(k)) invalid(`${path}.${k}`);
  return v as Record<string, any>;
}
function str(v: unknown, path: string) { if (typeof v !== 'string' || !v.trim() || v.length > 200) invalid(path); }
function list(v: unknown, path: string, max: number, min = 0): any[] {
  if (!Array.isArray(v) || v.length < min || v.length > max) return invalid(path);
  return v;
}
function integer(v: unknown, path: string, max: number, min = 1) {
  if (!Number.isSafeInteger(v) || (v as number) < min) invalid(path);
  if ((v as number) > max) throw new ViewError('QUERY_LIMIT_EXCEEDED', path);
}
export function parseView(source: string): ViewSpecV1 {
  if (source.length > 32000) throw new ViewError('QUERY_LIMIT_EXCEEDED', '$');
  let value: unknown;
  try { value = JSON.parse(source); } catch { return invalid('$'); }
  return validateView(value);
}
export function validateView(input: unknown): ViewSpecV1 {
  let serialized: string;
  try { serialized = JSON.stringify(input); } catch { return invalid('$'); }
  if (serialized && serialized.length > 32000) throw new ViewError('QUERY_LIMIT_EXCEEDED', '$');
  const v = obj(input, ['version', 'source', 'query', 'presentation'], '$');
  if (v.version !== 1) throw new ViewError('UNSUPPORTED_VERSION', 'version');
  const s = obj(v.source, ['kind', 'tableId', 'viewId'], 'source');
  if (s.kind !== 'table') invalid('source.kind');
  str(s.tableId, 'source.tableId'); if (s.viewId !== undefined) str(s.viewId, 'source.viewId');
  const q = obj(v.query, v.query?.kind === 'rows' ? ['kind', 'filters', 'filterGroups', 'match', 'columns', 'sorts', 'pageSize'] : ['kind', 'filters', 'filterGroups', 'match', 'groupBy', 'metrics', 'seriesColumnId', 'groupLimit'], 'query');
  if (q.match !== undefined && !['all', 'any'].includes(q.match)) invalid('query.match');
  const checkFilter = (f: any, path: string) => {
    obj(f, ['column', 'op', 'value'], path); str(f.column, `${path}.column`);
    if (!FILTER_OPS.includes(f.op)) invalid(`${path}.op`);
    if (!['empty', 'not_empty'].includes(f.op)) {
      if (f.value === undefined || (f.value !== null && !['string', 'number', 'boolean'].includes(typeof f.value) && !Array.isArray(f.value))) invalid(`${path}.value`);
      if (Array.isArray(f.value) && (f.value.length > 100 || f.value.some((x: unknown) => !['string', 'number', 'boolean'].includes(typeof x)))) invalid(`${path}.value`);
      if (typeof f.value === 'number' && !Number.isFinite(f.value)) invalid(`${path}.value`);
      if (f.op === 'in' && !Array.isArray(f.value)) invalid(`${path}.value`);
    }
  };
  if (q.filters !== undefined) for (const f of list(q.filters, 'query.filters', 50)) checkFilter(f, 'query.filters');
  if (q.filterGroups !== undefined) for (const g of list(q.filterGroups, 'query.filterGroups', 10)) {
    obj(g, ['id', 'match', 'filters'], 'query.filterGroups');
    if (g.id !== undefined) str(g.id, 'query.filterGroups.id');
    if (g.match !== undefined && !['all', 'any'].includes(g.match)) invalid('query.filterGroups.match');
    for (const f of list(g.filters, 'query.filterGroups.filters', 50)) checkFilter(f, 'query.filterGroups.filters');
  }
  const p = obj(v.presentation, q.kind === 'rows' ? ['kind', 'title', 'density'] : ['kind', 'title', 'chartType'], 'presentation');
  if (p.title !== undefined) str(p.title, 'presentation.title');
  if (q.kind === 'rows') {
    if (p.kind !== 'table') invalid('presentation.kind');
    if (p.density !== undefined && !['normal', 'compact'].includes(p.density)) invalid('presentation.density');
    if (q.pageSize !== undefined) integer(q.pageSize, 'query.pageSize', 200);
    if (q.columns !== undefined) { const cs = list(q.columns, 'query.columns', 120, 1); cs.forEach(c => str(c, 'query.columns')); if (new Set(cs).size !== cs.length) invalid('query.columns'); }
    if (q.sorts !== undefined) for (const sort of list(q.sorts, 'query.sorts', 120)) {
      obj(sort, ['column', 'desc'], 'sort'); str(sort.column, 'sort.column');
      if (sort.desc !== undefined && typeof sort.desc !== 'boolean') invalid('sort.desc');
    }
  } else if (q.kind === 'aggregate') {
    if (p.kind !== 'chart' || !['bar', 'line', 'share'].includes(p.chartType)) invalid('presentation');
    for (const g of list(q.groupBy, 'query.groupBy', 1, 1)) { obj(g, ['columnId', 'bucket'], 'groupBy'); str(g.columnId, 'groupBy.columnId'); if (g.bucket !== undefined && !['day', 'week', 'month', 'quarter', 'year'].includes(g.bucket)) invalid('groupBy.bucket'); }
    const ms = list(q.metrics, 'query.metrics', 4, 1);
    for (const m of ms) { obj(m, ['id', 'fn', 'columnId'], 'metric'); str(m.id, 'metric.id'); if (!['count', 'sum', 'avg', 'min', 'max', 'count_distinct'].includes(m.fn)) invalid('metric.fn'); if (m.fn !== 'count' || m.columnId !== undefined) str(m.columnId, 'metric.columnId'); }
    if (new Set(ms.map(m => m.id)).size !== ms.length) invalid('query.metrics');
    if (q.seriesColumnId !== undefined) { str(q.seriesColumnId, 'query.seriesColumnId'); if (ms.length !== 1) invalid('query.seriesColumnId'); }
    if (p.chartType === 'share' && (ms.length !== 1 || q.seriesColumnId)) invalid('presentation.chartType');
    if (q.groupLimit !== undefined) integer(q.groupLimit, 'query.groupLimit', 100);
  } else invalid('query.kind');
  // Detach validated config from callers; never retain mutable input objects.
  return JSON.parse(JSON.stringify(v)) as ViewSpecV1;
}
export function pageOffset(page: unknown): number {
  if (page === undefined) return 0;
  const p = obj(page, ['offset'], 'page'); integer(p.offset, 'page.offset', 20000, 0); return p.offset;
}
export function viewSource(spec: ViewSpecV1): string { return '```view\n' + JSON.stringify(validateView(spec), null, 2) + '\n```'; }
export function tableViewSpec(tableId: string, viewId?: string): ViewSpecV1 { return { version: 1, source: { kind: 'table', tableId, ...(viewId ? { viewId } : {}) }, query: { kind: 'rows' }, presentation: { kind: 'table' } }; }
