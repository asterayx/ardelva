import {useNetworkRevision,type EmbedSource} from "../ui/notes/ViewSource";
import { useEffect, useMemo, useState } from 'react';
import { Tables, tableHost, useTablesVersion } from '../lib/tables';
import { parseView, viewSource, type ViewResultV1 } from '../../src/views/protocol';
import { TableRenderer } from './TableRenderer';
import { ChartView } from './ChartRenderer';
import { errorText, toast } from '../ui/common';
import { t } from '../lib/i18n';

// Fixed renderer registry. Content cannot import a component or choose an endpoint.
const renderers = {
  rows: (data: Extract<ViewResultV1['data'], { kind: 'rows' }>, network = false) => <TableRenderer data={data} network={network} open={href => tableHost.open(href)} />,
  aggregate: (data: Extract<ViewResultV1['data'], { kind: 'aggregate' }>) => <ChartView data={data.chart} />,
};
export function DataView({ source, delay = 0, copy, network }: { source: string; delay?: number; network?: EmbedSource; copy?: (text: string) => void | Promise<void> }) {
  const revision = useNetworkRevision(network);
  const localVersion = useTablesVersion(s => network ? 0 : s.list);
  const version = localVersion + revision;
  const parsed = useMemo(() => { try { return { spec: parseView(source), error: '' }; } catch (e) { return { spec: null, error: t(errorText(e)) }; } }, [source]);
  const [page, setPage] = useState({ source, version, offset: 0 });
  const offset = page.source === source && page.version === version ? page.offset : 0;
  const key = `${source}\n${version}\n${offset}`;
  const [state, setState] = useState<{ key: string; network?: EmbedSource; data?: ViewResultV1; error?: string }>({ key: '' });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!parsed.spec) return;
    let live = true;
    setState({ key, network });
    const timer = setTimeout(() => { (network ? network.load(parsed.spec!, offset) : Tables.view(parsed.spec!, offset)).then(data => { if (live) setState({ key, network, data }); }).catch(e => { if (live) setState({ key, network, error: t(errorText(e)) }); }); }, delay);
    return () => { live = false; clearTimeout(timer); };
  }, [key, parsed, offset, delay, retry, network]);
  const current = state.key === key && state.network === network ? state : null;
  const data = current?.data;
  const error = parsed.error || current?.error;
  const title = parsed.spec?.presentation.title || (data?.data.kind === 'aggregate' ? data.data.chart.title : data?.source.table.name) || t('表格');
  const compact = parsed.spec?.presentation.kind === 'table' && parsed.spec.presentation.density === 'compact';
  return <div className={`todo-query dt-embed data-view${compact ? ' data-view-compact' : ''}`}>
    <div className="todo-query-head"><span>{title}</span><span className="spacer" />
      {copy && parsed.spec && <button onClick={() => { Promise.resolve().then(() => copy(viewSource(parsed.spec!))).then(() => toast(t('已复制'))).catch(e => toast(errorText(e))); }}>{t('复制到笔记')}</button>}
      {data && <button onClick={() => network ? network.open(data.source.table.id) : tableHost.open(`/tables/${encodeURIComponent(data.source.table.id)}${data.source.view ? `?view=${encodeURIComponent(data.source.view.id)}` : ''}`)}>{t('打开表格')}</button>}
    </div>
    {error ? <div className="todo-err" role="alert">{error}{!parsed.error && <button onClick={() => setRetry(x => x + 1)}>{t('重试')}</button>}</div>
      : !data ? <div className="muted">{t('正在载入…')}</div>
      : data.data.kind === 'rows' ? (data.data.rows.length ? renderers.rows(data.data, !!network) : <div className="muted">{t('没有符合条件的行')}</div>) : renderers.aggregate(data.data)}
    {data?.source.revision && <small title={data.source.revision}>{data.source.origin} · {data.source.revision.slice(0,12)} {data.warnings.join(" ")}</small>}
    {data?.page && <div className="data-view-pages">
      <button disabled={!offset} onClick={() => setPage({ source, version, offset: Math.max(0, offset - data.page!.size) })}>{t('上一页')}</button>
      <span>{t('共 {n} 行', { n: data.page.total })}</span>
      <button disabled={!data.page.hasMore} onClick={() => setPage({ source, version, offset: offset + data.page!.size })}>{t('下一页')}</button>
    </div>}
  </div>;
}
