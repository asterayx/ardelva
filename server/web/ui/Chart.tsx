// 图表：画 ```chart 块（src/tables/chart.ts）算好的数据。笔记、对话、表格页的「图表」都用它。
// 形式按数据的用途选：类别比大小 → 横向条形（名字放得下）；日期、数字横轴 → 竖向柱子或折线；占比 → 一条分段的占比条。
// 颜色按固定顺序分给各组（不循环、不按大小重排），「其他」用灰色；悬停显示这一处所有组的数值；随时可以切到数据表。
import { useContext, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {useNetworkRevision} from "./notes/TableEmbed";
import { BarChart3, Copy, Table2 } from "lucide-react";
import { Tables, tableHost, useTablesVersion, type ChartResult, type TableMeta, type TableView } from "../lib/tables";
import { chartSource, type ChartMetric, type ChartType } from "../../src/tables/chart";
import { formatNumber } from "../../src/tables/engine";
import { Modal, errorText, toast } from "./common";
import { MarkdownHost } from "../markdown/Markdown";
import { locale, t } from "../lib/i18n";

const SLOTS = 8;
const OTHER = new Set(["其他", "Other"]);
const colorOf = (name: string, i: number) => (OTHER.has(name) ? "var(--chart-other)" : `var(--chart-${(i % SLOTS) + 1})`);

/// 完整的数值（提示框、数据表）
function fullValue(v: number | null, r: ChartResult): string {
  if (v === null) return "—";
  const f = r.format;
  if (f) return formatNumber(v, f.decimals == null && f.style !== "percent" ? { ...f, decimals: Number.isInteger(v) ? 0 : Math.min(2, f.decimals ?? 2) } : f);
  return (Math.round(v * 100) / 100).toLocaleString(locale);
}

/// 坐标轴上的数值：大数缩写
function axisValue(v: number, r: ChartResult): string {
  const f = r.format;
  if (f?.style === "percent") return `${Math.round(v * 1000) / 10}%`;
  const s = Math.abs(v) >= 10000 ? new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(v) : (Math.round(v * 100) / 100).toLocaleString(locale);
  return f?.style === "currency" ? `${f.symbol || "¥"}${s}` : s;
}

function niceTicks(min: number, max: number, count = 4): number[] {
  if (max === min) max = min + 1;
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const out: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v / step) * step);
  return out;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/// 画好的图（不含取数）
export function ChartView({ data }: { data: ChartResult }) {
  const [showTable, setShowTable] = useState(false);
  const empty = !data.labels.length || !data.series.length;
  const horizontal = data.type === "bar" && data.xKind === "category";
  return (
    <div className="chart">
      {data.series.length > 1 && data.type !== "share" && (
        <div className="chart-legend">
          {data.series.map((s, i) => <span key={s.name}><i style={{ background: colorOf(s.name, i) }} />{s.name}</span>)}
        </div>
      )}
      {empty ? <div className="chart-empty">{t("没有符合条件的行")}</div>
        : showTable ? <ChartTable data={data} />
        : data.type === "share" ? <ShareBar data={data} />
        : horizontal ? <HBars data={data} />
        : <XYChart data={data} />}
      <div className="chart-foot">
        <span>{data.x}{data.rows ? ` · ${t("{n} 行参与统计", { n: data.rows })}` : ""}{data.more ? ` · ${t("还有 {n} 组没显示", { n: data.more })}` : ""}</span>
        {!empty && <button className="chart-link" onClick={() => setShowTable((v) => !v)}>{showTable ? <><BarChart3 size={12} />{t("看图")}</> : <><Table2 size={12} />{t("看数据")}</>}</button>}
      </div>
      {data.errors.length > 0 && <div className="todo-query-err">{data.errors.map((e) => <div key={e}>{e}</div>)}</div>}
    </div>
  );
}

