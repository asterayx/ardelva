import type { ViewResultV1 } from './protocol';
import { formatNumber } from '../tables/engine';
// Escape content as text: table cells must not become images, HTML or links on export.
const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_{}\[\]()!|#~]/g, '\\$&').replace(/\r?\n/g, ' ');
export function snapshotMarkdown(r: ViewResultV1, title?: string): string {
  const d = r.data;
  const lines = [`**${esc(title ?? (d.kind === 'aggregate' ? d.chart.title : r.source.table.name))}**`, '', `> ${r.generatedAt}`, ''];
  if (d.kind === 'rows') {
    if (d.columns.length) {
      lines.push(`| ${d.columns.map(c => esc(c.name)).join(' | ')} |`, `| ${d.columns.map(() => '---').join(' | ')} |`);
      for (const row of d.rows) lines.push(`| ${d.columns.map(c => {
        const value = row.errors?.[c.id] ?? (c.type === 'relation' ? (row.links[c.id] ?? []).map(l => l.title).join(', ') : row.values[c.id]);
        return esc(typeof value === 'number' ? formatNumber(value, c.format) : Array.isArray(value) ? value.join(', ') : value);
      }).join(' | ')} |`);
    }
    lines.push('', `> ${d.rows.length} / ${d.total}`);
  } else {
    const c = d.chart;
    lines.push(`| ${esc(c.x)} | ${c.series.map(s => esc(s.name)).join(' | ')} |`, `| --- | ${c.series.map(() => '---').join(' | ')} |`);
    c.labels.forEach((l, i) => lines.push(`| ${esc(l)} | ${c.series.map(s => esc(s.values[i] === null ? '' : formatNumber(s.values[i]!, c.format ?? undefined))).join(' | ')} |`));
    lines.push('', `> ${c.labels.length} / ${c.labels.length + c.more}`);
  }
  return lines.join('\n');
}
