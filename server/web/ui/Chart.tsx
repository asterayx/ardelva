import { useState } from 'react';
import { Copy, Plus } from 'lucide-react';
import type { DashboardChart, TableMeta, TableView } from '../lib/tables';
import { type ChartType, type Bucket, type Metric, type ViewSpecV1 } from '../../src/views/protocol';
import { DataView } from '../views/DataView';
import { Modal, errorText, toast } from './common';
import { t } from '../lib/i18n';
const BUCKETS = ["day", "week", "month", "quarter", "year"] as const;
const bucketName = (b: string) => ({ day: t("按天"), week: t("按周"), month: t("按月"), quarter: t("按季度"), year: t("按年") } as Record<string, string>)[b] ?? b;
const FN_NAMES: Record<string, () => string> = { sum: () => t("合计"), avg: () => t("平均"), min: () => t("最小"), max: () => t("最大") };

/// 表格页的「图表」：选图的样子和统计什么，看着预览调整；可添加到仪表盘，或复制成 ```view 块放进笔记
export function ChartDialog({ table, view, onClose, onAddToDashboard }: {
  table: TableMeta; view: TableView | null; onClose: () => void;
  onAddToDashboard?: (chart: DashboardChart) => void;
}) {
  const cols = table.columns;
  const dateCol = cols.find((c) => c.type === "date");
  const numCols = cols.filter((c) => c.type === "number" || c.type === "formula");
  const groupable = cols;
  const firstCat = cols.find((c) => c.type === "select" || c.type === "multi" || c.type === "relation" || c.type === "checkbox");
  const [type, setType] = useState<ChartType>(dateCol ? "line" : "bar");
  const [x, setX] = useState(dateCol?.name ?? firstCat?.name ?? cols[0]?.name ?? "");
  const [bucket, setBucket] = useState("month");
  const [fn, setFn] = useState(numCols.length ? "sum" : "count");
  const [yCol, setYCol] = useState(numCols[0]?.name ?? "");
  const [series, setSeries] = useState("");
  const xc = cols.find((c) => c.name === x);
  const yc = cols.find((c) => c.name === yCol);
  const sc = cols.find((c) => c.name === series);
  const isDate = xc?.type === "date";
  const isDefaultView = !view || view.id === table.views[0]?.id;
  const spec: ViewSpecV1 = {
    version: 1, source: { kind: 'table', tableId: table.id, ...(view ? { viewId: view.id } : {}) },
    query: { kind: 'aggregate', groupBy: [{ columnId: xc?.id ?? '', ...(isDate ? { bucket: bucket as Bucket } : {}) }],
      metrics: [{ id: 'value', fn: fn as Metric['fn'], ...(fn !== 'count' ? { columnId: yc?.id ?? '' } : {}) }],
      ...(type !== 'share' && sc && series !== x ? { seriesColumnId: sc.id } : {}) },
    presentation: { kind: 'chart', chartType: type },
  };
  const body = JSON.stringify(spec);
  const src = '```view\n' + JSON.stringify(spec, null, 2) + '\n```';
  const copy = () => navigator.clipboard.writeText(src).then(() => toast(t("已复制，粘贴到笔记里就会显示这张图"))).catch((e) => toast(errorText(e)));
  const saveToDash = () => {
    if (!onAddToDashboard || !xc) return;
    onAddToDashboard({
      id: "ch" + Math.random().toString(36).slice(2, 8),
      title: fn === "count" ? xc.name : `${xc.name} · ${yc?.name ?? ""}`,
      chartType: type,
      groupBy: xc.id,
      ...(isDate ? { bucket: bucket as Bucket } : {}),
      fn: fn as DashboardChart["fn"],
      ...(fn !== "count" && yc ? { metricCol: yc.id } : {}),
      ...(type !== "share" && sc && sc.id !== xc.id ? { seriesCol: sc.id } : {}),
    });
    onClose();
  };
  return (
    <Modal title={t("图表")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("关闭")}</button>
      <button className="btn" onClick={copy}><Copy size={15} />{t("复制到笔记")}</button>
      {onAddToDashboard && <button className="btn primary" disabled={!xc} onClick={saveToDash}><Plus size={15} />{t("添加到仪表盘")}</button>}
    </>}>
      <div className="chart-form">
        <div className="seg" role="radiogroup" aria-label={t("图的样子")}>
          {(["bar", "line", "share"] as ChartType[]).map((k) => (
            <button key={k} role="radio" aria-checked={type === k} className={type === k ? "on" : ""} onClick={() => setType(k)}>{{ bar: t("柱状图"), line: t("折线图"), share: t("占比") }[k]}</button>
          ))}
        </div>
        <label className="field"><span>{t("按什么分组")}</span>
          <span className="chart-form-row">
            <select className="select" value={x} onChange={(e) => setX(e.target.value)}>{groupable.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}</select>
            {isDate && <select className="select" value={bucket} onChange={(e) => setBucket(e.target.value)}>{BUCKETS.map((b) => <option key={b} value={b}>{bucketName(b)}</option>)}</select>}
          </span>
        </label>
        <label className="field"><span>{t("统计什么")}</span>
          <span className="chart-form-row">
            <select className="select" value={fn} onChange={(e) => setFn(e.target.value)}>
              <option value="count">{t("行数")}</option>
              {numCols.length > 0 && Object.keys(FN_NAMES).map((k) => <option key={k} value={k}>{FN_NAMES[k]()}</option>)}
            </select>
            {fn !== "count" && <select className="select" value={yCol} onChange={(e) => setYCol(e.target.value)}>{numCols.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}</select>}
          </span>
        </label>
        {type !== "share" && (
          <label className="field"><span>{t("再按这一列拆开（可选）")}</span>
            <select className="select" value={series === x ? "" : series} onChange={(e) => setSeries(e.target.value)}>
              <option value="">{t("不拆")}</option>
              {cols.filter((c) => c.name !== x && (c.type === "select" || c.type === "multi" || c.type === "checkbox" || c.type === "relation" || c.type === "text")).map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
            </select>
          </label>
        )}
      </div>
      {!isDefaultView && <p className="hint">{t("只统计视图「{name}」里的行", { name: view!.name })}</p>}
      <DataView source={body} />
      <p className="hint">{t("复制后粘贴到笔记里，图会跟着表格的数据更新。也可以在助理面板里说「画个图……」。")}</p>
    </Modal>
  );
}

