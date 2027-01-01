// Shared multi-view renderers for Ardelva tables: Board (Kanban), Calendar, Cards (Gallery),
// Stats (Dashboard), and rule-based Conditional Formatting editor.
import { useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, Calendar as CalIcon, ChevronLeft, ChevronRight, Plus, Trash2, X } from "lucide-react";
import { formatNumber } from "../../src/tables/engine";
import { COND_COLORS, Tables, useTablesVersion, type Column, type ColumnSummaryValue, type CondColor, type CondFormatRule, type DashboardChart, type FilterOp, type RowOut, type SummaryFn, type TableMeta, type TableView } from "../lib/tables";
import type { ViewResultV1 } from "../../src/views/protocol";
import { CellView } from "./TableCells";
import { ChartView } from "../views/ChartRenderer";
import { DataView } from "../views/DataView";
import { Modal, errorText } from "./common";
import { t, lang } from "../lib/i18n";
import {
  applyCalendarDate,
  buildCalendarMonth,
  dashboardChartToViewSpec,
  type DashboardViewSpec,
  evalCondFormats,
  groupTableRows,
  localTodayIso,
  shiftYearMonth,
} from "./tableViewHelpers";

function PartialBanner({ loaded, total, more, paging, onLoadMore }: {
  loaded: number; total?: number; more?: boolean; paging?: boolean; onLoadMore?: () => void;
}) {
  if (!more || total === undefined || loaded >= total) return null;
  return (
    <div className="dt-alt-partial">
      <span>{t("已载入 {loaded} / {total} 条", { loaded, total })}</span>
      {onLoadMore && (
        <button type="button" className="btn sm ghost" disabled={paging} onClick={onLoadMore}>
          {paging ? t("正在载入…") : t("加载更多")}
        </button>
      )}
    </div>
  );
}

const titleOf = (row: RowOut, columns: Column[]) => {
  const c0 = columns[0];
  if (!c0) return "—";
  const v = row.values[c0.id];
  if (v === null || v === undefined || v === "") return t("（未命名）");
  if (typeof v === "number") return formatNumber(v, c0.format);
  if (Array.isArray(v)) return v.join(", ");
  return String(v);
};

// MARK: 看板视图（Board / Kanban）

