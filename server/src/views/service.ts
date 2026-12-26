import type { TableReader } from '../tables';
import { FILTER_OPS, type RowOut } from '../tables/types';
import { renderChart } from './chart';
import { ViewError, validateView, pageOffset, type ViewResultV1 } from './protocol';
import { snapshotMarkdown } from './snapshot';

// Readers supply either the authenticated personal store or the request-local
// AuthorizedTable/TeamEngine. Enterprise row/field/dependency permissions are
// applied by that engine before filtering, aggregation and result projection.
export class ViewService {
  constructor(private tables: TableReader, private en = false) {}
  execute(input: unknown, page?: unknown): ViewResultV1 {
    const spec = validateView(input), offset = pageOffset(page);
    const t = this.tables.get(spec.source.tableId);
    if (!t) throw new ViewError('SOURCE_UNAVAILABLE', 'source.tableId', undefined, 404);
    const column = (id: string) => {
      const c = t.columns.find(c => c.id === id);
      if (!c) throw new ViewError('INVALID_REFERENCE', id);
      return c;
    };
    const view = spec.source.viewId ? t.views.find(v => v.id === spec.source.viewId) ?? null : null;
    if (spec.source.viewId && !view) throw new ViewError('INVALID_REFERENCE', 'source.viewId');
    const q = spec.query;
    const viewGroupFilters = (view?.filterGroups ?? []).flatMap(g => g.filters ?? []);
    const localGroupFilters = (q.filterGroups ?? []).flatMap(g => g.filters ?? []);
    for (const f of [...(view?.filters ?? []), ...viewGroupFilters, ...(q.filters ?? []), ...localGroupFilters]) {
      column(f.column); if (!FILTER_OPS.includes(f.op)) throw new ViewError('INVALID_SPEC', 'filters.op');
    }
    const sorts = q.kind === 'rows' ? q.sorts ?? view?.sorts ?? [] : [];
    sorts.forEach(s => column(s.column));
    const eng = this.tables.engine();
    // Independent groups preserve (saved view filters/filterGroups) AND (local filters/filterGroups).
    const local = q.filters ?? [];
    const localGroups = (q.filterGroups ?? []).filter(g => (g.filters ?? []).length > 0);
    const rows = eng.select(t, { filters: view?.filters, filterGroups: view?.filterGroups, match: view?.match, sorts, stable: true })
      .filter(r => {
        if (!local.length && !localGroups.length) return true;
        const clauses: boolean[] = [
          ...local.map(f => eng.matches(t, r, f)),
          ...localGroups.map(g => g.match === 'any'
            ? g.filters.some(f => eng.matches(t, r, f))
            : g.filters.every(f => eng.matches(t, r, f))),
        ];
        return q.match === 'any' ? clauses.some(Boolean) : clauses.every(Boolean);
      });
    const base = { version: 1 as const, source: { table: { id: t.id, name: t.name }, view: view ? { id: view.id, name: view.name } : null }, dependencies: { tablesSeq: this.tables.seq() }, generatedAt: new Date().toISOString(), warnings: [], markdown: '' };
    let result: ViewResultV1;
    if (q.kind === 'rows') {
      const columns = q.columns ? q.columns.map(column) : t.columns.filter(c => !view?.hidden.includes(c.id));
      const size = q.pageSize ?? 20;
      const out = rows.slice(offset, offset + size).map(r => {
        const full = eng.out(t, r);
        const projected: RowOut = { ...full, values: {}, links: {}, errors: {} };
        for (const c of columns) {
          projected.values[c.id] = full.values[c.id] ?? null;
          if (full.links[c.id]) projected.links[c.id] = full.links[c.id];
          if (full.errors?.[c.id]) projected.errors![c.id] = full.errors[c.id];
        }
        return projected;
      });
      result = { ...base, data: { kind: 'rows', columns, rows: out, total: rows.length }, page: { offset, size, total: rows.length, hasMore: offset + size < rows.length } };
    } else {
      if (offset) throw new ViewError('INVALID_SPEC', 'page');
      const g = q.groupBy[0], c = column(g.columnId);
      if (g.bucket && c.type !== 'date') throw new ViewError('INVALID_SPEC', 'query.groupBy.bucket');
      if (q.seriesColumnId) { column(q.seriesColumnId); if (q.seriesColumnId === c.id) throw new ViewError('INVALID_SPEC', 'query.seriesColumnId'); }
      q.metrics.forEach(m => {
        if (m.columnId) {
          const col = column(m.columnId);
          if (['sum', 'avg', 'min', 'max'].includes(m.fn) && !['number', 'formula'].includes(col.type)) throw new ViewError('INVALID_SPEC', 'query.metrics.columnId');
        }
      });
      const chart = renderChart(this.tables, t, spec as Parameters<typeof renderChart>[2], rows.map(r => r.id), this.en);
      result = { ...base, data: { kind: 'aggregate', chart }, page: null };
    }
    result.markdown = snapshotMarkdown(result, spec.presentation.title);
    return result;
  }
}