function ChartTable({ data }: { data: ChartResult }) {
  return (
    <div className="chart-table md-table">
      <table>
        <thead><tr><th>{data.x}</th>{data.series.map((s) => <th key={s.name} className="num">{s.name}</th>)}</tr></thead>
        <tbody>{data.labels.map((l, i) => <tr key={l}><td>{l}</td>{data.series.map((s) => <td key={s.name} className="num">{fullValue(s.values[i], data)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/// 提示框：这一处每一组的数值（数值在前）
function Tip({ data, i, x, y, width }: { data: ChartResult; i: number; x: number; y: number; width: number }) {
  const left = Math.min(Math.max(8, x + 12), Math.max(8, width - 200));
  return (
    <div className="chart-tip" style={{ left, top: y }}>
      <div className="chart-tip-head">{data.labels[i]}</div>
      {data.series.map((s, k) => (
        <div key={s.name} className="chart-tip-row"><i style={{ background: colorOf(s.name, k) }} /><b>{fullValue(s.values[i], data)}</b><span>{s.name}</span></div>
      ))}
    </div>
  );
}

/// 类别比大小：横向条形，名字在左、数值在右
function HBars({ data }: { data: ChartResult }) {
  const stacked = data.stacked && data.series.length > 1;
  const totals = data.labels.map((_, i) => data.series.reduce((a, s) => a + Math.max(0, s.values[i] ?? 0), 0));
  const max = Math.max(1e-9, ...(stacked ? totals : data.series.flatMap((s) => s.values.map((v) => v ?? 0))));
  return (
    <div className="chart-hbars" role="list">
      {data.labels.map((l, i) => (
        <div key={l} className="chart-hrow" role="listitem" tabIndex={0}
          title={data.series.map((s) => `${s.name}: ${fullValue(s.values[i], data)}`).join("\n")}>
          <span className="chart-hlabel">{l}</span>
          <span className="chart-htrack">
            {stacked ? (
              <span className="chart-hstack" style={{ width: `${(totals[i] / max) * 100}%` }}>
                {data.series.map((s, k) => (s.values[i] ?? 0) > 0 && <i key={s.name} style={{ flexGrow: s.values[i] ?? 0, background: colorOf(s.name, k) }} />)}
              </span>
            ) : data.series.map((s, k) => (
              <i key={s.name} className={`chart-hbar ${data.series.length > 1 ? "thin" : ""}`} style={{ width: `${(Math.max(0, s.values[i] ?? 0) / max) * 100}%`, background: colorOf(s.name, k) }} />
            ))}
          </span>
          <span className="chart-hvalue">{stacked ? fullValue(totals[i], data) : data.series.length === 1 ? fullValue(data.series[0].values[i], data) : ""}</span>
        </div>
      ))}
    </div>
  );
}

/// 占比：一条分段的占比条，下面列出每部分的数值和占比
function ShareBar({ data }: { data: ChartResult }) {
  const vals = data.series[0].values.map((v) => Math.max(0, v ?? 0));
  const sum = vals.reduce((a, b) => a + b, 0) || 1;
  const pct = (v: number) => `${Math.round((v / sum) * 1000) / 10}%`;
  return (
    <div className="chart-share">
      <div className="chart-share-bar">
        {data.labels.map((l, i) => vals[i] > 0 && (
          <span key={l} tabIndex={0} style={{ flexGrow: vals[i], background: colorOf(l, i) }} title={`${l}: ${fullValue(vals[i], data)} (${pct(vals[i])})`}>
            {vals[i] / sum >= 0.08 && <em>{pct(vals[i])}</em>}
          </span>
        ))}
      </div>
      <div className="chart-share-list">
        {data.labels.map((l, i) => (
          <div key={l}><i style={{ background: colorOf(l, i) }} /><span>{l}</span><b>{fullValue(vals[i], data)}</b><small>{pct(vals[i])}</small></div>
        ))}
      </div>
    </div>
  );
}

/// 日期、数字横轴：竖向柱子（bar）或折线（line）
function XYChart({ data }: { data: ChartResult }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 220, top = 10, bottom = 26;
  const stacked = data.type === "bar" && data.stacked && data.series.length > 1;
  const n = data.labels.length;
  const values = useMemo(() => {
    if (!stacked) return data.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
    return data.labels.map((_, i) => data.series.reduce((a, s) => a + Math.max(0, s.values[i] ?? 0), 0));
  }, [data, stacked]);
  const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values));
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const left = Math.min(80, 12 + Math.max(...ticks.map((v) => axisValue(v, data).length)) * 7);
  const right = 12;
  const plotW = Math.max(40, width - left - right), plotH = H - top - bottom;
  const yOf = (v: number) => top + plotH - ((v - lo) / (hi - lo || 1)) * plotH;
  const band = plotW / Math.max(1, n);
  const xOf = (i: number) => left + band * i + band / 2;
  // 横轴文字放不下时隔几个显示一个
  const labelW = Math.max(...data.labels.map((l) => l.length)) * 7 + 10;
  const every = Math.max(1, Math.ceil(labelW / band));
  const move = (e: ReactPointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.floor((e.clientX - box.left) / band);
    setHover(i >= 0 && i < n ? i : null);
  };
  const bars = data.type === "bar";
  const groups = stacked ? 1 : data.series.length;
  const barW = Math.max(2, Math.min(24, (band * 0.72) / groups - (groups > 1 ? 2 : 0)));
  const colPath = (x: number, y0: number, y1: number, w: number, round: boolean) => {
    const h = Math.abs(y1 - y0);
    if (h < 0.5) return "";
    const r = round ? Math.min(4, w / 2, h) : 0;
    const yt = Math.min(y0, y1), yb = Math.max(y0, y1);
    return `M${x},${yb} V${yt + r} Q${x},${yt} ${x + r},${yt} H${x + w - r} Q${x + w},${yt} ${x + w},${yt + r} V${yb} Z`;
  };
  return (
    <div className="chart-xy" ref={ref}>
      {width > 0 && (
        <svg width={width} height={H} role="img" aria-label={data.title}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={left} x2={width - right} y1={yOf(v)} y2={yOf(v)} className={v === 0 ? "chart-base" : "chart-grid"} />
              <text x={left - 6} y={yOf(v)} className="chart-axis" textAnchor="end" dominantBaseline="middle">{axisValue(v, data)}</text>
            </g>
          ))}
          {data.labels.map((l, i) => i % every === 0 && (
            <text key={l} x={xOf(i)} y={H - 8} className="chart-axis" textAnchor="middle">{l}</text>
          ))}
          {hover !== null && !bars && <line x1={xOf(hover)} x2={xOf(hover)} y1={top} y2={top + plotH} className="chart-cross" />}
          {hover !== null && bars && <rect x={left + band * hover} y={top} width={band} height={plotH} className="chart-hover-band" />}
          {bars && (stacked
            ? data.labels.map((_, i) => {
              let acc = 0;
              const segs = data.series.map((s, k) => {
                const v = Math.max(0, s.values[i] ?? 0);
                const y0 = yOf(acc), y1 = yOf(acc + v);
                acc += v;
                const last = data.series.slice(k + 1).every((x) => !(x.values[i] ?? 0));
                // 段与段之间留 2px 底色缝
                return v > 0 ? <path key={s.name} d={colPath(xOf(i) - barW / 2, y0 - (k > 0 ? 1 : 0), y1 + (last ? 0 : 1), barW, last)} fill={colorOf(s.name, k)} /> : null;
              });
              return <g key={i}>{segs}</g>;
            })
            : data.series.map((s, k) => (
              <g key={s.name} fill={colorOf(s.name, k)}>
                {s.values.map((v, i) => v === null ? null : (
                  <path key={i} d={colPath(xOf(i) - (groups * barW + (groups - 1) * 2) / 2 + k * (barW + 2), yOf(0), yOf(v), barW, true)} />
                ))}
              </g>
            )))}
          {!bars && data.series.map((s, k) => {
            const pts = s.values.map((v, i) => (v === null ? null : [xOf(i), yOf(v)] as const));
            const d = pts.reduce((acc, p, i) => (p ? `${acc}${acc && pts[i - 1] ? "L" : "M"}${p[0]},${p[1]}` : acc), "");
            return (
              <g key={s.name}>
                <path d={d} fill="none" stroke={colorOf(s.name, k)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                {pts.map((p, i) => p && (n <= 24 || hover === i) && (
                  <circle key={i} cx={p[0]} cy={p[1]} r={hover === i ? 5 : 4} fill={colorOf(s.name, k)} className="chart-dot" />
                ))}
              </g>
            );
          })}
          <rect x={left} y={top} width={plotW} height={plotH} fill="transparent" onPointerMove={move} onPointerLeave={() => setHover(null)} />
        </svg>
      )}
      {hover !== null && <Tip data={data} i={hover} x={xOf(hover)} y={top} width={width} />}
    </div>
  );
}

/// ```chart 块：向服务器要数据再画（表格有变化时重新取）。对话里流式输出时等代码稳定一会儿再取
export function ChartBlock({ source, delay = 0, copy = false,network }: { network?:import("./notes/TableEmbed").EmbedSource; source: string; delay?: number; copy?: boolean }) {
  const revision=useNetworkRevision(network);
  const version = useTablesVersion((s) => network?0:s.list);
  const [data, setData] = useState<ChartResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if(network)setData(null);
    const h = setTimeout(() => {
      (network?network.chart(source):Tables.chart(source))
        .then((r) => { if (live) { setData(r); setError(null); } })
        .catch((e) => { if (live) setError(errorText(e)); });
    }, delay);
    return () => { live = false; clearTimeout(h); };
  }, [source, version, delay,network,revision]);
  const href = data?.table ? `/tables/${data.table.id}${data.view ? `?view=${encodeURIComponent(data.view.id)}` : ""}` : "/tables";
  // App 的阅读页里剪贴板由 App 写（网页里没有权限）
  const host = useContext(MarkdownHost);
  const block = `\`\`\`chart\n${source.trim()}\n\`\`\``;
  const copyBlock = () => {
    if (host?.copy) { host.copy(block); toast(t("已复制，粘贴到笔记里就会显示这张图")); return; }
    navigator.clipboard.writeText(block).then(() => toast(t("已复制，粘贴到笔记里就会显示这张图"))).catch((e) => toast(errorText(e)));
  };
  return (
    <div className="todo-query chart-block">
      <div className="todo-query-head">
        <BarChart3 size={13} /><span className="chart-title">{data?.title || t("图表")}</span>
        {data?.table && <small>{data.table.name}{data.view ? ` · ${data.view.name}` : ""}</small>}
        <span className="spacer" />
        {copy && <button className="chart-link" title={t("复制这个图表块，粘贴到笔记里就会显示这张图")} onClick={copyBlock}><Copy size={12} />{t("复制到笔记")}</button>}
        {data?.table && <button className="chart-link chart-open" onClick={() => network?network.open(data.table!.id):tableHost.open(href)}>{t("打开表格")}</button>}
      </div>
      {error ? <div className="todo-query-err">{error}</div> : data ? <ChartView data={data} /> : <div className="chart-empty">{t("正在载入…")}</div>}
    </div>
  );
}

const BUCKETS = ["day", "week", "month", "quarter", "year"] as const;
const bucketName = (b: string) => ({ day: t("按天"), week: t("按周"), month: t("按月"), quarter: t("按季度"), year: t("按年") } as Record<string, string>)[b] ?? b;
const FN_NAMES: Record<string, () => string> = { sum: () => t("合计"), avg: () => t("平均"), min: () => t("最小"), max: () => t("最大") };

/// 表格页的「图表」：选图的样子和统计什么，看着预览调整；复制成 ```chart 块放进笔记
export function ChartDialog({ table, view, onClose }: { table: TableMeta; view: TableView | null; onClose: () => void }) {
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
  const isDate = xc?.type === "date";
  const isDefaultView = !view || view.id === table.views[0]?.id;
  const src = chartSource({
    table: table.name, type, x: isDate ? `${x}:${bucket}` : x,
    y: fn === "count" || !yCol ? [{ fn: "count" }] : [{ fn: fn as ChartMetric["fn"], column: yCol }],
    series: type === "share" || series === x ? "" : series, view: isDefaultView ? "" : view!.name,
  });
  const body = src.replace(/^```chart\n|\n```$/g, "");
  const copy = () => navigator.clipboard.writeText(src).then(() => toast(t("已复制，粘贴到笔记里就会显示这张图"))).catch((e) => toast(errorText(e)));
  return (
    <Modal title={t("图表")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("关闭")}</button>
      <button className="btn primary" onClick={copy}><Copy size={15} />{t("复制到笔记")}</button>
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
      <ChartBlock source={body} />
      <p className="hint">{t("复制后粘贴到笔记里，图会跟着表格的数据更新。也可以在助理面板里说「画个图……」。")}</p>
    </Modal>
  );
}

