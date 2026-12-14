import type { TablesService } from '../../../src/tables';
import { viewSource, tableViewSpec, type ViewSpecV1 } from '../../../src/views/protocol';

// Only called by tests/demo tooling. Real ids come from the created table.
export function createViewDemo(svc: TablesService) {
  const table = svc.createTable({ name: '销售演示', columns: [
    { name: '订单', type: 'text' }, { name: '金额', type: 'number', format: { style: 'currency', symbol: '¥' } },
    { name: '日期', type: 'date' }, { name: '状态', type: 'select' },
  ] });
  svc.insertRows(table.id, [
    { 订单: 'A001', 金额: 120, 日期: '2026-11-01', 状态: '已付' },
    { 订单: 'A002', 金额: 80, 日期: '2026-11-20', 状态: '未付' },
    { 订单: 'A003', 金额: 300, 日期: '2026-12-01', 状态: '已付' },
  ]);
  const paid = { id: 'paid', name: '已付订单', filters: [{ column: table.columns[3].id, op: 'eq' as const, value: '已付' }], sorts: [], hidden: [] };
  svc.updateTable(table.id, { views: [paid] });
  const rows = tableViewSpec(table.id, paid.id);
  const chart: ViewSpecV1 = { version: 1, source: rows.source, query: { kind: 'aggregate', groupBy: [{ columnId: table.columns[2].id, bucket: 'month' }], metrics: [{ id: 'sales', fn: 'sum', columnId: table.columns[1].id }] }, presentation: { kind: 'chart', chartType: 'bar', title: '每月已付金额' } };
  return { table, rows, chart, markdown: '# 销售演示\n\n## 已付订单\n\n' + viewSource(rows) + '\n\n## 每月统计\n\n' + viewSource(chart) };
}
