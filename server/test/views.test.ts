import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeSql } from './memory-helpers';
import { TablesService } from '../src/tables';
import { tableViewSpec, viewSource, validateView, ViewError } from '../src/views/protocol';
import { expandViewBlocks } from '../src/views/export';
import { printableMarkdown } from '../src/notes/print';
import { sameFingerprint } from '../src/notes/pdfexports';

function setup() {
  const s = new TablesService({ sql: fakeSql(), changed() {}, timeZone: () => 'Asia/Shanghai', note: () => null, findNote: () => null, searchNotes: () => [] }); s.init();
  const t = s.createTable({ name: 'Demo orders', columns: [{ name: 'Order', type: 'text' }, { name: 'Amount', type: 'number' }, { name: 'Group', type: 'text' }] });
  return { s, t };
}
test('aggregate uses all filtered rows before limiting groups; OR saved view remains grouped', () => {
  const { s, t } = setup(); const [name, amount, group] = t.columns.map(c => c.id);
  s.insertRows(t.id, Array.from({ length: 50 }, (_, i) => ({ Order: String(i), Amount: i + 1, Group: i % 2 ? 'A' : 'B' })));
  s.updateTable(t.id, { views: [{ id: 'v', name: 'v', hidden: [], sorts: [], match: 'any', filters: [{ column: amount, op: 'gt', value: 40 }, { column: group, op: 'eq', value: 'A' }] }] });
  const spec = { version: 1, source: { kind: 'table', tableId: t.id, viewId: 'v' }, query: { kind: 'aggregate', groupBy: [{ columnId: group }], metrics: [{ id: 'sum', fn: 'sum', columnId: amount }], filters: [{ column: amount, op: 'lte', value: 10 }], groupLimit: 1 }, presentation: { kind: 'chart', chartType: 'bar' } };
  const r = s.view(spec); assert.equal(r.data.kind, 'aggregate');
  if (r.data.kind === 'aggregate') { assert.deepEqual(r.data.chart.series[0].values, [30]); assert.equal(r.data.chart.rows, 5); }
  const full = s.view({ ...spec, source: { kind: 'table', tableId: t.id }, query: { ...spec.query, filters: [] } });
  if (full.data.kind === 'aggregate') { assert.equal(full.data.chart.rows, 50); assert.equal(full.data.chart.more, 1); assert.deepEqual(full.data.chart.series[0].values, [650]); }
});
test('export resolves views in nested notes, escapes cells, preserves outer code fences and failures', async () => {
  const { s, t } = setup();
  s.insertRows(t.id, [{ Order: '![secret](https://example.com/leak)|<b>x</b>', Amount: 42, Group: 'A' }]);
  const spec = tableViewSpec(t.id); const block = viewSource(spec);
  let calls = 0;
  const view = async (v: typeof spec) => { calls++; return s.view(v); };
  const output = await printableMarkdown('![[Child]]', 'Parent.md', { paths: ['Child.md'], read: async () => block, image: async () => null, today: '2026-12-14', view });
  assert.equal(calls, 1); assert.match(output, /42/); assert.doesNotMatch(output, /```view/);
  assert.match(output, /\\!\\\[secret/); assert.doesNotMatch(output, /<b>/);
  const wrapped = '````markdown\n' + block + '\n````';
  assert.equal(await expandViewBlocks(wrapped, view), wrapped); assert.equal(calls, 1);
  const unfinished = '```view\n{}'; assert.equal(await expandViewBlocks(unfinished, view), unfinished);
  assert.match(await expandViewBlocks(block), /无法访问/);
  assert.match(await expandViewBlocks('```view\n{"version":2}\n```', view), /不支持/);
  const fp = { note: 'n', deps: {}, brand: 'b', today: '2026-12-14', viewVersion: String(s.seq()) };
  s.insertRows(t.id, [{ Order: 'next', Amount: 1 }]);
  assert.equal(sameFingerprint(fp, { ...fp, viewVersion: String(s.seq()) }), false);
});
test('strict protocol rejects executable or oversized configuration and invalid page', () => {
  const { s, t } = setup(), base = tableViewSpec(t.id);
  for (const query of [{ kind: 'rows', sql: 'select *' }, { kind: 'rows', filters: [{ column: 'x', op: 'in', value: 'A' }] }, { kind: 'rows', sorts: [{ column: 'x', desc: 'true' }] }]) assert.throws(() => validateView({ ...base, query }), ViewError);
  assert.throws(() => s.view(base, { offset: -1 }), ViewError);
  assert.throws(() => s.view(base, { offset: 0, tenant: 'other' }), ViewError);
  assert.throws(() => validateView({ ...base, presentation: { kind: 'table', component: 'https://example.com' } }), ViewError);
});

test('demo document is executable through the same service and export resolver', async () => {
  const { createViewDemo } = await import('./fixtures/views/demo');
  const { s } = setup(); const demo = createViewDemo(s);
  assert.equal(s.view(demo.rows).page?.total, 2);
  const chart = s.view(demo.chart);
  if (chart.data.kind !== 'aggregate') throw Error();
  assert.deepEqual(chart.data.chart.series[0].values, [120, 300]);
  const exported = await expandViewBlocks(demo.markdown, async spec => s.view(spec));
  assert.doesNotMatch(exported, /```view/);
  assert.match(exported, /A001/); assert.doesNotMatch(exported, /A002/); assert.match(exported, /300/);
});

test('request-scoped readers keep enterprise row/field and source boundaries', async () => {
  const { TableReader } = await import('../src/tables');
  const { Engine } = await import('../src/tables/engine');
  const { s, t } = setup();
  const [name, amount] = t.columns.map(c => c.id);
  s.insertRows(t.id, [{ Order: 'visible', Amount: 3 }, { Order: 'private', Amount: 900 }]);
  const visible = { ...t, columns: t.columns.slice(0, 2) };
  const engine = new Engine({ table: id => id === t.id ? visible : null, rows: id => id === t.id ? s.rowsOf(t.id).filter(r => r.values[name] === 'visible') : [], note: () => null, today: '2026-12-14', now: '2026-12-14 12:00' });
  class ScopedReader extends TableReader {
    find(id: string) { return id === t.id ? visible : null; }
    need(id: string) { const t = this.find(id); if (!t) throw Error('denied'); return t; }
    engine() { return engine; }
    protected language() { return 'en'; }
  }
  const reader = new ScopedReader();
  const rows = reader.view(tableViewSpec(t.id));
  assert.equal(rows.page?.total, 1);
  // \b：时间戳（mtime 等）里碰巧连着 900 不算泄漏，单独的金额 900 才算
  assert.doesNotMatch(JSON.stringify(rows), /private|\b900\b/);
  assert.throws(() => reader.view(tableViewSpec('another-room')), ViewError);
  assert.throws(() => reader.view({ ...tableViewSpec(t.id), query: { kind: 'rows', columns: [t.columns[2].id] } }), ViewError);
  const chart = reader.view({ version: 1, source: { kind: 'table', tableId: t.id }, query: { kind: 'aggregate', groupBy: [{ columnId: name }], metrics: [{ id: 'sum', fn: 'sum', columnId: amount }] }, presentation: { kind: 'chart', chartType: 'bar' } });
  assert.equal(chart.data.kind, 'aggregate');
  if (chart.data.kind === 'aggregate') assert.deepEqual(chart.data.chart.series[0].values, [3]);
});