export function BoardView({
  table,
  view,
  columns,
  rows,
  total,
  more,
  paging,
  onLoadMore,
  onSave,
  onOpenRow,
  onAddRowWith,
  onChangeGroupBy,
}: {
  table: TableMeta;
  view: TableView;
  columns: Column[];
  rows: RowOut[];
  total?: number;
  more?: boolean;
  paging?: boolean;
  onLoadMore?: () => void;
  onSave: (rowId: string, colId: string, value: unknown) => Promise<void>;
  onOpenRow: (rowId: string) => void;
  onAddRowWith: (values: Record<string, unknown>) => Promise<void>;
  onChangeGroupBy: (colId: string) => void;
}) {
  const groupable = useMemo(
    () => table.columns.filter((c) => c.type === "select" || c.type === "checkbox" || c.type === "text" || c.type === "relation"),
    [table.columns],
  );
  const groupCol =
    groupable.find((c) => c.id === view.groupBy) ??
    groupable.find((c) => c.type === "select") ??
    groupable[0];
  const numCols = useMemo(() => columns.filter((c) => (c.type === "number" || c.type === "formula") && c.id !== groupCol?.id), [columns, groupCol?.id]);
  const [metricId, setMetricId] = useState<string>(() => numCols[0]?.id ?? "");
  const metricCol = numCols.find((c) => c.id === metricId);
  const dragged = useRef<{ rowId: string; fromKey: string } | null>(null);
  const [hoveredLane, setHoveredLane] = useState<string | null>(null);
  const today = useMemo(() => localTodayIso(), []);

  const canDrag = !!groupCol && (groupCol.type === "select" || groupCol.type === "checkbox");
  const groups = useMemo(() => (
    groupCol
      ? groupTableRows(rows, groupCol, {
          includeEmptyChoices: true,
          emptyLabel: t("未分组"),
          checkedLabel: t("已勾选"),
          uncheckedLabel: t("未勾选"),
        })
      : []
  ), [rows, groupCol]);
  const cardFields = useMemo(
    () => (groupCol ? columns.filter((c) => c.id !== columns[0]?.id && c.id !== groupCol.id).slice(0, 3) : []),
    [columns, groupCol],
  );

  if (!groupCol) {
    return <div className="dt-view-empty">{t("这张表还没有可用于看板分组的列。")}</div>;
  }

  const dropToLane = (targetKey: string) => {
    const d = dragged.current;
    dragged.current = null;
    setHoveredLane(null);
    if (!d || !canDrag || d.fromKey === targetKey) return;
    const val = groupCol.type === "checkbox" ? targetKey === "__true" : targetKey || null;
    void onSave(d.rowId, groupCol.id, val);
  };

  const [laneLimits, setLaneLimits] = useState<Record<string, number>>({});
  useEffect(() => { setLaneLimits({}); }, [table.id, view.id, groupCol?.id]);
  const LANE_STEP = 60;

  return (
    <div className="dt-alt-view">
      <div className="dt-alt-bar">
        <label className="dt-alt-pick">
          <span>{t("分组列")}</span>
          <select className="select sm" value={groupCol.id} onChange={(e) => onChangeGroupBy(e.target.value)}>
            {groupable.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        {numCols.length > 0 && (
          <label className="dt-alt-pick">
            <span>{t("泳道小计")}</span>
            <select className="select sm" value={metricId} onChange={(e) => setMetricId(e.target.value)}>
              <option value="">{t("无")}</option>
              {numCols.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
        <PartialBanner loaded={rows.length} total={total} more={more} paging={paging} onLoadMore={onLoadMore} />
      </div>
      <div className="dt-board">
        {groups.map((g) => {
          const laneSum = metricCol
            ? g.rows.reduce((acc, r) => (typeof r.values[metricCol.id] === "number" ? acc + (r.values[metricCol.id] as number) : acc), 0)
            : null;
          const limit = laneLimits[g.key] ?? LANE_STEP;
          const shown = g.rows.length > limit ? g.rows.slice(0, limit) : g.rows;
          const remaining = g.rows.length - shown.length;
          return (
            <section
              key={g.key}
              className={`dt-lane${hoveredLane === g.key ? " drop-over" : ""}`}
              data-lane={g.key}
              onDragOver={(e) => {
                if (canDrag && dragged.current) {
                  e.preventDefault();
                  setHoveredLane(g.key);
                }
              }}
              onDragLeave={() => { if (hoveredLane === g.key) setHoveredLane(null); }}
              onDrop={(e) => {
                e.preventDefault();
                dropToLane(g.key);
              }}
            >
              <header className="dt-lane-head">
                <span className="dt-lane-title">
                  {g.color ? <span className={`dt-chip c-${g.color}`}>{g.label}</span> : <strong>{g.label}</strong>}
                  <span className="dt-lane-count">{g.rows.length}</span>
                </span>
                {metricCol && laneSum !== null && (
                  <span className="dt-lane-sub">{formatNumber(laneSum, metricCol.format)}</span>
                )}
              </header>
              <div className="dt-lane-cards">
                {shown.map((r) => {
                  const cond = evalCondFormats(view.condFormats, table.columns, r, today);
                  return (
                    <article
                      key={r.id}
                      className={`dt-bcard${cond.rowColor ? ` cf-${cond.rowColor}` : ""}`}
                      draggable={canDrag}
                      onDragStart={(e) => {
                        e.dataTransfer.setData("text/plain", r.id);
                        dragged.current = { rowId: r.id, fromKey: g.key };
                      }}
                      onDragEnd={() => { dragged.current = null; setHoveredLane(null); }}
                      onClick={() => onOpenRow(r.id)}
                    >
                      <div className="dt-bcard-title">{titleOf(r, columns)}</div>
                      {cardFields.length > 0 && (
                        <div className="dt-bcard-meta">
                          {cardFields.map((f) => {
                            const v = r.values[f.id];
                            const hasLink = f.type === "relation" && (r.links[f.id]?.length ?? 0) > 0;
                            if (!hasLink && (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length))) return null;
                            return (
                              <div key={f.id} className={`dt-bcard-field${cond.cellColors[f.id] ? ` cf-${cond.cellColors[f.id]}` : ""}`}>
                                <span className="dt-bcard-k">{f.name}</span>
                                <span className="dt-bcard-v"><CellView table={table} col={f} row={r} /></span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </article>
                  );
                })}
                {remaining > 0 && (
                  <button
                    type="button"
                    className="btn xs ghost"
                    style={{ alignSelf: "center", marginTop: 4 }}
                    onClick={() => setLaneLimits((prev) => ({ ...prev, [g.key]: limit + 80 }))}
                  >
                    {t("显示更多（剩余 {n} 条）", { n: remaining })}
                  </button>
                )}
              </div>
              {canDrag && (
                <button
                  type="button"
                  className="dt-lane-add"
                  onClick={() => {
                    const initVal = groupCol.type === "checkbox" ? g.key === "__true" : g.key || null;
                    void onAddRowWith(initVal !== null ? { [groupCol.id]: initVal } : {});
                  }}
                >
                  <Plus size={13} />{t("新建卡片")}
                </button>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

// MARK: 日历视图（Calendar）

export function CalendarView({
  table,
  view,
  columns,
  rows,
  total,
  more,
  paging,
  onLoadMore,
  onSave,
  onOpenRow,
  onAddRowWith,
  onChangeGroupBy,
}: {
  table: TableMeta;
  view: TableView;
  columns: Column[];
  rows: RowOut[];
  total?: number;
  more?: boolean;
  paging?: boolean;
  onLoadMore?: () => void;
  onSave: (rowId: string, colId: string, value: unknown) => Promise<void>;
  onOpenRow: (rowId: string) => void;
  onAddRowWith: (values: Record<string, unknown>) => Promise<void>;
  onChangeGroupBy: (colId: string) => void;
}) {
  const dateCols = useMemo(() => table.columns.filter((c) => c.type === "date"), [table.columns]);
  const dateCol = dateCols.find((c) => c.id === view.groupBy) ?? dateCols[0];
  const today = useMemo(() => localTodayIso(), []);
  const firstDataMonth = useMemo(() => {
    if (!dateCol) return null;
    let earliest: string | null = null;
    for (const r of rows) {
      const raw = r.values[dateCol.id];
      if (typeof raw !== "string") continue;
      const iso = raw.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso) && (!earliest || iso < earliest)) earliest = iso;
    }
    return earliest ? earliest.slice(0, 7) : null;
  }, [dateCol?.id, rows]);
  const [month, setMonth] = useState(() => firstDataMonth ?? today.slice(0, 7));
  const [undatedLimit, setUndatedLimit] = useState(30);
  useEffect(() => { setUndatedLimit(30); }, [table.id, view.id, dateCol?.id]);
  const manualMonthRef = useRef(false);
  const syncedColRef = useRef<string | undefined>(firstDataMonth ? dateCol?.id : undefined);
  useEffect(() => {
    if (!dateCol) return;
    if (syncedColRef.current !== dateCol.id && firstDataMonth) {
      syncedColRef.current = dateCol.id;
      if (!manualMonthRef.current) setMonth(firstDataMonth);
    }
  }, [dateCol?.id, firstDataMonth]);
  const pickMonth = (next: string | ((m: string) => string)) => {
    manualMonthRef.current = true;
    setMonth(next);
  };
  const dragged = useRef<{ rowId: string; prev: unknown } | null>(null);
  const [hoverDay, setHoverDay] = useState<string | null>(null);
  const cal = useMemo(() => (dateCol ? buildCalendarMonth(rows, dateCol, month) : null), [rows, dateCol, month]);
  const weekdays = useMemo(() => Array.from({ length: 7 }, (_, i) =>
    new Intl.DateTimeFormat(lang === "en" ? "en-US" : "zh-CN", { weekday: "short", timeZone: "UTC" }).format(Date.UTC(2024, 0, i + 1)),
  ), []);

  if (!dateCol || !cal) {
    return (
      <div className="dt-view-empty">
        <CalIcon size={20} />
        <span>{t("日历视图需要至少一个日期列，请先添加日期列。")}</span>
      </div>
    );
  }

  return (
    <div className="dt-alt-view">
      <div className="dt-alt-bar">
        <div className="dt-cal-nav">
          <button type="button" className="icon-btn xs" aria-label={t("上个月")} onClick={() => pickMonth((m) => shiftYearMonth(m, -1))}><ChevronLeft size={15} /></button>
          <strong className="dt-cal-month">{month}</strong>
          <button type="button" className="icon-btn xs" aria-label={t("下个月")} onClick={() => pickMonth((m) => shiftYearMonth(m, 1))}><ChevronRight size={15} /></button>
          <button type="button" className="btn sm ghost" onClick={() => pickMonth(today.slice(0, 7))}>{t("今天")}</button>
        </div>
        {dateCols.length > 1 && (
          <label className="dt-alt-pick">
            <span>{t("日期列")}</span>
            <select className="select sm" value={dateCol.id} onChange={(e) => { manualMonthRef.current = false; syncedColRef.current = undefined; onChangeGroupBy(e.target.value); }}>
              {dateCols.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
        <PartialBanner loaded={rows.length} total={total} more={more} paging={paging} onLoadMore={onLoadMore} />
      </div>
      <div className="dt-cal-grid">
        {weekdays.map((w, i) => <div key={i} className="dt-cal-wd">{w}</div>)}
        {Array.from({ length: cal.days }, (_, i) => {
          const dayStr = `${month}-${String(i + 1).padStart(2, "0")}`;
          const items = cal.byDay.get(dayStr) ?? [];
          return (
            <div
              key={dayStr}
              className={`dt-cal-cell${dayStr === today ? " today" : ""}${hoverDay === dayStr ? " drop-over" : ""}`}
              style={i === 0 ? { gridColumnStart: cal.offset + 1 } : undefined}
              onDragOver={(e) => { if (dragged.current) { e.preventDefault(); setHoverDay(dayStr); } }}
              onDragLeave={() => { if (hoverDay === dayStr) setHoverDay(null); }}
              onDrop={(e) => {
                e.preventDefault();
                setHoverDay(null);
                const d = dragged.current;
                dragged.current = null;
                if (!d) return;
                const nextDate = applyCalendarDate(d.prev, dayStr, dateCol.time);
                if (nextDate !== d.prev) void onSave(d.rowId, dateCol.id, nextDate);
              }}
            >
              <div className="dt-cal-cell-head">
                <span className="dt-cal-day">{i + 1}</span>
                <button type="button" className="icon-btn xs dt-cal-add" aria-label={t("在 {day} 新建记录", { day: dayStr })}
                  onClick={() => void onAddRowWith({ [dateCol.id]: dayStr })}>
                  <Plus size={12} />
                </button>
              </div>
              <div className="dt-cal-events">
                {items.map((r) => {
                  const cond = evalCondFormats(view.condFormats, table.columns, r, today);
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className={`dt-cal-ev${cond.rowColor ? ` cf-${cond.rowColor}` : ""}`}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData("text/plain", r.id);
                        dragged.current = { rowId: r.id, prev: r.values[dateCol.id] };
                      }}
                      onDragEnd={() => { dragged.current = null; setHoverDay(null); }}
                      onClick={() => onOpenRow(r.id)}
                    >
                      {titleOf(r, columns)}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {cal.undated.length > 0 && (
        <div className="dt-cal-undated">
          <span className="dt-cal-undated-label">{t("未设日期")} ({cal.undated.length})</span>
          <div className="dt-cal-undated-list">
            {cal.undated.slice(0, undatedLimit).map((r) => (
              <button
                key={r.id}
                type="button"
                className="dt-cal-ev"
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData("text/plain", r.id);
                  dragged.current = { rowId: r.id, prev: null };
                }}
                onDragEnd={() => { dragged.current = null; setHoverDay(null); }}
                onClick={() => onOpenRow(r.id)}
              >
                {titleOf(r, columns)}
              </button>
            ))}
            {cal.undated.length > undatedLimit && (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => setUndatedLimit((n) => n + 60)}
              >
                {t("显示更多（剩余 {n} 条）", { n: cal.undated.length - undatedLimit })}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// MARK: 卡片/画廊视图（Cards / Gallery）

export function CardsView({
  table,
  view,
  columns,
  rows,
  total,
  more,
  paging,
  onLoadMore,
  selected,
  setSelected,
  onOpenRow,
  onAddRow,
}: {
  table: TableMeta;
  view: TableView;
  columns: Column[];
  rows: RowOut[];
  total?: number;
  more?: boolean;
  paging?: boolean;
  onLoadMore?: () => void;
  selected: Set<string>;
  setSelected: (s: Set<string>) => void;
  onOpenRow: (rowId: string) => void;
  onAddRow: () => void;
}) {
  const today = useMemo(() => localTodayIso(), []);
  const detailCols = columns.slice(1, 7);
  const [cardLimit, setCardLimit] = useState(80);
  useEffect(() => { setCardLimit(80); }, [table.id, view.id]);
  const shownRows = rows.length > cardLimit ? rows.slice(0, cardLimit) : rows;
  const remaining = rows.length - shownRows.length;
  const toggle = (id: string) => {
    const s = new Set(selected);
    if (s.has(id)) s.delete(id); else s.add(id);
    setSelected(s);
  };
  return (
    <div className="dt-alt-view">
      {more && total !== undefined && rows.length < total && (
        <div className="dt-alt-bar">
          <PartialBanner loaded={rows.length} total={total} more={more} paging={paging} onLoadMore={onLoadMore} />
        </div>
      )}
      <div className="dt-cards-grid">
        {shownRows.map((r) => {
          const cond = evalCondFormats(view.condFormats, table.columns, r, today);
          return (
            <article key={r.id} className={`dt-card-item${selected.has(r.id) ? " sel" : ""}${cond.rowColor ? ` cf-${cond.rowColor}` : ""}`}
              onClick={() => onOpenRow(r.id)}>
              <div className="dt-card-head">
                <input type="checkbox" checked={selected.has(r.id)} aria-label={t("选中这一行")}
                  onClick={(e) => e.stopPropagation()} onChange={() => toggle(r.id)} />
                <strong className="dt-card-title">{titleOf(r, columns)}</strong>
              </div>
              <div className="dt-card-body">
                {detailCols.map((c) => (
                  <div key={c.id} className={`dt-card-row${cond.cellColors[c.id] ? ` cf-${cond.cellColors[c.id]}` : ""}`}>
                    <span className="dt-card-label">{c.name}</span>
                    <span className="dt-card-val"><CellView table={table} col={c} row={r} /></span>
                  </div>
                ))}
              </div>
            </article>
          );
        })}
        {remaining > 0 && (
          <button type="button" className="dt-card-add" onClick={() => setCardLimit((n) => n + 80)}>
            <span>{t("显示更多（剩余 {n} 条）", { n: remaining })}</span>
          </button>
        )}
        <button type="button" className="dt-card-add" onClick={onAddRow}>
          <Plus size={18} /><span>{t("新建行")}</span>
        </button>
      </div>
    </div>
  );
}

// MARK: 仪表盘视图（Stats / Dashboard）

function DashboardSearchChart({ spec }: { spec: DashboardViewSpec }) {
  const version = useTablesVersion((s) => s.list);
  const specJson = JSON.stringify(spec);
  const key = `${specJson}\n${version}`;
  const [state, setState] = useState<{ key: string; data?: ViewResultV1; error?: string }>({ key: "" });
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ key });
    const timer = setTimeout(() => {
      Tables.view(spec, 0)
        .then((data) => { if (live) setState({ key, data }); })
        .catch((e) => { if (live) setState({ key, error: t(errorText(e)) }); });
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [key, retry]);

  const current = state.key === key ? state : null;
  const data = current?.data;
  const error = current?.error;
  const title = spec.presentation.title || (data?.data.kind === "aggregate" ? data.data.chart.title : data?.source.table.name) || t("表格");

  return (
    <div className="todo-query dt-embed data-view">
      <div className="todo-query-head"><span>{title}</span><span className="spacer" /></div>
      {error ? (
        <div className="todo-err" role="alert">{error}<button onClick={() => setRetry((x) => x + 1)}>{t("重试")}</button></div>
      ) : !data ? (
        <div className="muted">{t("正在载入…")}</div>
      ) : data.data.kind === "aggregate" ? (
        <ChartView data={data.data.chart} />
      ) : null}
    </div>
  );
}

export function StatsView({
  table,
  view,
  columns,
  rows,
  total,
  search,
  summaries,
  onAddChart,
  onRemoveChart,
}: {
  table: TableMeta;
  view: TableView;
  columns: Column[];
  rows: RowOut[];
  total: number;
  search?: string;
  summaries: Record<string, ColumnSummaryValue>;
  onAddChart: () => void;
  onRemoveChart: (chartId: string) => void;
}) {
  const numCols = useMemo(() => columns.filter((c) => c.type === "number" || c.type === "formula").slice(0, 3), [columns]);
  const [autoSummaries, setAutoSummaries] = useState<Record<string, ColumnSummaryValue>>({});
  const kpiReqRef = useRef(0);
  const trimmedSearch = search?.trim() || undefined;
  const filterKey = useMemo(
    () => JSON.stringify([view.filters, view.filterGroups ?? [], view.match ?? "all", trimmedSearch ?? "", table.seq, total]),
    [view.filters, view.filterGroups, view.match, trimmedSearch, table.seq, total],
  );
  const missingKey = useMemo(
    () => numCols.filter((c) => !summaries[c.id]).map((c) => c.id).join(","),
    [numCols, summaries],
  );
  useEffect(() => {
    const ids = missingKey ? missingKey.split(",") : [];
    if (!ids.length) { setAutoSummaries({}); return; }
    const req = ++kpiReqRef.current;
    const spec: Record<string, SummaryFn> = Object.fromEntries(ids.map((cid) => [cid, "sum"]));
    Tables.summaries(table.id, {
      filters: view.filters,
      filterGroups: view.filterGroups,
      match: view.match,
      search: trimmedSearch,
      summaries: spec,
    }).then((res) => {
      if (req === kpiReqRef.current) setAutoSummaries(res.summaries);
    }).catch(() => undefined);
    return () => { kpiReqRef.current++; };
  }, [table.id, missingKey, filterKey]);

  const kpis = useMemo(() => {
    const items: { label: string; value: string; hint?: string }[] = [
      { label: t("总记录数"), value: total.toLocaleString() },
    ];
    for (const c of numCols) {
      const s = summaries[c.id] ?? autoSummaries[c.id];
      if (s) {
        items.push({ label: summaries[c.id] ? c.name : `${c.name} (${t("合计")})`, value: s.display });
      } else if (rows.length >= total) {
        let sum = 0;
        let count = 0;
        for (const r of rows) {
          const v = r.values[c.id];
          if (typeof v === "number" && Number.isFinite(v)) { sum += v; count++; }
        }
        items.push({ label: `${c.name} (${t("合计")})`, value: count ? formatNumber(sum, c.format) : "—" });
      } else {
        items.push({ label: `${c.name} (${t("合计")})`, value: "…" });
      }
    }
    return items;
  }, [total, numCols, summaries, autoSummaries, rows]);

  const savedCharts = view.charts ?? [];
  const defaultCharts = useMemo<DashboardChart[]>(() => {
    if (savedCharts.length) return savedCharts;
    const catCol = columns.find((c) => c.type === "select" || c.type === "date" || c.type === "checkbox") ?? columns[0];
    if (!catCol) return [];
    const metric = numCols[0];
    return [{
      id: "auto-1",
      title: metric ? `${catCol.name} · ${metric.name}` : catCol.name,
      chartType: catCol.type === "date" ? "line" : "bar",
      groupBy: catCol.id,
      ...(catCol.type === "date" ? { bucket: "month" as const } : {}),
      fn: metric ? "sum" : "count",
      ...(metric ? { metricCol: metric.id } : {}),
    }];
  }, [savedCharts, columns, numCols]);

  const chartSpecs = useMemo(
    () =>
      defaultCharts.map((ch) => ({
        chart: ch,
        spec: dashboardChartToViewSpec(table.id, undefined, ch, table.columns, {
          filters: view.filters,
          filterGroups: view.filterGroups,
          match: view.match,
          search: trimmedSearch,
        }),
      })),
    [defaultCharts, table.id, table.columns, view.filters, view.filterGroups, view.match, trimmedSearch],
  );

  return (
    <div className="dt-alt-view dt-stats-view">
      <div className="dt-alt-bar">
        <span className="dt-stats-hint">{t("基于当前视图筛选结果实时统计")}</span>
        <button type="button" className="btn sm primary" onClick={onAddChart}><Plus size={14} />{t("添加图表")}</button>
      </div>
      <div className="dt-kpi-grid">
        {kpis.map((k, i) => (
          <div key={i} className="dt-kpi-card">
            <span className="dt-kpi-label">{k.label}</span>
            <strong className="dt-kpi-val">{k.value}</strong>
          </div>
        ))}
      </div>
      {chartSpecs.length === 0 ? (
        <div className="dt-view-empty">
          <BarChart3 size={20} />
          <span>{t("点击「添加图表」创建仪表盘卡片。")}</span>
        </div>
      ) : (
        <div className="dt-dash-grid">
          {chartSpecs.map(({ chart: ch, spec }) => {
            const isSaved = savedCharts.some((x) => x.id === ch.id);
            return (
              <section key={ch.id} className="dt-dash-card">
                <header className="dt-dash-head">
                  <strong>{ch.title || table.columns.find((c) => c.id === ch.groupBy)?.name || t("图表")}</strong>
                  {isSaved && (
                    <button type="button" className="icon-btn xs" aria-label={t("删除图表")} onClick={() => onRemoveChart(ch.id)}>
                      <Trash2 size={13} />
                    </button>
                  )}
                </header>
                {trimmedSearch ? <DashboardSearchChart spec={spec} /> : <DataView source={JSON.stringify(spec)} />}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

// MARK: 规则化条件格式对话框（CondFormatDialog）

export function CondFormatDialog({
  table,
  rules,
  opsFor,
  opLabel,
  onSave,
  onClose,
}: {
  table: TableMeta;
  rules: CondFormatRule[];
  opsFor: (c: Column) => FilterOp[];
  opLabel: (op: FilterOp) => string;
  onSave: (next: CondFormatRule[]) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<CondFormatRule[]>(() => rules.map((r) => ({ ...r })));
  const cols = table.columns;

  const addRule = () => {
    const c = cols[0];
    if (!c) return;
    setDraft((list) => [
      ...list,
      { id: "cf" + Math.random().toString(36).slice(2, 8), column: c.id, op: opsFor(c)[0], color: "yellow", scope: "cell" },
    ]);
  };
  const update = (i: number, patch: Partial<CondFormatRule>) =>
    setDraft((list) => list.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <Modal
      closeButton
      title={t("条件格式")}
      onClose={onClose}
      actions={
        <>
          <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
          <button className="btn primary" onClick={() => { onSave(draft); onClose(); }}>{t("保存")}</button>
        </>
      }
    >
      <div className="dt-editor">
        {draft.length === 0 && <p className="hint">{t("按条件自动高亮单元格或整行，例如数值小于 0 标红、日期早于 today 标橙。")}</p>}
        {draft.map((r, i) => {
          const c = cols.find((x) => x.id === r.column) ?? cols[0];
          const ops = opsFor(c);
          return (
            <div key={r.id} className="dt-cf-row">
              <button
                type="button"
                className={`dt-swatch c-${r.color}`}
                title={t("换颜色")}
                onClick={() => update(i, { color: COND_COLORS[(COND_COLORS.indexOf(r.color) + 1) % COND_COLORS.length] as CondColor })}
              />
              <select className="select" value={c.id} onChange={(e) => { const nc = cols.find((x) => x.id === e.target.value)!; update(i, { column: nc.id, op: opsFor(nc)[0], value: undefined }); }}>
                {cols.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
              <select className="select" value={ops.includes(r.op) ? r.op : ops[0]} onChange={(e) => update(i, { op: e.target.value as FilterOp })}>
                {ops.map((o) => <option key={o} value={o}>{opLabel(o)}</option>)}
              </select>
              {r.op !== "empty" && r.op !== "not_empty" && (
                <input
                  className="input"
                  value={r.value === undefined || r.value === null ? "" : String(r.value)}
                  placeholder={c.type === "date" ? "today" : t("值")}
                  onChange={(e) => update(i, { value: e.target.value })}
                />
              )}
              <select className="select dt-cf-scope" aria-label={t("高亮范围")} value={r.scope ?? "cell"} onChange={(e) => update(i, { scope: e.target.value as "cell" | "row" })}>
                <option value="cell">{t("单元格")}</option>
                <option value="row">{t("整行")}</option>
              </select>
              <button type="button" className="icon-btn xs" aria-label={t("删除规则")} onClick={() => setDraft((list) => list.filter((_, j) => j !== i))}>
                <X size={13} />
              </button>
            </div>
          );
        })}
        {draft.length < 20 && (
          <button type="button" className="btn sm ghost" onClick={addRule}><Plus size={13} />{t("加规则")}</button>
        )}
      </div>
    </Modal>
  );
}
