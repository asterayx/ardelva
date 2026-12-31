import {useArrange,beginMove,type Drop} from "./TableArrange";
import type {Merge} from "../../src/tables/merges";
import {spanIndex,changeMerge,type CellKey,type RowSpans} from "./TableMerges";
import {Combine} from "lucide-react";
import {formulaRefs,rowFormulas} from "../../src/tables/formulaNames";
import { canMakeApp, openApps } from "../lib/lightApps";
import { MailCampaigns } from "./MailCampaigns";
import { TableComposeDrawer } from "./TableComposeDrawer";
import {paintStyle,useTablePaint,type PaintTarget} from "./TablePaint";
import type {PaintMap} from "../../src/tables/paint";
import {TablePage, TableGrid, useGridDensity, defaultWidth, type ColWindow, type GridDensity} from "./TableGrid";
import { FormulaEditor } from "./FormulaEditor";

function cellEqual(a: CellValue | undefined, b: CellValue | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return false;
}

function recordEqual<T>(a: Record<string, T> | undefined, b: Record<string, T> | undefined, eq: (x: T, y: T) => boolean): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || !eq(a[k], b[k])) return false;
  }
  return true;
}

/// 改完一格、保存结果回来之前先显示的值。undefined：这种列或这个值保存后显示的可能不一样，等结果。
export function optimisticValue(col: Column | undefined, value: unknown): CellValue | undefined {
  if (!col || col.formula) return undefined;
  if (value === null) return col.type === "multi" || col.type === "relation" || col.type === "attachment" || col.type === "checkbox" ? undefined : null;
  switch (col.type) {
    case "text": case "phone":
      return typeof value === "string" ? value : undefined;
    case "url": case "email":
      return typeof value === "string" && value === value.trim() ? value : undefined;
    case "checkbox":
      return typeof value === "boolean" ? value : undefined;
    case "number": {
      if (typeof value === "number") return value;
      const text = typeof value === "string" ? value.trim() : "";
      if (text === "") return typeof value === "string" ? null : undefined;
      return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
    }
    default:
      return undefined;
  }
}
export function rowContentEqual(a: RowOut, b: RowOut): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.rev !== b.rev) return false;
  if (!recordEqual(a.values, b.values, cellEqual)) return false;
  if (!recordEqual(a.errors, b.errors, (x, y) => x === y)) return false;
  if (!recordEqual(a.links, b.links, (x, y) => x.length === y.length && x.every((r, i) => r.id === y[i].id && r.title === y[i].title))) return false;
  return true;
}
// 表格页：/tables 列出全部表格（新建、导入、回收站）；/tables/<id> 是一张表的网格。
// 网格里点格子直接改（文字、数字、日期就地输入；单选、多选、关联弹出选择框；勾选点一下）；公式列只读。
// 每张表可以有几个视图（筛选、排序、隐藏的列、列宽），改了自动保存。点行首的展开按钮在弹框里看整行（手机上主要用它）。
// 数据和计算都在服务器上（src/tables），这里只负责显示和编辑。
import { Fragment, memo, useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useSearch } from "wouter";
import {
  Palette, Mail, Table2, Link2, ListFilter, ArrowUpDown, EyeOff, Eye, Plus, Trash2, SlidersHorizontal,
  Ellipsis, Download, Upload, Search, X, Pencil, RotateCcw, ArrowUp, ArrowDown, Check, FileText, Copy, ChevronLeft, Sparkles, BarChart3, History,
  Undo2, Redo2, WrapText, Sigma, ClipboardPaste, Eraser, Maximize2, Paperclip, Pin, PinOff,
  Kanban, Calendar as CalIcon, LayoutGrid, Layers, Highlighter, ChevronDown, ChevronRight, ClipboardList, Zap,
} from "lucide-react";
import { BookDirectory } from "./Directory";
import { QuoteStatus } from "./QuoteStatus";
import { usesQuote } from "../../src/tables/special";
import { SheetTabs } from "./SheetTabs";
import { ROLLUP_FNS, Tables, isReadOnlyColumn, tableHost, useTablesVersion, type CellValue, type Choice, type ColumnSummaryValue, type CondFormatRule, type DashboardChart, type FilterGroup, type FormulaSuggestion, type ImportPreview, type Column, type ColumnType, type FilterOp, type LinkRef, type RollupFn, type RowOut, type SummaryFn, type TableMeta, type TableView, type ViewFilter, type ViewSort, type RowLogEntry, type RowSuggestionView, type ChangeField } from "../lib/tables";
import { CellView, TYPE_ICON, formatValue } from "./TableCells";
import { ShareDialog } from "./LinkSharing";
import { FormConfigDialog, AutomationsDialog } from "./TableExtras";
import { API, auth, saveBlob } from "../lib/api";
import { getTablesSeq } from "../lib/sync";
import { showPersonal } from "../lib/libraryNavigation";
import { ImportDialog } from "./TableImport";
import { ChartDialog } from "./Chart";
import { AddRowsDialog, extractPrompt, TableAgentPanel, type TableAgentRequest } from "./TableAgent";
import { viewSource, tableViewSpec } from "../../src/views/protocol";
import { CHOICE_COLORS, COLUMN_TYPES } from "../../src/tables/types";
import { Modal, TopBar, Toggle, errorText, formatTime, toast, useConfirm, useContextMenu } from "./common";
import { t, lang } from "../lib/i18n";
import {
  DATE_FILTER_PRESETS, MAX_FROZEN_COLS, MAX_FROZEN_ROWS, buildFillPlan, buildPastePlan, computeFrozenColumns, computeFrozenRows, inRange, isSingleCell, normalizeRange,
  parseClipboardTsv, rangeStats, serializeRangeTsv, summaryFnsForColumn,
  type CellRange, type RangeStats,
} from "./tableGridHelpers";
import { BoardView, CalendarView, CardsView, CondFormatDialog, StatsView } from "./TableViews";
import { evalCondFormats, groupTableRows, localTodayIso } from "./tableViewHelpers";
import { formatAttachmentRef, formatNumber, parseAttachmentRef } from "../../src/tables/engine";

import { tableSource } from "../lib/tables";

type NewRow = {
  draft: RowOut;
  ready?: Promise<RowOut>;
  deferred?: boolean;
  onCreate?: (vals: Record<string, unknown>) => Promise<RowOut>;
};
const FIRST_PAGE = 100;
// Per-session only. Remember fractional rows so density changes do not shift the anchor.
const gridPositions=new Map<string,{line:number;left:number}>();
const lastView=new Map<string,string>();
const PAGE = 300;
const AGENT_KEY = "ardelva.tableAgent";

const typeLabel = (k: ColumnType) => ({
  text: t("文本"), number: t("数字"), date: t("日期"), select: t("单选"), multi: t("多选"), checkbox: t("勾选"), relation: t("关联"), formula: t("公式"),
  url: t("链接"), email: t("邮箱"), phone: t("电话"), rating: t("评分"), progress: t("进度"), attachment: t("附件"),
  auto_number: t("自动编号"), created_time: t("创建时间"), updated_time: t("更新时间"), lookup: t("查找"), rollup: t("汇总"),
})[k];

const SUMMARY_LABEL: Record<SummaryFn, () => string> = {
  count: () => t("行数"),
  count_filled: () => t("已填"),
  count_empty: () => t("未填"),
  count_distinct: () => t("去重"),
  sum: () => t("合计"),
  avg: () => t("平均"),
  min: () => t("最小"),
  max: () => t("最大"),
};

const OPS: Record<FilterOp, () => string> = {
  eq: () => t("等于"), ne: () => t("不等于"), gt: () => t("大于"), gte: () => t("大于等于"), lt: () => t("小于"), lte: () => t("小于等于"),
  contains: () => t("包含"), not_contains: () => t("不包含"), empty: () => t("为空"), not_empty: () => t("不为空"), in: () => t("是其中之一"),
};
function opsFor(c: Column): FilterOp[] {
  switch (c.type) {
    case "number": case "date": case "rating": case "progress": case "created_time": case "updated_time":
      return ["eq", "ne", "gt", "gte", "lt", "lte", "empty", "not_empty"];
    case "checkbox": return ["eq", "ne"];
    case "select": return ["eq", "ne", "in", "empty", "not_empty"];
    case "multi": return ["eq", "ne", "in", "contains", "empty", "not_empty"];
    case "relation": return ["eq", "ne", "contains", "empty", "not_empty"];
    case "attachment": return ["contains", "not_contains", "empty", "not_empty"];
    case "formula": case "lookup": case "rollup":
      return ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "not_contains", "empty", "not_empty"];
    default: return ["contains", "not_contains", "eq", "ne", "empty", "not_empty"];
  }
}

// MARK: 入口

export function TablesPage({ id, menu }: { id?: string; menu: ReactNode }) {
  return id ? <TableScreen key={id} id={id} menu={menu} /> : <TablesHome menu={menu} />;
}

function TablesHome({ menu }: { menu: ReactNode }) {
  const version = useTablesVersion((s) => s.list);
  const [data, setData] = useState<Awaited<ReturnType<typeof Tables.directory>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [folder,setFolder]=useState("");
  const created=async(tb:TableMeta)=>{
    if (folder) try { await Tables.moveBook(tb.id,folder); } catch(e){ toast(errorText(e)); }
    navigate(`/tables/${tb.id}`);
  };
  const [creating, setCreating] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [busy, setBusy] = useState(false);
  const confirm = useConfirm();
  const [, navigate] = useLocation();
  // 知识库「新建表格」：/tables?new=1 直接打开新建框
  const search = useSearch();
  useEffect(() => { if (new URLSearchParams(search).get("new") === "1") { setCreating(true); navigate("/tables", { replace: true }); } }, [search, navigate]);
  const file = useRef<HTMLInputElement>(null);
  const request=useRef(0);
  const load=useCallback(()=>{
    const seq=++request.current;
    Tables.directory().then(result=>{
      if(seq===request.current){setData(result);setError(null);}
    }).catch(e=>{if(seq===request.current)setError(errorText(e));});
  },[]);
  useEffect(load, [load, version]);

  /// 先看预览，调整（或请助理整理）后再导入
  const [importing, setImporting] = useState<{ file: File; preview: ImportPreview } | null>(null);
  const importFile = async (f: File | undefined) => {
    if (!f) return;
    setCreating(false);
    setBusy(true);
    setError(null);
    try { setImporting({ file: f, preview: await Tables.importPreview(f) }); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  return (
    <>
      {confirm.node}
      <TopBar menu={menu} title="" capsule={t("表格")}>
        {tableHost.agent && canMakeApp() && <button className="btn sm" onClick={()=>openApps()}>{t("我的应用")}</button>}
      </TopBar>
      <div className="page">
        <div className="page-inner">
          <div className="dt-home-head">
            <div style={{ flex: 1 }}>
              <h1 className="page-title">{t("表格")}</h1>
              <p className="page-sub">{t("用表格管理客户、订单和开销，也可以直接让助理记录或统计。")}</p>
            </div>
          </div>
          <div className="dt-home-actions">
            <button className="btn primary" onClick={() => setCreating(true)}><Plus size={15} />{t("新建表格")}</button>
            <button className="btn" disabled={busy} onClick={() => file.current?.click()}><Upload size={15} />{busy ? t("正在导入…") : t("导入 CSV / Excel / 原生工作簿")}</button>
            <input ref={file} type="file" accept=".csv,.tsv,.txt,.xlsx,.ardelva,application/octet-stream" hidden onChange={(e) => { void importFile(e.target.files?.[0]); e.target.value = ""; }} />
          </div>
          {error && <p className="error-text">{error}</p>}
          {importing && <ImportDialog file={importing.file} preview={importing.preview} onClose={() => setImporting(null)}
            onDone={(tb, book) => {
              setImporting(null);
              toast(tb.importResult ? t("写入 {n} 项，保留 {k} 项本地修改",{n:tb.importResult.changed,k:tb.importResult.kept}) : book
                ? t("已导入 {count} 张工作表，转换 {n} 个公式", { count: book.sheets.length, n: book.linked })
                : [t("已导入 {n} 行", { n: tb.rows }), tb.skippedCells && t("{n} 个格子的值不合格，留空了", { n: tb.skippedCells })].filter(Boolean).join(" · "));
              void created(tb);
            }} />}
          <div className="list">
            {data && data.tables.length === 0 && <div className="empty">{t("还没有表格。新建一张，或者导入 CSV / Excel 文件。")}</div>}
            {data && data.tables.length>0 && <BookDirectory tables={data.tables} suggestions={data.suggestions} path={folder} go={setFolder}/>}
          </div>
          {!!data?.trash.length && (
            <div className="dt-trash">
              <button className="side-group-toggle" onClick={() => setShowTrash(!showTrash)}>{t("最近删除（{n}）", { n: data.trash.length })}</button>
              {showTrash && <>
                <p className="hint">{t("删除的表格保留 30 天，之后彻底删除。")}</p>
                {data.trash.map((tb) => (
                  <div key={tb.id} className="row">
                    <div className="row-main">
                      <div className="row-title" style={{ color: "var(--ink-2)" }}>{tb.name}</div>
                      <div className="row-meta"><span>{t("删除于 {time}", { time: formatTime(tb.mtime) })}</span><span>{t("{n} 行", { n: tb.rows })}</span></div>
                    </div>
                    <div className="row-actions">
                      <button className="btn sm" onClick={async () => { try { await Tables.restore(tb.id); load(); } catch (e) { setError(errorText(e)); } }}><RotateCcw size={13} />{t("恢复")}</button>
                      <button className="btn sm danger" onClick={async () => {
                        if (!await confirm.ask(t("彻底删除表格「{name}」？删除后无法恢复。", { name: tb.name }), { confirm: t("彻底删除"), danger: true })) return;
                        try { await Tables.purge(tb.id); load(); } catch (e) { setError(errorText(e)); }
                      }}><Trash2 size={13} />{t("彻底删除")}</button>
                    </div>
                  </div>
                ))}
              </>}
            </div>
          )}
        </div>
      </div>
      {creating && <NewTableDialog onClose={() => setCreating(false)} onImport={()=>file.current?.click()} onCreated={created} />}
    </>
  );
}

function NewTableDialog({ onClose, onCreated,onImport }: { onImport:()=>void; onClose: () => void; onCreated: (t: TableMeta) => void }) {
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await Tables.create({ name: name.trim(), description: desc.trim(), columns: [{ name: t("名称"), type: "text" }] }));
    } catch (e) { setError(errorText(e)); setBusy(false); }
  };
  return (
    <Modal title={t("新建表格")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || !name.trim()} onClick={save}>{busy ? t("正在保存…") : t("新建")}</button>
    </>}>
      <button className="btn" disabled={busy} onClick={onImport}><Upload size={15}/>{t("导入 CSV / Excel / 原生工作簿")}</button>
      <label className="field"><span>{t("名称")}</span><input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t("客户")}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && name.trim()) void save(); }} /></label>
      <label className="field"><span>{t("说明（可选，助理据此判断该查哪张表）")}</span><textarea className="textarea" rows={2} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder={t("合作过和在谈的客户")} /></label>
      {error && <p role="alert" className="error-text">{error}</p>}
    </Modal>
  );
}

// MARK: 一张表

function TableScreen({ id, menu }: { id: string; menu: ReactNode }) {
  const [, navigate] = useLocation();
  const listVersion = useTablesVersion((s) => s.list);
  const [meta, setMeta] = useState<TableMeta | null>(null);
  const pendingViews=useRef<TableView[]|undefined>(undefined);
  const writes=useRef(Promise.resolve());
  const [allTables, setAllTables] = useState<TableMeta[]>([]);
  // Reload only when this sheet or a transitive source changes.
  const inputs=useMemo(()=>{
    const tables=new Map(allTables.map(t=>[t.id,t]));
    const ids=new Set([id]);
    for(const key of ids)for(const c of tables.get(key)?.columns??[]){
      if(c.target && "table" in c.target)ids.add(c.target.table);
      if(c.choiceRange)ids.add(c.choiceRange.table);
      if(c.sheetOps)for(const op of Object.values(c.sheetOps))if(op.source)ids.add(op.source);
    }
    return [...ids];
  },[allTables,id]);
  const version=useTablesVersion(s=>inputs.map(key=>s.tables[key]??0).join(","));
  const urlSearch = useSearch();
  const [viewId, setViewId] = useState<string | null>(() => new URLSearchParams(urlSearch).get("view")??lastView.get(id)??null);
  const [search, setSearch] = useState("");
  const density=useGridDensity();
  const [loaded, setLoaded] = useState(false);
  const [rows, setRows] = useState<RowOut[]>([]);
  const [total, setTotal] = useState(0);
  const [tableRows, setTableRows] = useState<number | null>(null);
  const [paging, setPaging] = useState(false);
  const [rowError, setRowError] = useState<{ message: string; append: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [selecting,setSelecting]=useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rowDialog, setRowDialog] = useState<string | NewRow | null>(() => new URLSearchParams(urlSearch).get("row"));
  const [renamingView, setRenamingView] = useState<{ id: string; name: string } | null>(null);
  const [renamingBusy, setRenamingBusy] = useState(false);
  useEffect(() => {
    const sp = new URLSearchParams(urlSearch);
    const r = sp.get("row");
    const v = sp.get("view");
    setRowDialog(r);
    if (v !== null) setViewId(v);
  }, [urlSearch]);
  const [colDialog, setColDialog] = useState<{ column?: Column; before?:string; after?: string } | null>(null);
  const [pop, setPop] = useState<{ kind: "filter" | "sort" | "fields" | "format" | "group"; anchor: HTMLElement } | null>(null);
  const [condOpen, setCondOpen] = useState(false);
  const [move,setMove]=useState<string|null>(null);
  const [moving,setMoving]=useState(false);
  const [fxVersion,bumpFx]=useState(0);
  const refreshFx=useCallback(()=>bumpFx(v=>v+1),[]);
  const bookName = meta?.workbook?.name ?? meta?.name ?? "";
  const sheets = useMemo(() => !meta ? [] : !meta.workbook ? [meta] :
    [...allTables.filter(s=>s.id!==meta.id && s.workbook?.id===meta.workbook!.id),meta]
      .sort((a,b)=>a.workbook!.position-b.workbook!.position||a.id.localeCompare(b.id)), [allTables,meta]);
  const [editingName, setEditingName] = useState(false);
  const [agentOpen, setAgentOpenState] = useState(() => tableHost.agent && localStorage.getItem(AGENT_KEY) === "1");
  const setAgentOpen = (on: boolean) => { setAgentOpenState(on); localStorage.setItem(AGENT_KEY, on ? "1" : "0"); };
  const [agentReq, setAgentReq] = useState<TableAgentRequest | null>(null);
  const [addRows, setAddRows] = useState(false);
  const [shareSource, setShareSource] = useState("");
  const [mailRows,setMailRows] = useState<RowOut[]>();
  const [mailStep,setMailStep] = useState(1);
  const [mailParentCampaign,setMailParentCampaign] = useState("");
  const [composeState,setComposeState] = useState<{rows:RowOut[];step:number;parentCampaign?:string}>();
  const [chartOpen, setChartOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [autoOpen, setAutoOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 560px)").matches);
  const view: TableView | null = meta ? (meta.views.find((v) => v.id === viewId) ?? meta.views[0] ?? null) : null;
  const mobileKey = `ardelva.table.mobileView.${id}.${view?.id ?? ""}`;
  const [mobileView, setMobileView] = useState<"grid" | "cards" | null>(null);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(mobileKey) ?? localStorage.getItem(`ardelva.table.mobileView.${id}`);
      setMobileView(saved === "grid" || saved === "cards" ? saved : null);
    } catch { setMobileView(null); }
  }, [mobileKey, id]);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 560px)");
    const onChange = () => setIsMobile(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  /// 修改记录：整张表的，或者只看某一行（row）
  const [history, setHistory] = useState<{ row?: string } | null>(null);
  const [suggestions, setSuggestions] = useState<RowSuggestionView[]>([]);
  const confirm = useConfirm();
  const ctx = useContextMenu();
  const file = useRef<HTMLInputElement>(null);

  // One catalog read supplies both the active sheet and its siblings. In
  // device mode each separate request otherwise reopens the SQLite database.
  useEffect(() => {
    let active=true;
    Tables.active().then(r=>{
      if (!active) return;
      setAllTables(r.tables);
      const current=r.tables.find(t=>t.id===id);
      setMissing(!current);
      if (current) setMeta(m=>{
        if (m && current.seq <= m.seq) return m;
        if (!m) return current;
        // Catalog refreshes deserialize identical schemas after a cell or width change.
        const same=JSON.stringify(m.columns)===JSON.stringify(current.columns);
        return {...current,columns:same?m.columns:current.columns,views:pendingViews.current??current.views};
      });
      if (r.suggestions && !r.suggestions[id]) setSuggestions(prev=>prev.length ? [] : prev);
      else Tables.suggestions(id).then(s=>{ if(active) setSuggestions(s.suggestions); }).catch(()=>undefined);
    }).catch(e=>{ if(active) setError(errorText(e)); });
    return ()=>{ active=false; };
  },[id,listVersion]);
  // 行：按视图的筛选和排序，加上搜索；变化后稍等再拉，避免连续变化时反复请求
  const viewKey = view ? JSON.stringify([view.filters, view.filterGroups ?? [], view.match ?? "all", view.sorts]) : "";
  const [summaries, setSummaries] = useState<Record<string, ColumnSummaryValue>>({});
  type UndoFrame = { source: "local" | "server"; ids: number[] };
  const [undoStack, showUndoStack] = useState<UndoFrame[]>([]);
  const [redoStack, showRedoStack] = useState<UndoFrame[]>([]);
  const [undoBusy, showUndoBusy] = useState(false);
  // 撤销记录以这里为准，上面三个只管界面显示：保存一回来就按撤销时，界面还没来得及重画
  const steps = useRef({ undo: [] as UndoFrame[], redo: [] as UndoFrame[], busy: false });
  type Frames = UndoFrame[] | ((s: UndoFrame[]) => UndoFrame[]);
  const setUndoStack = useCallback((next: Frames) => { steps.current.undo = typeof next === "function" ? next(steps.current.undo) : next; showUndoStack(steps.current.undo); }, []);
  const setRedoStack = useCallback((next: Frames) => { steps.current.redo = typeof next === "function" ? next(steps.current.redo) : next; showRedoStack(steps.current.redo); }, []);
  const setUndoBusy = useCallback((busy: boolean) => { steps.current.busy = busy; showUndoBusy(busy); }, []);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [rangeInfo, setRangeInfo] = useState<RangeStats | null>(null);
  const [sourceSeq,setSourceSeq] = useState<number>();
  const [schemaRefresh,refreshSchema]=useState(0);
  const [inserted,setInserted]=useState("");
  const [merging,setMerging]=useState(false);
  const reqRef = useRef(0);
  /// 已经显示、还没保存完的格子：行 → 列 → 值（见 save）
  const unsaved = useRef(new Map<string, Map<string, { value: CellValue; mark: object }>>());
  useEffect(() => () => { unsaved.current.clear(); }, [id]);
  const withUnsaved = (row: RowOut): RowOut => {
    const cells = unsaved.current.get(row.id);
    if (!cells) return row;
    const values = { ...row.values };
    for (const [col, cell] of cells) values[col] = cell.value;
    return { ...row, values };
  };
  /// 还没回来的保存：这时按撤销要等它（保存回来才知道撤销哪一条）
  const saving = useRef(new Set<Promise<unknown>>());
  /// 本端最近一次保存返回的 tablesSeq 及改动的列 id，用于跳过不需要重排/重筛的自回声全量刷新（#373）
  const lastLocalSeqRef = useRef(0);
  const lastLocalColsRef = useRef<Set<string>>(new Set());
  const summaryReqRef = useRef(0);
  const snapshot = useRef({ rows, selected });
  snapshot.current = { rows, selected };
  const summariesRef = useRef<Record<string, SummaryFn> | undefined>(undefined);
  summariesRef.current = view?.summaries;
  const metaViewRef = useRef({ meta, view, loaded });
  metaViewRef.current = { meta, view, loaded };
  const recordLocalEdit = (seq: number | undefined, colIds: string[]) => {
    if (typeof seq !== "number" || !colIds.length) return;
    if (seq > lastLocalSeqRef.current) lastLocalSeqRef.current = seq;
    for (const cid of colIds) lastLocalColsRef.current.add(cid);
  };
  useEffect(() => {
    setUndoStack([]);
    setRedoStack([]);
    setRangeInfo(null);
    setTableRows(null);
    lastLocalSeqRef.current = 0;
    lastLocalColsRef.current.clear();
  }, [id]);
  const pushUndo = useCallback((logIds?: number[], source: "local" | "server" = "local") => {
    if (!logIds?.length) return;
    setUndoStack((s) => [...s.slice(-39), { source, ids: logIds }]);
    setRedoStack([]);
  }, []);
  const refreshSummaries = useCallback((specOverride?: Record<string, SummaryFn>) => {
    if (!view) return;
    const req = ++summaryReqRef.current;
    const spec = specOverride ?? summariesRef.current;
    if (!spec || !Object.keys(spec).length) { setSummaries({}); return; }
    Tables.summaries(id, {
      filters: view.filters, filterGroups: view.filterGroups, match: view.match, search: search.trim() || undefined, summaries: spec,
    }).then((r) => {
      if (req === summaryReqRef.current) setSummaries(r.summaries);
    }).catch(() => undefined);
  }, [id, view?.id, viewKey, search]);
  const loadRows = useCallback(async (previous?: { rows: RowOut[]; seq?: number }) => {
    if (!view) return;
    const req = ++reqRef.current;
    const append = !!previous;
    const anchor=gridPositions.get(id+"/"+view.id);
    const depth = Math.max(snapshot.current.rows.length + (append ? PAGE : inserted ? 1 : 0),
      !search&&anchor ? Math.ceil(anchor.line)+FIRST_PAGE : 0);
    setRowError(null);
    setPaging(true);
    try {
      const curSummaries = summariesRef.current;
      const query = (offset: number, withSummaries = false) => Tables.query(id, {
        filters: view.filters, filterGroups: view.filterGroups, match: view.match, sorts: view.sorts,
        search: search.trim() || undefined, offset,
        limit: depth<=FIRST_PAGE ? FIRST_PAGE : Math.min(1000,Math.max(PAGE,depth-offset)),
        ...(withSummaries && curSummaries && Object.keys(curSummaries).length ? { summaries: curSummaries } : {}),
      });
      let r = await query(previous?.rows.length ?? 0, !previous);
      if (req !== reqRef.current) return;
      // 版本变化后的偏移量不再可靠。重新定位到第一页，不拼接两个版本。
      if (previous && previous.seq !== r.seq) {
        previous = undefined;
        r = await query(0, true);
        if (req !== reqRef.current) return;
      }
      const next = previous ? [...previous.rows, ...r.rows] : r.rows;
      // 保持当前浏览深度。全部页面属于同一快照后再替换，避免刷新时滚动条缩回第一页。
      while (!previous && next.length < Math.min(depth, r.total)) {
        const page = await query(next.length, false);
        if (req !== reqRef.current) return;
        if (page.seq !== r.seq || !page.rows.length)
          throw Error(t("表格已变化，请重新加载。"));
        next.push(...page.rows);
      }
      const prevById = new Map(snapshot.current.rows.map(row => [row.id, row]));
      const merged = next.map(row => {
        const prev = prevById.get(row.id);
        const shown = withUnsaved(row);
        return prev && prev.rev === shown.rev && rowContentEqual(prev, shown) ? prev : shown;
      });
      setSelected(ids => ids.size ? new Set(merged.filter(row => ids.has(row.id) && prevById.get(row.id)?.rev === row.rev).map(row => row.id)) : ids);
      setLoaded(true);
      setSourceSeq(r.seq);
      setRows(merged);
      setTotal(r.total);
      if (typeof r.tableRows === "number") setTableRows(r.tableRows);
      if (!previous) {
        summaryReqRef.current++;
        setSummaries(r.summaries ?? {});
      }
    } catch (e) {
      if (req === reqRef.current) setRowError({ message: errorText(e), append });
    }
    finally { if (req === reqRef.current) setPaging(false); }
  }, [id, view?.id, viewKey, search, inserted]);
  const prevReloadRef = useRef({ loadRows, version, search, fxVersion, schemaRefresh });
  useEffect(() => {
    const prev = prevReloadRef.current;
    prevReloadRef.current = { loadRows, version, search, fxVersion, schemaRefresh };
    const onlyVersionChanged =
      prev.loadRows === loadRows &&
      prev.search === search &&
      prev.fxVersion === fxVersion &&
      prev.schemaRefresh === schemaRefresh &&
      prev.version !== version;
    const prevParts = prev.version.split(",");
    const curParts = version.split(",");
    const relatedTableChanged =
      curParts.length !== prevParts.length ||
      curParts.slice(1).some((part, idx) => part !== prevParts[idx + 1]);
    const onlySelfVersion = onlyVersionChanged && !relatedTableChanged;

    const canSkipSelfEcho = (): boolean => {
      if (!onlySelfVersion) return false;
      const { meta: curMeta, view: curView, loaded: isLoaded } = metaViewRef.current;
      if (!curMeta || !curView || !isLoaded || !snapshot.current.rows.length) return false;
      if (search.trim()) return false;
      const edited = lastLocalColsRef.current;
      if (!edited.size || lastLocalSeqRef.current <= 0) return false;
      const latestSeq = useTablesVersion.getState().tableSeq[id] || getTablesSeq();
      if (latestSeq <= 0 || latestSeq > lastLocalSeqRef.current) return false;
      if (curView.sorts.some((s) => edited.has(s.column))) return false;
      if (curView.filters.some((f) => edited.has(f.column))) return false;
      if (curView.filterGroups?.some((g) => g.filters.some((f) => edited.has(f.column)))) return false;
      for (const c of curMeta.columns) {
        if (c.type !== "formula") continue;
        if (!c.formula || c.sheetOps) return false;
        for (const cid of edited) {
          const colName = curMeta.columns.find((x) => x.id === cid)?.name;
          if (c.formula.includes(cid) || (colName && c.formula.includes(`{${colName}}`))) return false;
        }
      }
      return true;
    };

    if (canSkipSelfEcho()) return;

    if (!onlySelfVersion) setPaging(true);
    // Coalesce rapid version-triggered updates (80ms) and avoid overlapping full-page loops.
    const delay = search ? 250 : onlySelfVersion ? 80 : snapshot.current.rows.length ? 80 : 0;
    const h = setTimeout(() => {
      if (canSkipSelfEcho()) {
        setPaging(false);
        return;
      }
      lastLocalColsRef.current.clear();
      void loadRows();
    }, delay);
    return () => { clearTimeout(h); reqRef.current++; };
  }, [id, loadRows, version, search, fxVersion, schemaRefresh]);
  useEffect(() => {
    summaryReqRef.current++;
    setSelected(new Set());
    setRows([]);
    setTotal(0);
    setLoaded(false);
    setRowError(null);
    setSummaries({});
    setRangeInfo(null);
  }, [id, view?.id, viewKey, search]);

  // 视图改了：先在本地生效，停一会儿再存到服务器
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const setView = (patch: Partial<TableView>) => {
    if (!meta || !view) return;
    const views = meta.views.map((v) => (v.id === view.id ? { ...v, ...patch } : v));
    setMeta({ ...meta, views });
    clearTimeout(saveTimer.current);
    pendingViews.current=views;
    const persist=()=>{
      writes.current=writes.current.then(async()=>{
        if (pendingViews.current!==views) return;
        try {
          const saved = await Tables.update(id,{views});
          setMeta((m) => (m && saved.seq > m.seq
            ? { ...saved, columns: JSON.stringify(m.columns) === JSON.stringify(saved.columns) ? m.columns : saved.columns, views: pendingViews.current ?? saved.views }
            : m));
        }
        catch(e) {
          toast(errorText(e),undefined,{error:true});
          if (pendingViews.current===views) useTablesVersion.getState().bump(id);
        } finally {
          if (pendingViews.current===views) pendingViews.current=undefined;
        }
      });
    };
    if (patch.paint || "summaries" in patch || "frozen" in patch || "frozenCols" in patch || "frozenRows" in patch || "wrap" in patch ||
        "layout" in patch || "groupBy" in patch || "condFormats" in patch || "charts" in patch ||
        "filterGroups" in patch) persist();
    else saveTimer.current=setTimeout(persist,500);
  };
  const setColumnSummary = (colId: string, fn: SummaryFn | null) => {
    if (!view) return;
    const next: Record<string, SummaryFn> = { ...(view.summaries ?? {}) };
    if (fn) next[colId] = fn;
    else delete next[colId];
    setView({ summaries: Object.keys(next).length ? next : undefined });
    refreshSummaries(next);
  };
  const toggleColumnWrap = (colId: string) => {
    if (!view) return;
    const next: Record<string, boolean> = { ...(view.wrap ?? {}) };
    if (next[colId]) delete next[colId];
    else next[colId] = true;
    setView({ wrap: Object.keys(next).length ? next : undefined });
  };
  const paint=useTablePaint(view?.paint,next=>setView({paint:next}),selected,()=>{setSelecting(false);setMerging(false);});
  const setViews = async (views: TableView[], select?: string): Promise<boolean> => {
    if (!meta) return false;
    // The new snapshot already includes pending width/filter changes.
    clearTimeout(saveTimer.current);
    pendingViews.current=undefined;
    await writes.current;
    try {
      const m = await Tables.update(id, { views });
      setMeta(m);
      if (select) setViewId(m.views.find((v) => v.id === select)?.id ?? m.views[m.views.length - 1].id);
      return true;
    } catch (e) { toast(errorText(e), undefined, { error: true }); return false; }
  };

  const columns = useMemo(() => (meta && view ? meta.columns.filter((c) => !view.hidden.includes(c.id)) : []), [meta, view]);

  const replaceRow = (r: RowOut) => setRows((list) => list.map((x) => (x.id === r.id && x.rev <= r.rev ? withUnsaved(r) : x)));
  const replaceRows = (updated: RowOut[]) => {
    if (!updated.length) return;
    const byId = new Map(updated.map((r) => [r.id, r]));
    setRows((list) => list.map((x) => {
      const next = byId.get(x.id);
      return next && x.rev <= next.rev ? withUnsaved(next) : x;
    }));
  };
  // 改一格：先把新值显示出来，再等保存的结果。App 里一次保存要读写整个本机库、再和服务器同步，
  // 等它回来才显示的话每改一格都要停一下。还没保存完的值记在 unsaved 里，这期间重新取回来的行也盖上它，
  // 不会闪回旧值；保存失败就撤掉并重新取。只有显示出来和保存后一样的类型才这样做，别的照旧等结果。
  const save = async (rowId: string, colId: string, value: unknown) => {
    const shown = optimisticValue(meta?.columns.find((c) => c.id === colId), value);
    const mark = {};
    if (shown !== undefined) {
      let cells = unsaved.current.get(rowId);
      if (!cells) unsaved.current.set(rowId, cells = new Map());
      cells.set(colId, { value: shown, mark });
      setRows((list) => list.map(withUnsaved));
    }
    const settle = () => {
      const cells = unsaved.current.get(rowId);
      if (cells?.get(colId)?.mark !== mark) return false;
      cells.delete(colId);
      if (!cells.size) unsaved.current.delete(rowId);
      return true;
    };
    const request = Tables.updateRows(id, [{ id: rowId, values: { [colId]: value } }]);
    saving.current.add(request);
    try {
      const res = await request;
      settle();
      replaceRows(res.rows);
      if (typeof res.seq === "number") setSourceSeq(res.seq);
      recordLocalEdit(res.seq, [colId]);
      pushUndo(res.logIds);
      if (view?.summaries && Object.keys(view.summaries).length) refreshSummaries();
    } catch (e) {
      if (shown !== undefined && settle()) void loadRows();
      toast(errorText(e), undefined, { error: true });
    } finally { saving.current.delete(request); }
  };
  const saveStrict = async (rowId: string, colId: string, value: unknown, expectedRev?: number): Promise<{ row?: RowOut; seq?: number }> => {
    const res = await Tables.updateRows(id, [{ id: rowId, values: { [colId]: value }, ...(expectedRev !== undefined ? { expectedRev } : {}) }]);
    replaceRows(res.rows);
    if (typeof res.seq === "number") setSourceSeq(res.seq);
    recordLocalEdit(res.seq, [colId]);
    pushUndo(res.logIds);
    if (view?.summaries && Object.keys(view.summaries).length) refreshSummaries();
    return { row: res.rows[0], seq: res.seq };
  };
  const saveBatch = async (
    updates: { id: string; values: Record<string, unknown> }[],
    inserts: Record<string, unknown>[] = [],
    message?: string,
  ): Promise<boolean> => {
    if (!updates.length && !inserts.length) return false;
    try {
      const allLogs: number[] = [];
      if (updates.length && inserts.length) {
        const res = await Tables.batchWriteRows(id, { updates, inserts });
        if (res.updated.length) replaceRows(res.updated);
        if (res.inserted.length) {
          setRows((list) => {
            const seen = new Set(list.map((r) => r.id));
            const added = res.inserted.filter((r) => !seen.has(r.id));
            return added.length ? [...list, ...added] : list;
          });
          setTotal((n) => n + res.inserted.length);
          setTableRows((n) => (n !== null ? n + res.inserted.length : n));
        }
        allLogs.push(...res.logIds);
      } else if (updates.length) {
        const res = await Tables.updateRows(id, updates);
        replaceRows(res.rows);
        if (typeof res.seq === "number") setSourceSeq(res.seq);
        const editedCols = [...new Set(updates.flatMap((u) => Object.keys(u.values)))];
        recordLocalEdit(res.seq, editedCols);
        allLogs.push(...res.logIds);
      } else if (inserts.length) {
        const res = await Tables.insert(id, inserts);
        if (res.logIds?.length) allLogs.push(...res.logIds);
        setRows((list) => {
          const seen = new Set(list.map((r) => r.id));
          const added = res.rows.filter((r) => !seen.has(r.id));
          return added.length ? [...list, ...added] : list;
        });
        setTotal((n) => n + res.rows.length);
        setTableRows((n) => (n !== null ? n + res.rows.length : n));
      }
      pushUndo(allLogs);
      if (view?.summaries && Object.keys(view.summaries).length) refreshSummaries();
      if (message) toast(message);
      return true;
    } catch (e) {
      toast(errorText(e), undefined, { error: true });
      return false;
    }
  };
  const undo = useCallback(async () => {
    if (steps.current.busy || !steps.current.undo.length) return;
    const frame = steps.current.undo[steps.current.undo.length - 1];
    setUndoBusy(true);
    try {
      const res = await Tables.restoreLogs(id, frame.ids, frame.source);
      setUndoStack((s) => s.slice(0, -1));
      if (res.logIds.length) setRedoStack((s) => [...s.slice(-39), { source: frame.source, ids: res.logIds }]);
      void loadRows();
    } catch (e) {
      setUndoStack((s) => s.slice(0, -1));
      toast(errorText(e), undefined, { error: true });
      void loadRows();
    } finally {
      setUndoBusy(false);
    }
  }, [id, loadRows]);
  const redo = useCallback(async () => {
    if (steps.current.busy || !steps.current.redo.length) return;
    const frame = steps.current.redo[steps.current.redo.length - 1];
    setUndoBusy(true);
    try {
      const res = await Tables.restoreLogs(id, frame.ids, frame.source);
      setRedoStack((s) => s.slice(0, -1));
      if (res.logIds.length) setUndoStack((s) => [...s.slice(-39), { source: frame.source, ids: res.logIds }]);
      void loadRows();
    } catch (e) {
      setRedoStack((s) => s.slice(0, -1));
      toast(errorText(e), undefined, { error: true });
      void loadRows();
    } finally {
      setUndoBusy(false);
    }
  }, [id, loadRows]);
  const undoRedo = useRef({ undo, redo });
  undoRedo.current = { undo, redo };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.altKey) return;
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const el = e.target as HTMLElement | null;
      // 回车、Tab 跳进下一格时输入框已经打开；还没在里面改过字的话，撤销的是表格上一步（和没打开输入框一样），
      // 改过字就是输入框自己的撤销。
      const editor = el?.closest<HTMLElement>(".dt-input[data-pristine]");
      if (!editor && el?.closest("input, textarea, select, [contenteditable='true'], .modal-scrim")) return;
      const key = e.key.toLowerCase();
      const step = key === "z" && !e.shiftKey ? "undo" : (key === "z" && e.shiftKey) || (key === "y" && !e.metaKey) ? "redo" : null;
      if (!step) return;
      const waiting = [...saving.current];
      if (!steps.current[step].length && !(step === "undo" && waiting.length)) return;
      e.preventDefault();
      if (editor) {
        const cell = editor.closest<HTMLElement>("td");
        editor.blur();
        cell?.focus({ preventScroll: true });
      }
      if (!waiting.length) { void undoRedo.current[step](); return; }
      // 刚改的那一格还在保存：等它回来、记进撤销记录之后再撤销
      void Promise.allSettled(waiting).then(() => undoRedo.current[step]());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const creatingRow=useRef(false);
  const [deleting,setDeleting]=useState(false);
  const addRow = async (extraValues?: Record<string, unknown>) => {
    if(creatingRow.current)return;
    if (!meta || !view) return;
    // 新行先带上默认值与「等于」筛选的值，免得刚加的行被筛掉
    const values: Record<string, unknown> = {};
    for (const c of meta.columns) {
      if (c.defaultValue !== undefined && !isReadOnlyColumn(c)) values[c.id] = c.defaultValue;
    }
    if (view.match !== "any") {
      for (const f of view.filters) {
        const c = meta.columns.find((x) => x.id === f.column);
        if (!c || f.op !== "eq" || isReadOnlyColumn(c) || f.value === undefined || f.value === "") continue;
        if (c.type === "date" && typeof f.value === "string" && /today/i.test(f.value)) continue;
        values[c.id] = c.type === "multi" || c.type === "relation" ? [f.value] : f.value;
      }
    }
    if (extraValues) {
      for (const [k, v] of Object.entries(extraValues)) {
        if (v !== undefined) values[k] = v;
      }
    }
    const missingRequired = meta.columns.some((c) => c.required && !isReadOnlyColumn(c) && (values[c.id] === undefined || values[c.id] === null || values[c.id] === ""));
    const now=Date.now();
    const draft:RowOut={id:"",rev:0,seq:0,created:now,mtime:now,links:{},values:values as RowOut["values"]};
    if (missingRequired) {
      setRowDialog({
        draft,
        deferred: true,
        onCreate: async (vals) => {
          const result = await Tables.insert(id, [vals]);
          pushUndo(result.logIds);
          const row = result.rows[0];
          if (!snapshot.current.rows.some((r) => r.id === row.id)) {
            setRows((list) => (list.some((r) => r.id === row.id) ? list : [...list, row]));
            setTotal((n) => n + 1);
            setTableRows((n) => (n !== null ? n + 1 : n));
          }
          if (view.summaries && Object.keys(view.summaries).length) refreshSummaries();
          return row;
        },
      });
      return;
    }
    creatingRow.current=true;
    const ready=Tables.insert(id,[values]).then(result=>{
      pushUndo(result.logIds);
      return result.rows[0];
    });
    const creating={draft,ready};
    setRowDialog(creating);
    try {
      const row=await ready;
      // The change notification may have refreshed the page before the response.
      if(!snapshot.current.rows.some(r=>r.id===row.id)){
        setRows(list=>list.some(r=>r.id===row.id)?list:[...list,row]);
        setTotal(n=>n+1);
        setTableRows((n) => (n !== null ? n + 1 : n));
      }
      if (view.summaries && Object.keys(view.summaries).length) refreshSummaries();
    } catch (e) {
      setRowDialog(old=>old===creating?null:old);
      toast(errorText(e), undefined, { error: true });
    } finally { creatingRow.current=false; }
  };

  const deleteSelected = async (selection=selected) => {
    const ids = [...selection];
    if (!ids.length) return;
    const chosen = rows.filter(row => selection.has(row.id));
    if (chosen.length !== ids.length) return toast(t("所选行已变化，请重新选择"));
    if (!await confirm.ask(t("删除选中的 {n} 行？", { n: ids.length }), { body: t("之后可以在「更多 → 修改记录」里恢复。"), confirm: t("删除"), danger: true })) return;
    try {
      if (snapshot.current.selected !== selected || snapshot.current.rows !== rows) {
        toast(t("所选行已变化，请重新选择"));
        return;
      }
      setDeleting(true);
      const res = await Tables.deleteRows(id, chosen, sourceSeq);
      pushUndo(res.logIds);
      setSelected(new Set());
      if(snapshot.current.rows===rows){
        setRows(list=>list.filter(r=>!selection.has(r.id)));
        setTotal(n=>Math.max(0,n-ids.length));
        setTableRows((n) => (n !== null ? Math.max(0, n - ids.length) : n));
      }
      if (view?.summaries && Object.keys(view.summaries).length) refreshSummaries();
    } catch (e) { toast(errorText(e)); void loadRows(); }
    finally { setDeleting(false); }
  };

  /// 复制 ```view 块，贴到笔记里就显示这张表（这个视图）
  const copyEmbed = (v?: TableView) => {
    if (!meta) return;
    const src = viewSource(tableViewSpec(meta.id, v?.id));
    navigator.clipboard.writeText(src).then(() => toast(t("已复制，粘贴到笔记里就会显示这张表"))).catch((e) => toast(errorText(e)));
  };

  const openCampaign = () => {
    const snapshot = rows.filter(r=>selected.has(r.id));
    if (snapshot.length!==selected.size) { toast(t("所选行已变化，请重新选择")); return; }
    setMailStep(1);
    setMailParentCampaign("");
    setMailRows(snapshot);
  };
  const openCompose = (step = 1, ids?: string[], parentCampaign?: string) => {
    const targetIds = ids ? new Set(ids) : selected;
    const snapshot = rows.filter(r => targetIds.has(r.id));
    if (!snapshot.length) { toast(t("请先勾选要撰写邮件的行")); return; }
    setAgentOpen(false);
    setComposeState({ rows: snapshot, step, parentCampaign });
  };
  const moreMenu = (el: HTMLElement) => {
    if (!meta || !view) return;
    ctx.open(el, [
      ...(tableHost.agent && canMakeApp() ? [{ label:t("做成小应用"), icon:Sparkles, run: async () => {
        const rows = Array.from(selected);
        if(rows.length>50){toast(t("最多选择 50 行，请减少选中行或取消选择后使用整个视图"));return;}
        try {
          // Device-only app bindings refer to this browser's SQLite sequence.
          if(sourceSeq===undefined)throw Error(t("请等待表格加载完成"));
          const seq = auth.localLibrary ? sourceSeq : await tableSource(id, view, rows, sourceSeq);
          openApps({kind:"table",binding:{id,name:meta.name,view:view.id,rows,seq},viewName:view.name});
        } catch (e) { toast(errorText(e)); }
      } }] : []),
      ...(tableHost.agent && !auth.demoReader ? [{ label: t("邮件活动"), icon: Mail, run: openCampaign }] : []),
      ...(!auth.localLibrary && tableHost.canShare?.() !== false ? [{ label: t("链接分享"), icon: Link2, run: async () => {
        try {
          await tableSource(id, view, [], sourceSeq);
          const source = id + ":" + view.id;
          if (tableHost.share) tableHost.share(source);
          else setShareSource(source);
        } catch (e) { toast(errorText(e)); }
      } }] : []),
      ...(!auth.localLibrary && !auth.demoReader ? [
        { label: t("收集表单"), icon: ClipboardList, run: () => setFormOpen(true) },
        { label: t("自动化规则"), icon: Zap, run: () => setAutoOpen(true) },
      ] : []),
      { label: t("嵌入到笔记"), icon: FileText, run: () => copyEmbed(view ?? undefined) },
      { label:t("导出表格定义（不含记录）"),icon:Download,run:()=>void Tables.download(id,"table.json",undefined,meta.name).catch(e=>toast(errorText(e))) },
      {label:t("导出原生工作簿（.ardelva）"),icon:Download,run:()=>void Tables.download(id,"ardelva",undefined,bookName).catch(e=>toast(errorText(e)))},
      {label:meta.workbook?t("导出整个工作簿"):t("导出 Excel"),icon:Download,run:()=>void Tables.download(id,"xlsx",undefined,bookName).catch(e=>toast(errorText(e)))},
      { label: t("导出当前视图 Excel"), icon: Download, run: () => void Tables.download(id, "xlsx", view?.id, meta.name).catch((e) => toast(errorText(e))) },
      { label: t("导出 CSV"), icon: Download, run: () => void Tables.download(id, "csv", view?.id, meta.name).catch((e) => toast(errorText(e))) },
      { label: t("从 CSV / Excel 追加行"), icon: Upload, run: () => file.current?.click() },
      ...(tableHost.agent || tableHost.askAgent ? [{ label: t("让助理添加行…"), icon: Sparkles, run: () => {
        if (tableHost.agent) setAddRows(true);
        else void tableSource(id, view, [], sourceSeq).then(seq => tableHost.askAgent?.({ seq, id, name: meta.name, view: view.id, viewName: view.name, rows: [], addPrompt: extractPrompt(meta, "", false) })).catch(e => toast(errorText(e)));
      } }] : []),
      "-",
      { label: t("修改记录"), icon: History, run: () => setHistory({}) },
      { label: t("移动到文件夹…"), run:()=>setMove(meta.workbook?.folder??"") },
      { label: t("改名"), icon: Pencil, run: () => setEditingName(true) },
      {
        label: meta.workbook ? t("删除整个工作簿") : t("删除表格"), icon: Trash2, danger: true, run: async () => {
          const book=meta.workbook;
          const title=book?t("删除整个工作簿「{name}」？",{name:book.name}):t("删除表格「{name}」？",{name:meta.name});
          const body=book?t("全部 {n} 张工作表将一起移入回收站，30 天内可整本恢复。其他表中指向它们的关联列会删除，引用它们的轻应用可能无法运行。",{n:sheets.length}):
            t("会放进回收站，30 天内可以在表格列表里恢复。别的表关联到它的列会一起删除。");
          if(!await confirm.ask(title,{body,confirm:book?t("删除整个工作簿"):t("删除"),danger:true}))return;
          try {
            if(book)await Tables.removeBook(id,sheets.map(s=>s.id));
            else await Tables.remove(id);
            navigate("/tables",{replace:true});
          } catch(e){toast(errorText(e));}
        },
      },
    ]);
  };

  const viewMenu = (el: HTMLElement, v: TableView) => {
    if (!meta) return;
    const isDefault = v.id === meta.views[0]?.id;
    ctx.open(el, [
      { label: t("改名"), icon: Pencil, run: () => setRenamingView({ id: v.id, name: v.name }) },
      { label: t("嵌入到笔记"), icon: FileText, run: () => copyEmbed(v) },
      { label: t("复制视图"), icon: Copy, run: () => void setViews([...meta.views, { ...v, id: "", name: t("{name} 副本", { name: v.name }) }], "") },
      { label: t("删除视图"), icon: Trash2, danger: true, disabled: meta.views.length <= 1 || isDefault, run: async () => {
        if (isDefault) return;
        if (!(await confirm.ask(t("删除视图「{name}」？", { name: v.name }), { body: t("该视图的筛选、排序和列布局将被永久删除。"), confirm: t("删除"), danger: true }))) return;
        await setViews(meta.views.filter((x) => x.id !== v.id));
        setViewId(null);
      } },
    ]);
  };

  const ordered = !view?.sorts.length && !view?.filters.length && !(view?.filterGroups?.length) && !search.trim();
  const activeFrozenCols = useMemo(
    () =>
      computeFrozenColumns(columns, view?.widths, defaultWidth, {
        frozen: view?.frozen,
        frozenCols: view?.frozenCols,
        narrow: density.touch || isMobile,
        indexWidth: 44,
      }),
    [columns, view?.widths, view?.frozen, view?.frozenCols, density.touch, isMobile],
  );
  const pinnedColSet = useMemo(() => new Set(activeFrozenCols.ids), [activeFrozenCols.ids]);
  const pinnedRowSet = useMemo(() => new Set(view?.frozenRows ?? []), [view?.frozenRows]);
  const togglePinColumn = (colId: string) => {
    if (!view || !meta) return;
    const nextSet = new Set(activeFrozenCols.ids);
    if (nextSet.has(colId)) {
      nextSet.delete(colId);
    } else {
      if (nextSet.size >= MAX_FROZEN_COLS) {
        toast(t("最多锁定 {n} 列", { n: MAX_FROZEN_COLS }));
        return;
      }
      nextSet.add(colId);
    }
    const orderedIds = meta.columns.map((c) => c.id).filter((cid) => nextSet.has(cid));
    if (orderedIds.length === 0) setView({ frozen: 0, frozenCols: undefined });
    else setView({ frozen: undefined, frozenCols: orderedIds });
  };
  const togglePinRow = (rowId: string) => {
    if (!view) return;
    const cur = view.frozenRows ?? [];
    if (cur.includes(rowId)) {
      const next = cur.filter((id) => id !== rowId);
      setView({ frozenRows: next.length ? next : undefined });
      return;
    }
    if (cur.length >= MAX_FROZEN_ROWS) {
      toast(t("最多锁定 {n} 行", { n: MAX_FROZEN_ROWS }));
      return;
    }
    setView({ frozenRows: [...cur, rowId] });
  };
  const arrange=useArrange({id,table:meta,columns,rows,total,selected,
    ordered,open:setRowDialog,
    remove:ids=>void deleteSelected(ids),inserted:setInserted,refresh:()=>refreshSchema(n=>n+1),setMeta,
    pinnedRows:pinnedRowSet,onTogglePinRow:togglePinRow,onUndo:pushUndo});
  useEffect(()=>{setMerging(false);paint.setActive(false);},[view?.id,viewKey,search]);
  if (missing) {
    return <>
      <TopBar menu={menu} title={t("表格")} />
      <div className="page"><div className="empty">{t("这张表格不存在或已删除。")} <Link href="/tables">{t("返回表格列表")}</Link></div></div>
    </>;
  }
  if (!meta || !view) return <><TopBar menu={menu} title={t("表格")} /><div className="page"><div className="empty">{error ?? t("正在载入…")}</div></div></>;

  const filterCount = view.filters.length + (view.filterGroups?.reduce((n, g) => n + g.filters.length, 0) ?? 0), sortCount = view.sorts.length, hiddenCount = view.hidden.length;
  const viewLayout = view.layout ?? "grid";
  const layout = isMobile && (viewLayout === "grid" || viewLayout === "cards") && mobileView ? mobileView : viewLayout;
  const toggleMobileLayout = () => {
    const next: "grid" | "cards" = layout === "cards" ? "grid" : "cards";
    setMobileView(next);
    try { localStorage.setItem(mobileKey, next); } catch {}
    if (next !== "grid") { setMerging(false); paint.setActive(false); setPop(null); }
  };
  const condCount = view.condFormats?.length ?? 0;
  const gridGroupCol = layout === "grid" && view.groupBy ? meta.columns.find((c) => c.id === view.groupBy) : undefined;
  const groupLabel = gridGroupCol ? t("按 {name} 分组", { name: gridGroupCol.name }) : t("分组");
  const filterLabel=filterCount ? t("{n} 个筛选", { n: filterCount }) : t("筛选");
  const sortLabel=sortCount ? t("{n} 个排序", { n: sortCount }) : t("排序");
  const hiddenLabel=hiddenCount ? t("隐藏了 {n} 列", { n: hiddenCount }) : t("列");
  const toggleMerge = () => {
    const next = !merging;
    if (next) { setSelecting(false); paint.setActive(false); }
    setMerging(next);
  };
  const hasWrap = columns.some((c) => !!view.wrap?.[c.id]);
  const effectiveRowHeight = hasWrap ? Math.max(density.height, 56) : density.height;
  const hasCustomPin = activeFrozenCols.explicit || pinnedRowSet.size > 0;
  const frozenPresetCount = !activeFrozenCols.isContiguous
    ? -1
    : activeFrozenCols.ids.length;
  const switchLayout = (next: "grid" | "board" | "calendar" | "cards" | "stats") => {
    if (next === viewLayout && (!isMobile || !mobileView)) return;
    if (isMobile) {
      setMobileView(null);
      try { localStorage.removeItem(mobileKey); localStorage.removeItem(`ardelva.table.mobileView.${id}`); } catch {}
    }
    if (next !== "grid") { setMerging(false); paint.setActive(false); setPop(null); }
    if (next !== viewLayout) setView({ layout: next === "grid" ? undefined : next });
  };
  const groupableCols = meta.columns.filter((c) => c.type === "select" || c.type === "checkbox" || c.type === "text" || c.type === "date" || c.type === "relation");

  return (
    <>
      <TopBar menu={menu} title={
        <span className="dt-crumb"><Link href="/notes?tab=tables" onClick={() => showPersonal("tables")} className="dt-crumb-back"><ChevronLeft size={16} />{t("表格")}</Link><span className="dt-crumb-sep">/</span>
          {editingName
            ? <input className="input dt-name-input" autoFocus defaultValue={bookName}
              onBlur={async (e) => { setEditingName(false); const n = e.target.value.trim(); if (n && n !== bookName) { try { setMeta(await Tables.renameBook(id,n)); } catch (err) { toast(errorText(err)); } } }}
              onKeyDown={(e) => { if(e.nativeEvent.isComposing || e.keyCode===229)return;
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") { e.currentTarget.value=bookName; setEditingName(false); } }} />
            : <span className="dt-name" onDoubleClick={() => setEditingName(true)} title={t("双击改名")}>{bookName}</span>}
        </span>
      } />
      {move!==null && <Modal title={t("移动到文件夹…")} onClose={()=>setMove(null)} actions={<>
        <button className="btn ghost" onClick={()=>setMove(null)}>{t("取消")}</button>
        <button className="btn primary" disabled={moving} onClick={async()=>{
          setMoving(true);
          try {setMeta(await Tables.moveBook(id,move));setMove(null);}
          catch(e){toast(errorText(e));}finally{setMoving(false);}
        }}>{t("保存")}</button></>}>
        <label className="field"><span>{t("文件夹路径（可选）")}</span>
          <input className="input" autoFocus list="book-folders" value={move} onChange={e=>setMove(e.target.value)} placeholder={t("根目录")}/>
        </label>
        <datalist id="book-folders">{[...new Set(allTables.map(s=>s.workbook?.folder).filter(Boolean))].map(f=><option key={f} value={f}/>)}</datalist>
        <p className="hint">{t("用 / 分隔多级文件夹，留空移回根目录。整个工作簿会一起移动。")}</p>
      </Modal>}
      {shareSource && <ShareDialog target={{ kind: "table", source: shareSource }} close={() => setShareSource("")} />}
      {mailRows && (
        <MailCampaigns
          table={meta}
          rows={mailRows}
          sourceSeq={sourceSeq}
          initialStep={mailStep}
          initialParentCampaign={mailParentCampaign}
          onStartFollowup={(rowIds, step, parentCampaign) => {
            setSelected(new Set(rowIds));
            openCompose(step, rowIds, parentCampaign);
          }}
          close={() => setMailRows(undefined)}
        />
      )}
      <TablePage
        agent={
          tableHost.agent &&
          (composeState ? (
            <TableComposeDrawer
              table={meta}
              view={view}
              sourceSeq={sourceSeq}
              rows={composeState.rows.map((cr) => rows.find((r) => r.id === cr.id) ?? cr)}
              initialStep={composeState.step}
              onSave={saveStrict}
              onApprove={(targetRows, step) => {
                setComposeState(undefined);
                setMailStep(step);
                setMailParentCampaign(composeState.parentCampaign ?? "");
                setMailRows(targetRows);
              }}
              onClose={() => setComposeState(undefined)}
            />
          ) : (
            <TableAgentPanel
              visible={agentOpen}
              onConsumed={() => setAgentReq(null)}
              sourceSeq={sourceSeq}
              table={meta}
              view={view}
              selected={[...selected]}
              onClearSelected={() => setSelected(new Set())}
              onClose={() => setAgentOpen(false)}
              request={agentReq}
            />
          ))
        }
      >
        <div className="dt-controls">
        <div className="dt-views">
          <button className="btn ghost sm dt-select-mode" aria-pressed={selecting||!!selected.size}
            onClick={()=>{
              const next=!selecting&&!selected.size;
              if(next){setMerging(false);paint.setActive(false);}
              setSelecting(next);
              setSelected(new Set());
            }}>
            {selecting||selected.size?t("完成选择"):t("选择行")}
          </button>
          {meta.views.map((v) => (
            <div key={v.id} className="dt-view-group">
            <button aria-pressed={v.id===view.id} className={`dt-view ${v.id === view.id ? "on" : ""}`} onClick={() => { setViewId(v.id); }}
              onContextMenu={(e) => { e.preventDefault(); viewMenu(e.currentTarget, v); }}>
              {v.name}
            </button>
            {v.id === view.id && <button className="dt-view-more" aria-label={t("视图选项：{name}", { name: v.name })} onClick={e=>viewMenu(e.currentTarget,v)}><Ellipsis size={14}/></button>}
            </div>
          ))}
          <button className="icon-btn xs" title={t("新建视图")} aria-label={t("新建视图")} onClick={() => void setViews([...meta.views, { id: "", name: t("视图 {n}", { n: meta.views.length + 1 }), filters: [], sorts: [], hidden: [] }], "")}><Plus size={14} /></button>
          <span className="dt-space" />
          <div className="dt-layout-switch segmented" role="group" aria-label={t("视图布局")}>
            {([
              { id: "grid" as const, icon: Table2, label: t("表格") },
              { id: "board" as const, icon: Kanban, label: t("看板") },
              { id: "calendar" as const, icon: CalIcon, label: t("日历") },
              { id: "cards" as const, icon: LayoutGrid, label: t("卡片") },
              { id: "stats" as const, icon: BarChart3, label: t("仪表盘") },
            ]).map((item) => {
              const Icon = item.icon;
              return (
                <button key={item.id} type="button" data-layout={item.id} className={layout === item.id ? "on" : ""}
                  aria-pressed={layout === item.id} title={item.label} onClick={() => switchLayout(item.id)}>
                  <Icon size={13} /><span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="dt-toolbar">
          {isMobile && (viewLayout === "grid" || viewLayout === "cards") && (
            <button
              type="button"
              className="btn sm ghost dt-mobile-layout-btn"
              aria-label={layout === "cards" ? t("切到表格") : t("切到卡片")}
              title={layout === "cards" ? t("切到表格") : t("切到卡片")}
              onClick={toggleMobileLayout}
            >
              {layout === "cards" ? <Table2 size={14} /> : <LayoutGrid size={14} />}
              <span>{layout === "cards" ? t("表格") : t("卡片")}</span>
            </button>
          )}
          <button aria-label={filterLabel} title={filterLabel} className={`btn sm ${filterCount ? "dt-active" : "ghost"}`} onClick={(e) => setPop({ kind: "filter", anchor: e.currentTarget })}><ListFilter size={14} /><span className="dt-tool-label">{filterLabel}</span></button>
          <button aria-label={sortLabel} title={sortLabel} className={`btn sm ${sortCount ? "dt-active" : "ghost"}`} onClick={(e) => setPop({ kind: "sort", anchor: e.currentTarget })}><ArrowUpDown size={14} /><span className="dt-tool-label">{sortLabel}</span></button>
          {layout === "grid" && (
            <button aria-label={groupLabel} title={groupLabel} className={`btn sm ${gridGroupCol ? "dt-active" : "ghost"}`} onClick={(e) => setPop(pop?.kind === "group" ? null : { kind: "group", anchor: e.currentTarget })}>
              <Layers size={14} /><span className="dt-tool-label">{groupLabel}</span>
            </button>
          )}
          <button aria-label={hiddenLabel} title={hiddenLabel} className={`btn sm ${hiddenCount ? "dt-active" : "ghost"}`} onClick={(e) => setPop({ kind: "fields", anchor: e.currentTarget })}><EyeOff size={14} /><span className="dt-tool-label">{hiddenLabel}</span></button>
          <div className="dt-search">
            <Search size={14} />
            <input aria-label={t("搜索")} value={search} onChange={(e) => { setSearch(e.target.value); }} placeholder={t("搜索")} />
            {search && <button className="icon-btn xs" onClick={() => setSearch("")} aria-label={t("清除")}><X size={12} /></button>}
          </div>
          <span className="dt-space" />
          {(undoStack.length > 0 || redoStack.length > 0) && <>
            <button className="icon-btn" disabled={undoBusy || !undoStack.length} title={t("撤销")} aria-label={t("撤销")} onClick={() => void undo()}><Undo2 size={15} /></button>
            <button className="icon-btn" disabled={undoBusy || !redoStack.length} title={t("重做")} aria-label={t("重做")} onClick={() => void redo()}><Redo2 size={15} /></button>
          </>}
          {merging && <button className="icon-btn dt-active" aria-label={t("合并或拆分单元格")} title={t("合并或拆分单元格")} aria-pressed={true} onClick={()=>setMerging(false)}><Combine size={16}/></button>}
          {paint.active && <button className="icon-btn dt-paint" aria-label={t("颜色与对齐")} title={t("颜色与对齐")} aria-pressed={true} onClick={()=>paint.setActive(false)}><Palette size={16}/></button>}
          <button aria-label={t("格式")} title={t("格式")} aria-expanded={pop?.kind === "format"}
            className={`btn sm ${merging || paint.active || density.mode !== "standard" || hasCustomPin || condCount > 0 ? "dt-active" : "ghost"}`}
            onClick={(e) => setPop(pop?.kind === "format" ? null : { kind: "format", anchor: e.currentTarget })}>
            <SlidersHorizontal size={14} /><span className="dt-tool-label">{t("格式")}</span>
          </button>
          {tableHost.agent && !auth.demoReader && selected.size>0 && <button className="btn sm ghost" title={t("撰写邮件")} onClick={()=>openCompose(1)}><Mail size={14}/>{t("撰写邮件")}</button>}
          {tableHost.agent && !auth.demoReader && selected.size>0 && <button className="icon-btn" title={t("邮件活动")} aria-label={t("邮件活动")} onClick={openCampaign}><Mail size={16}/></button>}
          {selected.size > 0 && <button className="btn sm ghost" onClick={() => setBulkEditOpen(true)}><Pencil size={14} />{t("批量修改")}</button>}
          {selected.size > 0 && <button className="btn sm danger" disabled={deleting} aria-busy={deleting} onClick={()=>void deleteSelected()}><Trash2 size={14} />{t("删除 {n} 行", { n: selected.size })}</button>}
          <button className="btn sm primary dt-add-row" onClick={() => void addRow()}><Plus size={14} />{t("新建行")}</button>
          {tableHost.agent && <button className={`icon-btn ai-btn ${agentOpen ? "on" : ""}`} title={t("问助理")} aria-label={t("问助理")} aria-pressed={agentOpen} onClick={() => setAgentOpen(!agentOpen)}><Sparkles size={16} /></button>}
          {!tableHost.agent && tableHost.askAgent && <button className="icon-btn ai-btn" title={t("问助理")} aria-label={t("问助理")}
            onClick={() => {
              const rows=[...selected];
              void tableSource(meta.id,view,rows,sourceSeq).then(seq=>tableHost.askAgent!({
                seq,id:meta.id,name:meta.name,view:view.id,viewName:view.name,rows
              })).catch(e=>toast(errorText(e)));
            }}><Sparkles size={16} /></button>}
          <button className="icon-btn" onClick={(e) => moreMenu(e.currentTarget)} aria-label={t("更多")} title={t("更多")}><Ellipsis size={16} /></button>
          <input ref={file} type="file" accept=".csv,.tsv,.txt,.xlsx" hidden onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            try {
              const r = await Tables.importInto(id, f);
              toast([t("已追加 {n} 行", { n: r.added }), r.skippedCells ? t("{n} 个格子的值不合格，留空了", { n: r.skippedCells }) : "", r.unknownColumns.length ? t("跳过了表里没有的列：{cols}", { cols: r.unknownColumns.join(", ") }) : ""].filter(Boolean).join(lang === "zh" ? "；" : "; "));
            } catch (err) { toast(errorText(err)); }
          }} />
        </div>
        </div>
        {arrange.node}
        {paint.dialog}
        {meta.description && <p className="dt-desc">{meta.description}</p>}
        {suggestions.length > 0 && <SuggestionBar tableId={id} list={suggestions} onDone={(sid) => setSuggestions((l) => l.filter((x) => x.id !== sid))} onOpenRow={setRowDialog} />}
        {(loaded || !rowError) && layout === "board" && (
          <BoardView table={meta} view={view} columns={columns} rows={rows}
            total={total} more={!rowError && rows.length < total} paging={paging} onLoadMore={() => void loadRows({ rows, seq: sourceSeq })}
            onSave={save} onOpenRow={(rid) => setRowDialog(rid)} onAddRowWith={(vals) => addRow(vals)}
            onChangeGroupBy={(colId) => setView({ groupBy: colId })} />
        )}
        {(loaded || !rowError) && layout === "calendar" && (
          <CalendarView table={meta} view={view} columns={columns} rows={rows}
            total={total} more={!rowError && rows.length < total} paging={paging} onLoadMore={() => void loadRows({ rows, seq: sourceSeq })}
            onSave={save} onOpenRow={(rid) => setRowDialog(rid)} onAddRowWith={(vals) => addRow(vals)}
            onChangeGroupBy={(colId) => setView({ groupBy: colId })} />
        )}
        {(loaded || !rowError) && layout === "cards" && (
          <CardsView table={meta} view={view} columns={columns} rows={rows}
            total={total} more={!rowError && rows.length < total} paging={paging} onLoadMore={() => void loadRows({ rows, seq: sourceSeq })}
            selected={selected} setSelected={setSelected}
            onOpenRow={(rid) => setRowDialog(rid)} onAddRow={() => void addRow()} />
        )}
        {(loaded || !rowError) && layout === "stats" && (
          <StatsView table={meta} view={view} columns={columns} rows={rows} total={total} search={search} summaries={summaries}
            onAddChart={() => setChartOpen(true)}
            onRemoveChart={(cid) => {
              const next = (view.charts ?? []).filter((x) => x.id !== cid);
              setView({ charts: next.length ? next : undefined });
            }} />
        )}
        {(loaded || !rowError) && layout === "grid" && <Grid density={density.mode} narrow={density.touch || isMobile} total={total} paging={paging} painting={paint.active} openPaint={paint.open} more={!paging && !rowError && rows.length>0 && rows.length<total
          ? ()=>void loadRows({rows,seq:sourceSeq}) : undefined} selecting={selecting} rowHeight={effectiveRowHeight} loaded={loaded} filtered={!!(filterCount || search)} table={meta} tables={allTables} view={view} columns={columns} rows={rows} selected={selected} setSelected={setSelected}
          summaries={summaries} onSetSummary={setColumnSummary} ordered={ordered}
          onSave={save} onSaveBatch={saveBatch} onOpenRow={(rid) => setRowDialog(rid)} onHistory={(rid) => setHistory({ row: rid })}
          onTogglePinRow={togglePinRow}
          onInsertRelative={async (anchorId, below) => {
            try {
              const res = await Tables.insert(id, [{}], below ? anchorId : null, below ? undefined : anchorId);
              pushUndo(res.logIds);
              setInserted(res.rows[0].id);
              refreshSchema((n) => n + 1);
            } catch (e) { toast(errorText(e), undefined, { error: true }); }
          }}
          onRangeInfo={setRangeInfo}
          rowMenu={arrange.rowMenu} drop={arrange.drop} onAddRow={() => void addRow()}
          inserted={inserted} doneInsert={()=>setInserted("")}
          merging={merging} finishMerge={merges=>{
            setMerging(false);
            if(merges)void setViews(meta.views.map(v=>v.id===view.id?{...v,merges}:v));
          }}
          onColumnMenu={(el, c) => paint.active ? paint.open({col:c.id,label:c.name}) : ctx.open(el, [
            ...(c.ai?.prompt && !auth.localLibrary && !auth.demoReader ? [{
              label: t("AI 批量填充空单元格"),
              icon: Sparkles,
              run: async () => {
                toast(t("正在用 AI 填充「{name}」…", { name: c.name }));
                try {
                  const res = await Tables.aiFillColumn(id, c.id, { onlyEmpty: true });
                  if (res.logIds.length) pushUndo(res.logIds, "server");
                  for (const r of res.rows) replaceRow(r);
                  if (view.summaries && Object.keys(view.summaries).length) refreshSummaries();
                  const issueCount = res.errors + (res.conflicts ?? 0);
                  if (res.filled > 0 && issueCount > 0) {
                    toast(t("AI 已填充 {n} 个单元格（{fail} 个失败或已变更跳过）", { n: res.filled, fail: issueCount }));
                  } else if (res.filled > 0) {
                    toast(t("AI 已填充 {n} 个单元格", { n: res.filled }));
                  } else if (res.errors > 0) {
                    toast(res.firstError || t("AI 填充失败（{n} 个错误）", { n: res.errors }), undefined, { error: true });
                  } else if ((res.conflicts ?? 0) > 0) {
                    toast(t("所选单元格在 AI 生成期间已修改，已保留最新内容"));
                  } else {
                    toast(t("没有需要填充的空单元格"));
                  }
                } catch (e) { toast(errorText(e), undefined, { error: true }); }
              },
            }] : []),
            { label: pinnedColSet.has(c.id) ? t("取消锁定这一列") : t("锁定这一列"), icon: pinnedColSet.has(c.id) ? PinOff : Pin, run: () => togglePinColumn(c.id) },
            { label:t("整列颜色与对齐"),icon:Palette,run:()=>paint.open({col:c.id,label:c.name}) },
            { label: view.wrap?.[c.id] ? t("取消自动换行") : t("自动换行"), icon: WrapText, run: () => toggleColumnWrap(c.id) },
            { label: t("编辑列"), icon: Pencil, run: () => setColDialog({ column: c }) },
            { label: t("升序排列"), icon: ArrowUp, run: () => setView({ sorts: [{ column: c.id }] }) },
            { label: t("降序排列"), icon: ArrowDown, run: () => setView({ sorts: [{ column: c.id, desc: true }] }) },
            { label: t("隐藏这一列"), icon: EyeOff, disabled: meta.columns[0]?.id === c.id, run: () => setView({ hidden: [...view.hidden, c.id] }) },
            { label:t("在左边插入列"),icon:Plus,run:()=>setColDialog({before:c.id}) },
            ...arrange.columnItems(c),
            { label: t("在右边插入列"), icon: Plus, run: () => setColDialog({ after: c.id }) },
            "-",
            {
              label: t("删除列"), icon: Trash2, danger: true, disabled: meta.columns.length <= 1, run: async () => {
                const extra = c.type === "relation" && c.inverse ? t("另一张表里对应的反向关联列也会删除。") : "";
                if (!await confirm.ask(t("删除列「{name}」？", { name: c.name }), { body: `${t("这一列的数据会一起删除，不能恢复。")}${extra}`, confirm: t("删除"), danger: true })) return;
                try { setMeta(await Tables.deleteColumn(id, c.id)); refreshSchema(n=>n+1); } catch (e) { toast(errorText(e)); }
              },
            },
          ])}
          onAddColumn={() => setColDialog({})}
          onResize={(colId, w) => setView({ widths: { ...(view.widths ?? {}), [colId]: w } })} />}
        <SheetTabs current={meta} sheets={sheets} refresh={setMeta} status={
          <div className="dt-foot" role="status">
            {rowError && <div className="error-text" role="alert">{rowError.message}{" "}
              <button className="btn sm" disabled={paging} onClick={() => void loadRows(rowError.append ? { rows, seq: sourceSeq } : undefined)}>{t("重试")}</button>
            </div>}
            {loaded && !rowError && <span>{search || filterCount ? t("{n} 行符合条件（共 {all} 行）", { n: total, all: tableRows ?? meta.rows }) : t("共 {n} 行", { n: total })}</span>}
            {rangeInfo && rangeInfo.count > 1 && (
              <span className="dt-range-stats">
                {t("已选 {n} 格", { n: rangeInfo.count })}
                {rangeInfo.numericCount > 0 && ` · ${t("合计")} ${Number(rangeInfo.sum.toFixed(4)).toLocaleString()} · ${t("平均")} ${Number(rangeInfo.avg.toFixed(4)).toLocaleString()}`}
              </span>
            )}
            {!rowError && rows.length < total && <button className="btn sm ghost" disabled={paging} onClick={() => void loadRows({ rows, seq: sourceSeq })}>{t("再显示 {n} 行", { n: Math.min(PAGE, total - rows.length) })}</button>}
            {usesQuote(meta) && <QuoteStatus refresh={refreshFx}/>}
          </div>
        } />
      </TablePage>
      {chartOpen && (
        <ChartDialog table={meta} view={view} onClose={() => setChartOpen(false)}
          onAddToDashboard={(chart: DashboardChart) => {
            const next = [...(view.charts ?? []), chart].slice(0, 12);
            setView({ charts: next, layout: "stats" });
            setChartOpen(false);
            toast(t("已添加到仪表盘"));
          }} />
      )}
      {condOpen && (
        <CondFormatDialog table={meta} rules={view.condFormats ?? []} opsFor={opsFor} opLabel={(op) => OPS[op]()}
          onSave={(next) => {
            setView({ condFormats: next.length ? next : undefined });
            setCondOpen(false);
          }}
          onClose={() => setCondOpen(false)} />
      )}
      {history && <HistoryDialog table={meta} rowId={history.row} onClose={() => setHistory(null)} />}
      {bulkEditOpen && selected.size > 0 && (
        <BulkEditDialog table={meta} count={selected.size} onClose={() => setBulkEditOpen(false)} onApply={async (colId, value) => {
          const ids = [...selected];
          const ok = await saveBatch(ids.map((rid) => ({ id: rid, values: { [colId]: value } })), [], t("已修改 {n} 行", { n: ids.length }));
          if (ok) { setBulkEditOpen(false); setSelected(new Set()); }
        }} />
      )}
      {addRows && <AddRowsDialog table={meta} onClose={() => setAddRows(false)}
        prepare={() => tableSource(id, view, [], sourceSeq)}
        onSubmit={(prompt, attachments, source) => { setAddRows(false); setAgentOpen(true); setAgentReq({ seq: Date.now(), source, prompt, attachments }); }} />}
      {pop?.kind === "filter" && <Popover anchor={pop.anchor} onClose={() => setPop(null)} width={500}><FilterEditor table={meta} view={view} onChange={(p) => { setView(p); }} /></Popover>}
      {pop?.kind === "sort" && <Popover anchor={pop.anchor} onClose={() => setPop(null)} width={360}><SortEditor table={meta} view={view} onChange={(p) => setView(p)} /></Popover>}
      {pop?.kind === "group" && <Popover anchor={pop.anchor} onClose={() => setPop(null)} width={260}>
        <div className="dt-editor">
          <div className="dt-picker-list">
            <button type="button" className={`dt-picker-item${!view.groupBy ? " on" : ""}`} onClick={() => { setView({ groupBy: undefined }); setPop(null); }}>
              <span>{t("不分组")}</span>
              {!view.groupBy && <Check size={14} />}
            </button>
            {groupableCols.map((c) => (
              <button key={c.id} type="button" className={`dt-picker-item${view.groupBy === c.id ? " on" : ""}`} onClick={() => { setView({ groupBy: c.id }); setPop(null); }}>
                <span>{c.name}</span>
                {view.groupBy === c.id && <Check size={14} />}
              </button>
            ))}
          </div>
        </div>
      </Popover>}
      {pop?.kind === "fields" && <Popover anchor={pop.anchor} onClose={() => setPop(null)} width={280}>
        <FieldsEditor moveTo={ids=>{setPop(null);arrange.moveTo(ids)}} table={meta} view={view} onChange={(p) => setView(p)} onReorder={async (ids) => { try { setMeta(await Tables.reorderColumns(id, ids)); } catch (e) { toast(errorText(e)); } }} />
      </Popover>}
      {pop?.kind === "format" && <Popover anchor={pop.anchor} onClose={() => setPop(null)} width={264}>
        <div className="dt-editor">
          <div className="field" style={{ margin: 0 }}>
            <span>{t("行高")}</span>
            {density.picker}
          </div>
          <div className="field" style={{ margin: 0 }}>
            <span>{t("锁定列")}</span>
            <div className="segmented" role="group" aria-label={t("锁定列")}>
              {([0, 1, 2, 3] as const).map((n) => (
                <button key={n} type="button" className={frozenPresetCount === n ? "on" : ""} aria-pressed={frozenPresetCount === n}
                  onClick={() => {
                    if (n === 0) setView({ frozen: 0, frozenCols: undefined });
                    else setView({ frozen: undefined, frozenCols: columns.slice(0, n).map((c) => c.id) });
                  }}>
                  {n === 0 ? t("无") : t("{n} 列", { n })}
                </button>
              ))}
            </div>
            {activeFrozenCols.ids.length > 0 && (
              <div className="dt-pin-chips">
                {activeFrozenCols.ids.map((cid) => {
                  const col = columns.find((c) => c.id === cid);
                  if (!col) return null;
                  return (
                    <button key={cid} type="button" className="dt-pin-chip" onClick={() => togglePinColumn(cid)} title={t("取消锁定这一列")}>
                      <Pin size={11} aria-hidden="true" />
                      <span>{col.name}</span>
                      <X size={11} aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            )}
            <small className="hint">{t("也可点表头或行号单独锁定任意列、行")}</small>
          </div>
          {pinnedRowSet.size > 0 && (
            <div className="dt-picker-list">
              <button type="button" className="dt-picker-item" onClick={() => setView({ frozenRows: undefined })}>
                <PinOff size={15} /><span>{t("取消全部锁定行（{n}）", { n: pinnedRowSet.size })}</span>
              </button>
            </div>
          )}
          <div className="dt-picker-list">
            <button type="button" className="dt-picker-item" onClick={() => { setPop(null); setCondOpen(true); }}>
              <Highlighter size={15} /><span>{condCount ? t("条件格式（{n}）", { n: condCount }) : t("条件格式")}</span>
            </button>
            <button type="button" className="dt-picker-item" aria-pressed={paint.active} onClick={() => { setPop(null); paint.trigger(); }}>
              <Palette size={15} /><span>{t("颜色与对齐")}</span>
            </button>
            <button type="button" className="dt-picker-item" aria-pressed={merging} onClick={() => { setPop(null); toggleMerge(); }}>
              <Combine size={15} /><span>{t("合并或拆分单元格")}</span>
            </button>
            <button type="button" className="dt-picker-item" onClick={() => { setPop(null); setChartOpen(true); }}>
              <BarChart3 size={15} /><span>{t("图表")}</span>
            </button>
          </div>
        </div>
      </Popover>}
      {colDialog && <ColumnDialog table={meta} tables={allTables} column={colDialog.column} before={colDialog.before} after={colDialog.after} onClose={() => setColDialog(null)}
        onSaved={(m) => { setMeta(m); setColDialog(null); refreshSchema(n=>n+1); }} />}
      {formOpen && <FormConfigDialog table={meta} onClose={() => setFormOpen(false)} />}
      {autoOpen && <AutomationsDialog table={meta} onClose={() => setAutoOpen(false)} />}
      {rowDialog && <RowDialog key={typeof rowDialog==="string"?rowDialog:"creating"}
        initial={typeof rowDialog==="string"?rows.find(r=>r.id===rowDialog):rowDialog.draft}
        table={meta} tables={allTables} record={rowDialog} onClose={()=>setRowDialog(null)}
        onHistory={rid=>setHistory({row:rid})} onChanged={replaceRow}
        onDeleted={rid=>{
          setSelected(new Set());
          if(snapshot.current.rows.some(r=>r.id===rid)){
            setRows(list=>list.filter(r=>r.id!==rid));
            setTotal(n=>Math.max(0,n-1));
          }
          setRowDialog(null);
        }} />}
      {renamingView && (() => {
        const submitRename = async () => {
          const name = renamingView.name.trim();
          if (!name || renamingBusy) return;
          setRenamingBusy(true);
          try {
            const ok = await setViews(meta.views.map((x) => (x.id === renamingView.id ? { ...x, name } : x)));
            if (ok) setRenamingView(null);
          } finally {
            setRenamingBusy(false);
          }
        };
        return (
          <Modal title={t("视图名称")} onClose={() => { if (!renamingBusy) setRenamingView(null); }} actions={<>
            <button className="btn ghost" disabled={renamingBusy} onClick={() => setRenamingView(null)}>{t("取消")}</button>
            <button className="btn primary" disabled={renamingBusy || !renamingView.name.trim()} onClick={() => void submitRename()}>{renamingBusy ? t("正在保存…") : t("保存")}</button>
          </>}>
            <input className="input" autoFocus disabled={renamingBusy} value={renamingView.name} onChange={(e) => setRenamingView({ ...renamingView, name: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submitRename();
                }
              }} />
          </Modal>
        );
      })()}
      {confirm.node}
      {ctx.node}
    </>
  );
}

// MARK: 网格

type GridProps={
  density:GridDensity;narrow:boolean;painting:boolean;openPaint:(x:PaintTarget)=>void;
  total:number; paging:boolean; more?:()=>void; selecting:boolean; rowHeight:number; loaded:boolean; filtered:boolean;
  table: TableMeta; tables: TableMeta[]; view: TableView; columns: Column[]; rows: RowOut[];
  selected: Set<string>; setSelected: (s: Set<string>) => void;
  summaries: Record<string, ColumnSummaryValue>;
  onSetSummary: (colId: string, fn: SummaryFn | null) => void;
  ordered: boolean;
  onSave: (rowId: string, colId: string, v: unknown) => Promise<void>;
  onSaveBatch: (updates: { id: string; values: Record<string, unknown> }[], inserts?: Record<string, unknown>[], message?: string) => Promise<boolean>;
  onOpenRow: (rowId: string) => void;
  onHistory: (rowId: string) => void;
  onTogglePinRow: (rowId: string) => void;
  onInsertRelative: (anchorId: string, below: boolean) => Promise<void>;
  onRangeInfo: (stats: RangeStats | null) => void;
  rowMenu:(el:HTMLElement,i:number)=>void;drop:Drop;onAddRow:()=>void;
  inserted:string;doneInsert:()=>void;merging:boolean;finishMerge:(merges?:Merge[])=>void;
  onColumnMenu: (el: HTMLElement, c: Column) => void; onAddColumn: () => void;
  onResize: (colId: string, w: number) => void;
};

// A dialog changes screen state, but none of the grid contents. Dispatch
// through the latest callbacks without invalidating the virtual window.
function Grid(props:GridProps){
  const latest=useRef(props);
  useLayoutEffect(()=>{latest.current=props});
  const actions=useMemo(()=>({
    onColumnMenu:(el:HTMLElement,c:Column)=>latest.current.onColumnMenu(el,c),
    onAddColumn:()=>latest.current.onAddColumn(),
    onResize:(id:string,w:number)=>latest.current.onResize(id,w),
    onSave:(r:string,c:string,v:unknown)=>latest.current.onSave(r,c,v),
    onSaveBatch:(u:{id:string;values:Record<string,unknown>}[],ins?:Record<string,unknown>[],msg?:string)=>latest.current.onSaveBatch(u,ins,msg),
    onSetSummary:(colId:string,fn:SummaryFn|null)=>latest.current.onSetSummary(colId,fn),
    onOpenRow:(rid:string)=>latest.current.onOpenRow(rid),
    onHistory:(rid:string)=>latest.current.onHistory(rid),
    onTogglePinRow:(rid:string)=>latest.current.onTogglePinRow(rid),
    onInsertRelative:(anchorId:string,below:boolean)=>latest.current.onInsertRelative(anchorId,below),
    onRangeInfo:(stats:RangeStats|null)=>latest.current.onRangeInfo(stats),
    openPaint:(x:PaintTarget)=>latest.current.openPaint(x),
    onAddRow:()=>latest.current.onAddRow(),
    drop:((...args)=>latest.current.drop(...args)) as Drop,
    rowMenu:(el:HTMLElement,i:number)=>latest.current.rowMenu(el,i),
    finishMerge:(merges?:Merge[])=>latest.current.finishMerge(merges),
    doneInsert:()=>latest.current.doneInsert(),
    more:()=>latest.current.more?.(),
  }),[]);
  return <GridWindow {...props} {...actions} more={props.more?actions.more:undefined}/>;
}

type RowRangeSlice = { left: number; right: number; topEdge: boolean; bottomEdge: boolean; handleCol: number };
type RowFillSlice = { left: number; right: number };

const GridWindow=memo(function GridWindow({ density,narrow,total,paging,painting,openPaint,more, selecting, rowHeight, loaded, filtered, table, tables, view, columns, rows, selected, setSelected, summaries, onSetSummary, ordered, onSave, onSaveBatch, onOpenRow, onHistory, onTogglePinRow, onInsertRelative, onRangeInfo, rowMenu,drop,inserted,doneInsert,merging,finishMerge,onAddRow, onColumnMenu, onAddColumn, onResize }:GridProps) {
  const [editing, setEditing] = useState<{ row: string; col: string; seed?: string; all?: boolean } | null>(null);
  const [picker, setPicker] = useState<{ row: RowOut; col: Column; anchor: HTMLElement } | null>(null);
  const [range, setRange] = useState<CellRange | null>(null);
  const [fillPreview, setFillPreview] = useState<CellRange | null>(null);
  const draggedRangeRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { dragCleanupRef.current?.(); dragCleanupRef.current = null; }, []);
  const cellCtx = useContextMenu();
  const cellPressRef = useRef<{ timer: number; x: number; y: number } | null>(null);
  const longPressedRef = useRef(false);
  const cancelCellPress = () => {
    if (cellPressRef.current) {
      window.clearTimeout(cellPressRef.current.timer);
      cellPressRef.current = null;
    }
  };
  useEffect(() => () => cancelCellPress(), []);
  const today = useMemo(() => localTodayIso(), []);
  const GROUP_ROW_STEP = 60;
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [groupLimits, setGroupLimits] = useState<Record<string, number>>({});
  useEffect(() => { setCollapsedGroups(new Set()); setGroupLimits({}); }, [table.id, view.id, view.groupBy]);
  const groupCol = view.groupBy ? table.columns.find((c) => c.id === view.groupBy) : undefined;
  const grouped = useMemo(
    () => groupCol
      ? groupTableRows(rows, groupCol, {
          emptyLabel: t("未分组"),
          checkedLabel: t("已勾选"),
          uncheckedLabel: t("未勾选"),
        })
      : null,
    [groupCol, rows],
  );
  const displayRows = useMemo(
    () => (grouped ? grouped.filter((g) => !collapsedGroups.has(g.key)).flatMap((g) => g.rows) : rows),
    [grouped, collapsedGroups, rows],
  );
  const displayRowSig = useMemo(() => displayRows.map((r) => r.id).join(","), [displayRows]);
  const rowIdxMap = useMemo(() => (grouped ? new Map(displayRows.map((r, i) => [r.id, i])) : null), [grouped, displayRows]);
  const spans=useMemo(()=>spanIndex(view.merges,displayRows,columns),[view.merges,displayRows,columns]);
  const [corner,setCorner]=useState<CellKey>();
  useEffect(()=>{
    if(!merging){setCorner(undefined);return}
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape")finishMerge()};
    window.addEventListener("keydown",escape);
    return ()=>window.removeEventListener("keydown",escape);
  },[merging,finishMerge]);
  useEffect(() => { setRange(null); setFillPreview(null); }, [table.id, view.id, displayRowSig]);
  useEffect(() => {
    if (!range || isSingleCell(range)) { onRangeInfo(null); return; }
    onRangeInfo(rangeStats(range, displayRows, columns));
  }, [range, displayRows, columns, onRangeInfo]);
  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));

  const box=useRef<HTMLDivElement>(null);
  const tabStop=useRef<HTMLTableCellElement|null>(null);
  const pending=useRef<{row:number;col:number;edit:boolean;origin:Element|null}|null>(null);
  const [first,setFirst]=useState(0);
  const [height,setHeight]=useState(600);
  const [headerHeight,setHeaderHeight]=useState(36);
  // Imported per-row formulas may have hundreds of rules. Header text
  // depends on the schema and sheet names, never on the scroll offset.
  const titles=useMemo(()=>new Map(columns.filter(c=>c.formula).map(c=>[c.id,
    c.sheetOps && c.formula==='""' ? rowFormulas(c,table,tables).join("\n") : formulaRefs(c.formula??"",table,tables)])),
    [columns,table,tables]);
  const oldHeight=useRef(rowHeight);
  useLayoutEffect(()=>{
    const el=box.current;
    if(el && oldHeight.current!==rowHeight) {
      el.scrollTop=el.scrollTop*rowHeight/oldHeight.current;
      setFirst(Math.floor(el.scrollTop/rowHeight));
    }
    oldHeight.current=rowHeight;
  },[rowHeight]);
  const [viewportWidth,setViewportWidth]=useState(1200);
  const [scrollLeft,setScrollLeft]=useState(0);
  useEffect(()=>{
    const el=box.current;
    if (!el) return;
    const measureHeader=()=>{
      const h=el.querySelector("thead")?.getBoundingClientRect().height;
      if (h) setHeaderHeight((prev)=>Math.abs(h-prev)>=0.5?Math.round(h):prev);
    };
    const observer=new ResizeObserver(([entry])=>{
      setHeight(entry.contentRect.height);
      setViewportWidth(entry.contentRect.width);
      measureHeader();
    });
    observer.observe(el);
    measureHeader();
    return ()=>observer.disconnect();
  },[]);
  const frozen = useMemo(
    () =>
      computeFrozenColumns(columns, view.widths, defaultWidth, {
        frozen: view.frozen,
        frozenCols: view.frozenCols,
        narrow,
        indexWidth: 44,
      }),
    [columns, view.widths, view.frozen, view.frozenCols, narrow],
  );
  const frozenRows = useMemo(
    () => computeFrozenRows(displayRows, view.frozenRows, { headerHeight, rowHeight }),
    [displayRows, view.frozenRows, headerHeight, rowHeight],
  );
  const windowSize=Math.ceil(height/rowHeight)+18;
  const colVirtual = columns.length > 24 && frozen.isContiguous;
  const colMetrics = useMemo(() => {
    if (!colVirtual) return null;
    const widths = columns.map((c, i) => view.widths?.[c.id] ?? defaultWidth(c, i === 0));
    const offsets: number[] = new Array(widths.length).fill(0);
    let x = 0;
    for (let i = frozen.contiguousPrefix; i < widths.length; i++) {
      offsets[i] = x;
      x += widths[i];
    }
    const indexById = new Map(columns.map((c, i) => [c.id, i]));
    const mergeSpans: [number, number][] = [];
    let crossesFrozen = false;
    for (const m of view.merges ?? []) {
      let lo = Infinity, hi = -1;
      for (const cid of m.columns) {
        const idx = indexById.get(cid);
        if (idx !== undefined) {
          if (idx < lo) lo = idx;
          if (idx > hi) hi = idx;
        }
      }
      if (lo < hi && hi >= frozen.contiguousPrefix) {
        if (lo < frozen.contiguousPrefix) crossesFrozen = true;
        mergeSpans.push([Math.max(frozen.contiguousPrefix, lo), hi]);
      }
    }
    return { widths, offsets, totalScrollable: x, mergeSpans, crossesFrozen };
  }, [colVirtual, columns, view.widths, view.merges, frozen.contiguousPrefix]);
  const colWindow: ColWindow | undefined = useMemo(() => {
    if (!colMetrics) return undefined;
    const overscan = 360;
    const minX = Math.max(0, scrollLeft - overscan);
    const maxX = scrollLeft + viewportWidth + overscan;
    let cStart = frozen.contiguousPrefix;
    if (!colMetrics.crossesFrozen) {
      while (cStart < columns.length && colMetrics.offsets[cStart] + colMetrics.widths[cStart] < minX) cStart++;
    }
    let cEnd = cStart;
    while (cEnd < columns.length && colMetrics.offsets[cEnd] <= maxX) cEnd++;
    if (cEnd <= cStart && columns.length > frozen.contiguousPrefix) cEnd = Math.min(columns.length, cStart + 1);
    // Expand window so no merged cell is split across the virtual boundary
    if (colMetrics.mergeSpans.length) {
      let grew = true;
      while (grew) {
        grew = false;
        for (const [lo, hi] of colMetrics.mergeSpans) {
          if (lo < cEnd && hi >= cStart) {
            if (lo < cStart) { cStart = lo; grew = true; }
            if (hi + 1 > cEnd) { cEnd = hi + 1; grew = true; }
          }
        }
      }
    }
    const leftWidth = cStart > frozen.contiguousPrefix ? colMetrics.offsets[cStart] : 0;
    const rightWidth = cEnd < columns.length ? colMetrics.totalScrollable - colMetrics.offsets[cEnd] : 0;
    return { start: cStart, end: cEnd, leftWidth, rightWidth };
  }, [colMetrics, scrollLeft, viewportWidth, columns.length, frozen.contiguousPrefix]);
  // Reconcile the real offset after a page/resize as well as on scroll.
  // WebKit can coalesce scroll events with a layout change.
  useEffect(()=>{
    const el=box.current;
    if (!el) return;
    let requested=false;
    const check=()=>{
      const line=Math.floor(el.scrollTop/rowHeight);
      if (Math.abs(line-first)>=6) {
        const index=editing ? Number(el.querySelector(".editing")?.parentElement?.firstElementChild?.getAttribute("data-grid-row")) : -1;
        if(editing && !frozenRows.topByIndex.has(index) && (index<line-8 || index>=line-8+windowSize) && el.contains(document.activeElement))
          (document.activeElement as HTMLElement).blur();
        if(picker)setPicker(null);
        setFirst(line);
      }
      if (colVirtual && Math.abs(el.scrollLeft - scrollLeft) >= 180) {
        if (editing && colMetrics && el.contains(document.activeElement)) {
          const editCol = Number(el.querySelector(".dt-cell.editing")?.getAttribute("data-grid-col") ?? -1);
          if (editCol >= frozen.contiguousPrefix && editCol < colMetrics.offsets.length) {
            const newMinX = Math.max(0, el.scrollLeft - 360);
            const newMaxX = el.scrollLeft + viewportWidth + 360;
            const cLeft = colMetrics.offsets[editCol];
            const cRight = cLeft + colMetrics.widths[editCol];
            if (cRight < newMinX || cLeft > newMaxX) (document.activeElement as HTMLElement).blur();
          }
        }
        if (picker) setPicker(null);
        setScrollLeft(el.scrollLeft);
      }
      if (!requested && !pending.current && more && el.scrollHeight-el.scrollTop-el.clientHeight<=rowHeight*8) {
        requested=true;
        more();
      }
    };
    let frame=0;
    const scroll=()=>{if(!frame)frame=requestAnimationFrame(()=>{frame=0;check();});};
    el.addEventListener("scroll",scroll,{passive:true});
    check();
    return ()=>{cancelAnimationFrame(frame);el.removeEventListener("scroll",scroll);};
  },[more,rowHeight,height,first,editing,picker,rows.length,colVirtual,scrollLeft,colMetrics,frozen.contiguousPrefix,frozenRows.topByIndex,viewportWidth]);
  const start=Math.max(0,Math.min(rows.length-windowSize,first-8));
  const end=Math.min(rows.length,start+windowSize);
  const count = colWindow
    ? 2 + frozen.contiguousPrefix + (colWindow.leftWidth > 0 ? 1 : 0) + (colWindow.end - colWindow.start) + (colWindow.rightWidth > 0 ? 1 : 0)
    : columns.length + 2;
  // WebKit can discard empty table rows during virtual scrolling.
  const spacer=(n:number)=><tr aria-hidden="true"><td colSpan={count}
    style={{height:n*rowHeight,padding:0,border:0}}/></tr>;
  useLayoutEffect(()=>{
    const el=box.current;
    if(!el||!loaded)return;
    const key=table.id+"/"+view.id;
    const saved=gridPositions.get(key);
    el.scrollTop=(saved?.line??0)*oldHeight.current;
    el.scrollLeft=saved?.left??0;
    setFirst(Math.floor(el.scrollTop/oldHeight.current));
    if (colVirtual) setScrollLeft(el.scrollLeft);
    lastView.set(table.id,view.id);
    return ()=>{
      gridPositions.delete(key);
      gridPositions.set(key,{line:el.scrollTop/oldHeight.current,left:el.scrollLeft});
      if(gridPositions.size>100)gridPositions.delete(gridPositions.keys().next().value!);
      if(lastView.size>100)lastView.delete(lastView.keys().next().value!);
    };
  },[view.id,table.id,loaded]);
  // Moving focus does not change cell content. Keep a single tab stop
  // without re-rendering rows on every key repeat.
  const mark=(cell:HTMLTableCellElement)=>{
    if(tabStop.current===cell)return;
    if(tabStop.current)tabStop.current.tabIndex=-1;
    tabStop.current=cell;
    cell.tabIndex=0;
  };
  const editable=(c:Column,row?:RowOut)=>!isReadOnlyColumn(c) || !!(c.type==="formula" && c.formula==='""' && c.sheetOps && row &&
    !c.sheetOps[row.id] && Object.values(c.sheetOps).some(op=>op.kind==="block"));
  const formatCellPlain = (c: Column, record: RowOut): string => {
    if (record.errors?.[c.id]) return record.errors[c.id];
    if (c.type === "relation") return (record.links[c.id] ?? []).filter((l) => !l.missing).map((l) => l.title).join(", ");
    const v = record.values[c.id];
    if (typeof v === "number") return String(v);
    return formatValue(c, v ?? null);
  };
  const cellAt=(row:number,col:number)=>{
    const span=spans.get(row)?.get(col);
    const y=span?Math.max(start,span.top):row,x=span?.left??col;
    return box.current?.querySelector<HTMLTableCellElement>('[data-grid-row="'+y+'"]')?.parentElement
      ?.querySelector<HTMLTableCellElement>('[data-grid-col="'+x+'"]');
  };
  const go=(row:number,col:number,edit=false,keepRangeStart=false)=>{
    const el=box.current;
    const maxRows = grouped ? displayRows.length : total;
    if(!el || !columns[col] || row<0 || row>=maxRows)return;
    const span=spans.get(row)?.get(col);
    if(span){row=span.top;col=span.left}
    if (keepRangeStart) {
      setRange((prev) => ({ start: prev?.start ?? { row, col }, end: { row, col } }));
    } else {
      setRange({ start: { row, col }, end: { row, col } });
    }
    const cell=cellAt(row,col);
    if(!cell){
      pending.current={row,col,edit,origin:document.activeElement};
      if(!grouped && row>=displayRows.length)more?.();
      else {
        el.scrollTop=row*rowHeight;
        setFirst(Math.floor(el.scrollTop/rowHeight));
        if (colMetrics && col >= frozen.contiguousPrefix) {
          el.scrollLeft = Math.max(0, colMetrics.offsets[col] - 40);
          setScrollLeft(el.scrollLeft);
        }
      }
      return;
    }
    pending.current=null;
    cell.focus({preventScroll:true});
    if(col < frozen.contiguousPrefix)el.scrollLeft=0;
    cell.scrollIntoView({block:"nearest",inline:"nearest"});
    // Tab、回车跳过来的：原来的内容全选，直接打字就是换掉它
    if(edit && displayRows[row])setEditing({row:displayRows[row].id,col:columns[col].id,all:true});
  };
  useLayoutEffect(()=>{
    if(!tabStop.current?.isConnected){
      const cell=cellAt(Math.min(end-1,Math.max(first,start)),0);
      if(cell)mark(cell);
    }
    const p=pending.current;
    if(!p)return;
    const maxRows = grouped ? displayRows.length : total;
    if(!loaded || !columns[p.col] || p.row>=maxRows ||
        (document.activeElement!==p.origin && document.activeElement!==document.body) ||
        (p.row>=displayRows.length && !paging && !more)){
      pending.current=null;
      return;
    }
    if(p.row<displayRows.length || !paging)go(p.row,p.col,p.edit);
  });
  useLayoutEffect(()=>{
    if(!inserted||!loaded)return;
    const row=displayRows.findIndex(r=>r.id===inserted);
    if(row<0)return;
    const col=columns.findIndex(c=>["text","number","date"].includes(c.type));
    go(row,Math.max(0,col),col>=0);
    doneInsert();
  },[inserted,displayRows,loaded]);

  const clearRangeCells = async (target: CellRange) => {
    const n = normalizeRange(target);
    const updates: { id: string; values: Record<string, unknown> }[] = [];
    let countCells = 0;
    for (let ri = Math.max(0, n.top); ri <= Math.min(displayRows.length - 1, n.bottom); ri++) {
      const r = displayRows[ri];
      if (!r) continue;
      const vals: Record<string, unknown> = {};
      for (let ci = Math.max(0, n.left); ci <= Math.min(columns.length - 1, n.right); ci++) {
        const c = columns[ci];
        if (!c || !editable(c, r)) continue;
        vals[c.id] = c.type === "checkbox" ? false : c.type === "multi" || c.type === "relation" ? [] : null;
        countCells++;
      }
      if (Object.keys(vals).length) updates.push({ id: r.id, values: vals });
    }
    if (updates.length) await onSaveBatch(updates, [], countCells > 1 ? t("已清空 {n} 格", { n: countCells }) : undefined);
  };

  const applyPasteText = async (anchorRow: number, anchorCol: number, text: string) => {
    if (painting || merging) return;
    const matrix = parseClipboardTsv(text);
    if (!matrix.length) return;
    const allowAppend = !groupCol && rows.length >= total;
    // Single value pasted onto a multi-cell selection fills the entire selection (Excel behavior).
    if (matrix.length === 1 && matrix[0].length === 1 && range && !isSingleCell(range)) {
      const n = normalizeRange(range);
      const repeated = Array.from({ length: n.bottom - n.top + 1 }, () =>
        Array.from({ length: n.right - n.left + 1 }, () => matrix[0][0]),
      );
      const plan = buildPastePlan(repeated, { row: n.top, col: n.left }, displayRows, columns, editable, 500, false);
      if (!plan.appliedCells) {
        if (plan.skippedFormula) toast(t("所选单元格均为公式列，无法粘贴"));
        return;
      }
      const parts = [t("已粘贴 {n} 格", { n: plan.appliedCells })];
      if (plan.skippedFormula) parts.push(t("跳过 {n} 个公式格", { n: plan.skippedFormula }));
      await onSaveBatch(plan.updates, plan.inserts, parts.join(lang === "zh" ? "，" : ", "));
      return;
    }
    const plan = buildPastePlan(matrix, { row: anchorRow, col: anchorCol }, displayRows, columns, editable, 500, allowAppend);
    if (!plan.appliedCells) {
      if (plan.truncatedRows && !allowAppend) toast(t("部分粘贴行超出已加载范围，请先加载更多行后重试"));
      else if (plan.skippedFormula) toast(t("目标为公式列，无法粘贴"));
      return;
    }
    const parts: string[] = [];
    if (plan.appliedCells > 1 || plan.inserts.length > 0 || plan.skippedFormula > 0 || plan.truncatedRows > 0) {
      parts.push(t("已粘贴 {n} 格", { n: plan.appliedCells }));
      if (plan.inserts.length) parts.push(t("新增 {n} 行", { n: plan.inserts.length }));
      if (plan.skippedFormula) parts.push(t("跳过 {n} 个公式格", { n: plan.skippedFormula }));
      if (plan.truncatedRows) parts.push(!allowAppend ? t("部分粘贴行超出已加载范围，请先加载更多行后重试") : t("单次最多粘贴 500 行"));
    }
    const ok = await onSaveBatch(plan.updates, plan.inserts, parts.length ? parts.join(lang === "zh" ? "，" : ", ") : undefined);
    if (ok && !plan.inserts.length && (matrix.length > 1 || matrix[0].length > 1)) {
      const endRow = Math.min(displayRows.length - 1, anchorRow + Math.min(matrix.length, 500) - 1);
      const endCol = Math.min(columns.length - 1, anchorCol + Math.max(...matrix.map((m) => m.length)) - 1);
      setRange({ start: { row: anchorRow, col: anchorCol }, end: { row: endRow, col: endCol } });
    }
  };

  const keyDown=(e:React.KeyboardEvent,row:number,col:number,cell:HTMLTableCellElement)=>{
    if(e.target!==cell || e.nativeEvent.isComposing || e.keyCode===229 || e.altKey)return;
    pending.current=null;
    const mod=e.ctrlKey || e.metaKey;
    const last=columns.length-1;
    const maxRows = grouped ? displayRows.length : total;
    const span=spans.get(row)?.get(col);
    const page=Math.max(1,Math.floor((height-36)/rowHeight));
    if(mod && e.key.toLowerCase()==="f"){
      const search=box.current?.closest(".dt-screen")?.querySelector<HTMLInputElement>(".dt-search input");
      if(search){e.preventDefault();e.stopPropagation();search.focus();search.select();}
      return;
    }
    // 选中格子（没在编辑）按 ⌘C：Safari 和 App 里的 WebKit 没有选中文字时不发 copy 事件，这里直接写剪贴板
    // 选了多格时页面上常顺带有一段零散的文字选区（Shift 点选），一律拷贝格子
    const multi = !!range && !isSingleCell(range);
    if (mod && !e.shiftKey && e.key.toLowerCase() === "c" && navigator.clipboard?.writeText && (multi || window.getSelection()?.isCollapsed !== false)) {
      const c = columns[col], r = displayRows[row];
      if (!c || !r) return;
      e.preventDefault();
      const text = range && multi
        ? serializeRangeTsv(range, displayRows, columns, formatCellPlain)
        : c.type === "relation" ? cell.innerText : formatCellPlain(c, r);
      void navigator.clipboard.writeText(text).catch((err) => toast(errorText(err)));
      return;
    }
    if (e.key === "Escape" && range && !isSingleCell(range)) {
      e.preventDefault();
      setRange({ start: { row, col }, end: { row, col } });
      return;
    }
    // Type-to-Edit: typing printable characters directly on a focused text/url/email/phone/number/progress/rating cell starts editing.
    if (!mod && !painting && !merging && !e.repeat && e.key.length === 1 && e.key !== " ") {
      const c = columns[col];
      const r = displayRows[row];
      if (c && r && editable(c, r) && (
        c.type === "text" || c.type === "url" || c.type === "email" || c.type === "phone" ||
        ((c.type === "number" || c.type === "progress" || c.type === "rating") && /^[0-9.\-+]$/.test(e.key))
      )) {
        e.preventDefault();
        setRange({ start: { row, col }, end: { row, col } });
        setEditing({ row: r.id, col: c.id, seed: e.key });
        return;
      }
    }
    const shiftNav = e.shiftKey && !mod && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key);
    const curRow = shiftNav && range ? range.end.row : row;
    const curCol = shiftNav && range ? range.end.col : col;
    let nextRow = curRow, nextCol = curCol;
    switch(e.key){
      case "Tab":
        if(mod)return;
        do {
          nextCol+=e.shiftKey?-1:1;
          if(nextCol<0){nextRow--;nextCol=last;}
          else if(nextCol>last){nextRow++;nextCol=0;}
          const dest=spans.get(nextRow)?.get(nextCol);
          if(!dest||dest.top===nextRow&&dest.left===nextCol)break;
        }while(nextRow>=0&&nextRow<displayRows.length);
        if(nextRow<0 || nextRow>=maxRows)return; // allow focus to leave the grid
        break;
      case "ArrowUp":nextRow=mod?0:curRow-1;break;
      case "ArrowDown":nextRow=mod?maxRows-1:(span?.bottom??curRow)+1;break;
      case "ArrowLeft":nextCol=mod?0:curCol-1;break;
      case "ArrowRight":nextCol=mod?last:(span?.right??curCol)+1;break;
      case "Home":nextCol=0;if(mod)nextRow=0;break;
      case "End":nextCol=last;if(mod)nextRow=maxRows-1;break;
      case "PageUp":nextRow=Math.max(0,curRow-page);break;
      case "PageDown":nextRow=Math.min(maxRows-1,curRow+page);break;
      case "Enter":case " ":case "F2":
        if(mod)return;
        e.preventDefault();
        if(e.key===" " && e.shiftKey && displayRows[row])handlers.toggle(displayRows[row].id);
        else if (columns[col]?.type === "rating" && displayRows[row] && editable(columns[col], displayRows[row])) {
          const cur = Number(displayRows[row].values[columns[col].id] ?? 0);
          void onSave(displayRows[row].id, columns[col].id, cur >= 5 ? null : cur + 1);
        } else cell.click();
        return;
      case "0":case "1":case "2":case "3":case "4":case "5":
        if(!mod && columns[col]?.type === "rating" && displayRows[row] && editable(columns[col], displayRows[row])){
          e.preventDefault();
          const n = Number(e.key);
          void onSave(displayRows[row].id, columns[col].id, n === 0 ? null : n);
        }
        return;
      case "Delete":case "Backspace":
        if(!mod && !painting){
          e.preventDefault();
          if (range && !isSingleCell(range)) void clearRangeCells(range);
          else if (displayRows[row] && editable(columns[col], displayRows[row])) void onSave(displayRows[row].id, columns[col].id, columns[col].type === "checkbox" ? false : columns[col].type === "multi" || columns[col].type === "relation" ? [] : null);
        }
        return;
      default:return;
    }
    e.preventDefault();
    if (shiftNav) {
      const clampedRow = Math.max(0, Math.min(displayRows.length - 1, nextRow));
      const clampedCol = Math.max(0, Math.min(last, nextCol));
      setRange((prev) => ({ start: prev?.start ?? { row, col }, end: { row: clampedRow, col: clampedCol } }));
      cellAt(clampedRow, clampedCol)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else {
      go(nextRow, nextCol);
    }
  };
  const color=(r:RowOut,c:Column)=>openPaint({row:r.id,col:c.id,label:c.name+" · "+String(r.values[c.id]??"")});
  const openCellMenu = (cell: HTMLTableCellElement, rowIdx: number, colIdx: number, record: RowOut, c: Column) => {
    const activeRange: CellRange = range && inRange(range, rowIdx, colIdx)
      ? range
      : { start: { row: rowIdx, col: colIdx }, end: { row: rowIdx, col: colIdx } };
    const multi = !isSingleCell(activeRange);
    const stats = rangeStats(activeRange, displayRows, columns);
    const copyText = multi
      ? serializeRangeTsv(activeRange, displayRows, columns, formatCellPlain)
      : formatCellPlain(c, record);
    cellCtx.open(cell, [
      {
        label: multi ? t("复制所选 {n} 格", { n: stats.count }) : t("复制"),
        icon: Copy,
        run: () => void navigator.clipboard.writeText(copyText).then(() => toast(t("已复制"))).catch((err) => toast(errorText(err))),
      },
      {
        label: t("粘贴"),
        icon: ClipboardPaste,
        run: () => {
          if (!navigator.clipboard?.readText) { toast(t("请使用快捷键粘贴（⌘V / Ctrl+V）")); return; }
          void navigator.clipboard.readText().then((txt) => applyPasteText(rowIdx, colIdx, txt)).catch(() => toast(t("请使用快捷键粘贴（⌘V / Ctrl+V）")));
        },
      },
      {
        label: multi ? t("清空所选 {n} 格", { n: stats.count }) : t("清空单元格"),
        icon: Eraser,
        disabled: !multi && !editable(c, record),
        run: () => void clearRangeCells(activeRange),
      },
      "-",
      { label: t("展开这一行"), icon: Maximize2, run: () => onOpenRow(record.id) },
      {
        label: frozenRows.topById.has(record.id) ? t("取消锁定这一行") : t("锁定这一行"),
        icon: frozenRows.topById.has(record.id) ? PinOff : Pin,
        run: () => onTogglePinRow(record.id),
      },
      { label: t("在上方插入行"), icon: Plus, disabled: !ordered, run: () => void onInsertRelative(record.id, false) },
      { label: t("在下方插入行"), icon: Plus, disabled: !ordered, run: () => void onInsertRelative(record.id, true) },
      "-",
      { label: t("颜色与对齐"), icon: Palette, run: () => color(record, c) },
      { label: t("查看此行修改记录"), icon: History, run: () => onHistory(record.id) },
    ]);
  };
  const clickCell = (cell: HTMLTableCellElement, r: RowOut, c: Column, rowIdx: number, colIdx: number, shiftKey: boolean) => {
    if (draggedRangeRef.current) {
      draggedRangeRef.current = false;
      return;
    }
    if(merging){
      const key={row:r.id,col:c.id};
      try{
        const mergeFrozen = frozen.leftByIndex.size > 1 || !frozen.isContiguous
          ? new Set(frozen.leftByIndex.keys())
          : frozen.contiguousPrefix;
        const result=changeMerge(corner,key,view.merges??[],displayRows,columns,mergeFrozen);
        if(result)finishMerge(result);else setCorner(key);
      }catch(err){toast(errorText(err));setCorner(undefined)}
      return;
    }
    if (painting) {color(r,c);return;}
    if (shiftKey && range) {
      setRange({ start: range.start, end: { row: rowIdx, col: colIdx } });
      return;
    }
    setRange({ start: { row: rowIdx, col: colIdx }, end: { row: rowIdx, col: colIdx } });
    if (!editable(c,r)) return;
    if (c.type === "checkbox") { void onSave(r.id, c.id, !(r.values[c.id] === true)); return; }
    if (c.type === "rating") return;
    if (c.type === "select" || c.type === "multi" || c.type === "relation" || c.type === "attachment") { setPicker({ row: r, col: c, anchor: cell }); return; }
    setEditing({ row: r.id, col: c.id });
  };

  const startRangeDrag = (e: React.PointerEvent, startRow: number, startCol: number) => {
    if (e.button !== 0 || !e.isPrimary || e.pointerType !== "mouse" || merging || painting || e.shiftKey) return;
    dragCleanupRef.current?.();
    const anchor = { row: startRow, col: startCol };
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const hit = resolveCell(el);
      if (!hit) return;
      if (hit.rowIdx !== anchor.row || hit.colIdx !== anchor.col) {
        if (!moved) {
          moved = true;
          draggedRangeRef.current = true;
          setEditing(null);
          setPicker(null);
        }
        setRange({ start: anchor, end: { row: hit.rowIdx, col: hit.colIdx } });
      }
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup, true);
      window.removeEventListener("pointercancel", cleanup, true);
      window.removeEventListener("blur", cleanup);
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup, true);
    window.addEventListener("pointercancel", cleanup, true);
    window.addEventListener("blur", cleanup);
  };

  const startFillDrag = (e: React.PointerEvent) => {
    if (e.button !== 0 || !e.isPrimary || !range || merging || painting) return;
    e.preventDefault();
    e.stopPropagation();
    dragCleanupRef.current?.();
    const src = normalizeRange(range);
    let latestPreview: CellRange | null = null;
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const hit = resolveCell(el);
      if (!hit) return;
      const dVert = hit.rowIdx > src.bottom ? hit.rowIdx - src.bottom : hit.rowIdx < src.top ? src.top - hit.rowIdx : 0;
      const dHoriz = hit.colIdx > src.right ? hit.colIdx - src.right : hit.colIdx < src.left ? src.left - hit.colIdx : 0;
      if (!dVert && !dHoriz) {
        latestPreview = null;
        setFillPreview(null);
        return;
      }
      const next: CellRange = dVert >= dHoriz
        ? {
            start: { row: Math.min(src.top, hit.rowIdx), col: src.left },
            end: { row: Math.max(src.bottom, hit.rowIdx), col: src.right },
          }
        : {
            start: { row: src.top, col: Math.min(src.left, hit.colIdx) },
            end: { row: src.bottom, col: Math.max(src.right, hit.colIdx) },
          };
      latestPreview = next;
      setFillPreview(next);
    };
    const onCancel = () => {
      cleanup();
      latestPreview = null;
      setFillPreview(null);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      cleanup();
      setFillPreview(null);
      if (!latestPreview) return;
      const plan = buildFillPlan(range, latestPreview, displayRows, columns, editable);
      if (!plan.appliedCells) {
        if (plan.skippedFormula) toast(t("目标为公式列，无法填充"));
        return;
      }
      const msg = plan.skippedFormula
        ? t("已填充 {n} 格，跳过 {s} 个公式格", { n: plan.appliedCells, s: plan.skippedFormula })
        : t("已填充 {n} 格", { n: plan.appliedCells });
      setRange(latestPreview);
      void onSaveBatch(plan.updates, [], msg);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("blur", onCancel);
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("blur", onCancel);
  };

  // 用 Tab 一路横着填过来的：记下这一行是从哪一列开始的，回车时回到下一行的这一列（和 Excel 一样）
  const tabRun = useRef<{ row: number; from: number; at: number } | null>(null);
  const INLINE = ["text","number","date","url","email","phone","progress"];
  const moveDown = (r: RowOut, c: Column) => {
    const row=displayRows.findIndex(x=>x.id===r.id),col=columns.indexOf(c);
    setEditing(null);
    const run=tabRun.current;
    tabRun.current=null;
    if(row<0||col<0)return;
    const next=(spans.get(row)?.get(col)?.bottom??row)+1;
    const to=run && run.row===row && run.at===col ? run.from : col;
    const target=columns[to], record=displayRows[next];
    // 下一格能直接输入的就打开输入框（中文输入法不能靠「直接打字开始编辑」）；别的类型只选中
    go(next,to,!!record && !spans.get(next)?.get(to) && INLINE.includes(target.type) && editable(target,record));
  };
  const moveEdit = (r: RowOut, c: Column, dir: 1 | -1) => {
    let row=displayRows.findIndex(x=>x.id===r.id),col=columns.indexOf(c);
    setEditing(null);
    if(row<0||col<0)return;
    const run=tabRun.current, from=row;
    const start=run && run.row===row && run.at===col ? run.from : col;
    tabRun.current=null;
    const maxRows = grouped ? displayRows.length : total;
    const tabEditable = (t: string) => INLINE.includes(t) || t === "formula";
    if(!columns.some(x=>tabEditable(x.type)))return;
    while(row>=0&&row<maxRows){
      col+=dir;
      if(col<0){row--;col=columns.length-1}
      if(col>=columns.length){row++;col=0}
      if(row<0||row>=maxRows)return;
      const span=spans.get(row)?.get(col);
      if(span&&(row!==span.top||col!==span.left))continue;
      if(tabEditable(columns[col].type) && editable(columns[col],displayRows[row])){
        if(row===from)tabRun.current={row,from:start,at:col};
        go(row,col,true);return}
    }
  };

  const handlers: GridEvents = {
    color,openCellMenu,clickCell,startRangeDrag,startFillDrag,mark,keyDown,rowMenu,
    paste:(rowIdx:number,colIdx:number,text:string)=>{
      void applyPasteText(rowIdx, colIdx, text);
    },
    toggle:(id:string)=>{const s=new Set(selected);if(s.has(id))s.delete(id);else s.add(id);setSelected(s);},
    finish:(r:RowOut,c:Column,v:unknown,move?:EditMove)=>{
      if (v!==undefined) void onSave(r.id,c.id,v);
      const cell=box.current?.querySelector<HTMLElement>(".dt-cell.editing");
      if(cell?.contains(document.activeElement))cell.focus({preventScroll:true});
      if(move==="down")moveDown(r,c);
      else if(move)moveEdit(r,c,move);
      else setEditing(null);
    }
  };
  // Reused rows must always dispatch into the latest selection and query snapshot.
  const events=useRef(handlers);
  useLayoutEffect(()=>{events.current=handlers;});

  const resolveCell = (target: EventTarget | null) => {
    const cell = (target as HTMLElement | null)?.closest<HTMLTableCellElement>("td[data-grid-col]");
    if (!cell) return null;
    const colIdx = Number(cell.dataset.gridCol);
    const rowIdx = Number(cell.parentElement?.firstElementChild?.getAttribute("data-grid-row"));
    const c = columns[colIdx];
    const r = displayRows[rowIdx];
    if (!c || !r) return null;
    const span = spans.get(rowIdx)?.get(colIdx);
    return { cell, colIdx, rowIdx, c, record: span?.anchor ?? r, span, isEditing: cell.classList.contains("editing") };
  };

  const bodyProps: React.HTMLAttributes<HTMLTableSectionElement> = {
    onPointerDown: (e) => {
      if ((e.target as HTMLElement | null)?.closest("[data-fill-handle]")) return;
      const hit = resolveCell(e.target);
      if (hit && !hit.isEditing) {
        if (e.pointerType === "touch") {
          cancelCellPress();
          longPressedRef.current = false;
          const { cell, rowIdx, colIdx, record, c, span } = hit;
          const topRow = span?.top ?? rowIdx;
          const x = e.clientX, y = e.clientY;
          cellPressRef.current = {
            x, y,
            timer: window.setTimeout(() => {
              cellPressRef.current = null;
              longPressedRef.current = true;
              events.current.openCellMenu(cell, topRow, colIdx, record, c);
            }, 450),
          };
        }
        events.current.startRangeDrag(e, hit.span?.top ?? hit.rowIdx, hit.colIdx);
      }
    },
    onPointerMove: (e) => {
      const p = cellPressRef.current;
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 8) cancelCellPress();
    },
    onPointerUp: () => cancelCellPress(),
    onPointerCancel: () => cancelCellPress(),
    onClick: (e) => {
      if (longPressedRef.current) {
        longPressedRef.current = false;
        e.preventDefault();
        return;
      }
      if ((e.target as HTMLElement | null)?.closest("[data-fill-handle]")) return;
      const hit = resolveCell(e.target);
      if (hit && !hit.isEditing) events.current.clickCell(hit.cell, hit.record, hit.c, hit.span?.top ?? hit.rowIdx, hit.colIdx, e.shiftKey);
    },
    onContextMenu: (e) => {
      const hit = resolveCell(e.target);
      if (hit && !hit.isEditing) {
        e.preventDefault();
        events.current.openCellMenu(hit.cell, hit.span?.top ?? hit.rowIdx, hit.colIdx, hit.record, hit.c);
      }
    },
    onFocus: (e) => {
      const hit = resolveCell(e.target);
      if (hit && (e.target as Node) === hit.cell) events.current.mark(hit.cell);
    },
    onKeyDown: (e) => {
      const hit = resolveCell(e.target);
      if (hit) events.current.keyDown(e, hit.span?.top ?? hit.rowIdx, hit.colIdx, hit.cell);
    },
    onCopy: (e) => {
      const hit = resolveCell(e.target);
      const multi = !!range && !isSingleCell(range);
      if (!hit || (e.target as Node) !== hit.cell || (!multi && !window.getSelection()?.isCollapsed)) return;
      e.preventDefault();
      if (range && multi) {
        e.clipboardData.setData("text/plain", serializeRangeTsv(range, displayRows, columns, formatCellPlain));
        return;
      }
      const { c, record, cell } = hit;
      e.clipboardData.setData("text/plain", c.type === "relation" ? cell.innerText : formatCellPlain(c, record));
    },
    onPaste: (e) => {
      const hit = resolveCell(e.target);
      if (!hit || (e.target as Node) !== hit.cell || !e.clipboardData.types.includes("text/plain")) return;
      e.preventDefault();
      events.current.paste(hit.span?.top ?? hit.rowIdx, hit.colIdx, e.clipboardData.getData("text/plain"));
    },
  };

  const normRange = useMemo(() => (range ? normalizeRange(range) : null), [range]);
  const normFill = useMemo(() => (fillPreview ? normalizeRange(fillPreview) : null), [fillPreview]);

  const openSummaryMenu = (el: HTMLElement, col: Column) => {
    const current = view.summaries?.[col.id];
    const fns = summaryFnsForColumn(col);
    cellCtx.open(el, [
      { label: t("不汇总"), icon: current ? undefined : Check, run: () => onSetSummary(col.id, null) },
      "-",
      ...fns.map((fn) => ({
        label: SUMMARY_LABEL[fn](),
        icon: current === fn ? Check : undefined,
        run: () => onSetSummary(col.id, fn),
      })),
    ]);
  };

  const renderSummaryCell = (c: Column, i: number) => {
    const activeFn = view.summaries?.[c.id];
    const sum = summaries[c.id];
    const frozenLeft = frozen.leftByIndex.get(i);
    const isFrozen = frozenLeft !== undefined;
    const isEdge = isFrozen && !frozen.leftByIndex.has(i + 1);
    const cls = `dt-sum-cell${isFrozen ? ` dt-frozen${isEdge ? " dt-frozen-edge" : ""}` : ""}${activeFn ? " has-sum" : ""}`;
    return (
      <td key={c.id} className={cls} style={isFrozen ? { left: frozenLeft } : undefined}>
        <button type="button" className="dt-sum-btn" onClick={(e) => openSummaryMenu(e.currentTarget, c)}
          aria-label={t("{name} 列汇总", { name: c.name })}>
          {activeFn ? (
            <>
              <span className="dt-sum-label">{SUMMARY_LABEL[activeFn]()}</span>
              <span className="dt-sum-val">{sum ? sum.display : "…"}</span>
            </>
          ) : (
            <span className="dt-sum-add">{t("汇总")}</span>
          )}
        </button>
      </td>
    );
  };

  const summaryFooter = loaded && columns.length > 0 && rows.length > 0 ? (
    <tr className="dt-sum-row">
      <td className="dt-idx dt-sum-idx" aria-hidden="true"><Sigma size={12} /></td>
      {colWindow ? (
        <>
          {columns.slice(0, frozen.contiguousPrefix).map((c, idx) => renderSummaryCell(c, idx))}
          {colWindow.leftWidth > 0 && <td className="dt-hspacer" aria-hidden="true" />}
          {columns.slice(colWindow.start, colWindow.end).map((c, j) => renderSummaryCell(c, colWindow.start + j))}
          {colWindow.rightWidth > 0 && <td className="dt-hspacer" aria-hidden="true" />}
        </>
      ) : (
        columns.map((c, i) => renderSummaryCell(c, i))
      )}
      <td className="dt-sum-end" />
    </tr>
  ) : undefined;

  const firstNumCol = useMemo(
    () => columns.find((c) => (c.type === "number" || c.type === "formula") && c.id !== groupCol?.id),
    [columns, groupCol?.id],
  );

  const renderGridRow = (r: RowOut, rowIdx: number, isFirstVisible: boolean, pinnedTop?: number, pinnedRowEdge?: boolean) => {
    const rowRange: RowRangeSlice | undefined = normRange && rowIdx >= normRange.top && rowIdx <= normRange.bottom
      ? {
          left: normRange.left,
          right: normRange.right,
          topEdge: rowIdx === normRange.top,
          bottomEdge: rowIdx === normRange.bottom,
          handleCol: !editing && !merging && !painting && rowIdx === normRange.bottom ? normRange.right : -1,
        }
      : undefined;
    const rowFill: RowFillSlice | undefined = normFill && rowIdx >= normFill.top && rowIdx <= normFill.bottom
      ? { left: normFill.left, right: normFill.right }
      : undefined;
    return <GridRow r={r} index={rowIdx} columns={columns} allColumns={table.columns} colWindow={colWindow}
      frozenLefts={frozen.leftByIndex} pinnedPrefix={frozen.contiguousPrefix} pinnedTop={pinnedTop} pinnedRowEdge={pinnedRowEdge} wrap={view.wrap}
      condFormats={view.condFormats} today={today}
      events={events} paint={view.paint} spans={grouped ? undefined : spans.get(rowIdx)} firstVisible={isFirstVisible} end={!grouped && spans.has(rowIdx) ? end : 0}
      corner={corner?.row===r.id?corner.col:undefined}
      rowRange={rowRange} rowFill={rowFill}
      editing={editing?.row===r.id?editing.col:undefined}
      editingSeed={editing?.row===r.id?editing.seed:undefined}
      editingAll={editing?.row===r.id?editing.all:undefined}
      checked={selected.has(r.id)}/>;
  };

  const groupedBody = grouped ? (
    <>
      {grouped.map((g) => {
        const collapsed = collapsedGroups.has(g.key);
        const subtotal = firstNumCol
          ? g.rows.reduce((acc, r) => (typeof r.values[firstNumCol.id] === "number" ? acc + (r.values[firstNumCol.id] as number) : acc), 0)
          : null;
        return (
          <Fragment key={`grp:${g.key}`}>
            <tr className="dt-group-row" data-group-key={g.key}>
              <td colSpan={count} className="dt-group-cell">
                <button type="button" className="dt-group-toggle" aria-expanded={!collapsed}
                  onClick={() => setCollapsedGroups((prev) => {
                    const next = new Set(prev);
                    if (next.has(g.key)) next.delete(g.key); else next.add(g.key);
                    return next;
                  })}>
                  {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <span className={`dt-group-label${g.color ? ` chip c-${g.color}` : ""}`}>{g.label}</span>
                  <span className="dt-group-count">{t("{n} 行", { n: g.rows.length })}</span>
                  {firstNumCol && subtotal !== null && g.rows.length > 0 && (
                    <span className="dt-group-sub">{firstNumCol.name}: {formatNumber(subtotal, firstNumCol.format)}</span>
                  )}
                </button>
              </td>
            </tr>
            {!collapsed && (() => {
              const limit = groupLimits[g.key] ?? GROUP_ROW_STEP;
              const shown = g.rows.length > limit ? g.rows.slice(0, limit) : g.rows;
              const remaining = g.rows.length - shown.length;
              return (
                <>
                  {shown.map((r) => {
                    const rowIdx = rowIdxMap?.get(r.id) ?? 0;
                    const pinnedTop = frozenRows.topById.get(r.id);
                    const isPinned = pinnedTop !== undefined;
                    const isPinnedEdge = isPinned && (rowIdx === frozenRows.lastIndex || !frozenRows.topByIndex.has(rowIdx + 1));
                    const cls = [selected.has(r.id) ? "sel" : "", isPinned ? "dt-row-pinned" : ""].filter(Boolean).join(" ");
                    return (
                      <tr key={r.id} className={cls} data-pinned-row={isPinned ? "1" : undefined}>
                        {renderGridRow(r, rowIdx, false, pinnedTop, isPinnedEdge)}
                      </tr>
                    );
                  })}
                  {remaining > 0 && (
                    <tr className="dt-group-more-row">
                      <td colSpan={count} className="dt-group-cell">
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => setGroupLimits((prev) => ({ ...prev, [g.key]: limit + 100 }))}
                        >
                          {t("显示更多（剩余 {n} 行）", { n: remaining })}
                        </button>
                      </td>
                    </tr>
                  )}
                </>
              );
            })()}
          </Fragment>
        );
      })}
    </>
  ) : undefined;

  const pinnedAbove = !grouped ? frozenRows.indices.filter((idx) => idx < start) : [];

  return (
    <>
    {merging&&<div className="dt-merge-help" role="status">
      <span>{corner?t("再点选对角的单元格完成合并"):t("点选两个对角单元格合并，或点已合并区域拆分")}</span>
      <button className="btn sm ghost" onClick={()=>finishMerge()}>{t("取消")}</button>
    </div>}
    <div className="dt-wrap" data-density={density} data-merging={merging} onPointerDownCapture={e=>beginMove(e,drop)} data-painting={painting} data-selecting={selecting||!!selected.size} ref={box} style={{"--pinned":frozen.totalWidth+"px","--pinned-top":frozenRows.totalHeight+"px","--dt-height":rowHeight+"px"} as React.CSSProperties}
      >
      {/* Keep a stable scroll extent while React swaps the spacer and the
          visible rows. WebKit otherwise clamps the offset to the shorter
          intermediate table and jumps back to the top. */}
      <div style={{minHeight: grouped ? undefined : rows.length*rowHeight+headerHeight+rowHeight+32}}>
      <TableGrid {...{view,columns,onColumnMenu,onResize,colWindow,bodyProps}}
        frozenLefts={frozen.leftByIndex}
        showColPinBadge={frozen.explicit}
        tfoot={summaryFooter}
        formulaTitle={c=>titles.get(c.id)??""}
        rows={grouped ? [] : rows.slice(start,end)}
        rowClass={(_, ri) => (frozenRows.topByIndex.has(start + ri) ? "dt-row-pinned" : "")}
        body={groupedBody}
        before={!grouped && (pinnedAbove.length > 0 || start > 0) ? (
          <>
            {pinnedAbove.map((idx) => {
              const r = rows[idx];
              if (!r) return null;
              const pinnedTop = frozenRows.topByIndex.get(idx);
              const isEdge = idx === frozenRows.lastIndex || !frozenRows.topByIndex.has(idx + 1);
              const cls = [selected.has(r.id) ? "sel" : "", "dt-row-pinned"].filter(Boolean).join(" ");
              return (
                <tr key={r.id} className={cls} data-pinned-row="1">
                  {renderGridRow(r, idx, false, pinnedTop, isEdge)}
                </tr>
              );
            })}
            {start > pinnedAbove.length && spacer(start - pinnedAbove.length)}
          </>
        ) : undefined}
        selected={selected}
        indexHeader={<th className="dt-idx">
              <input type="checkbox" ref={el=>{if(el)el.indeterminate=!allSelected&&selected.size>0;}} aria-label={t("全选")} checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))} />
            </th>}
        endHeader={<th className="dt-add"><button className="icon-btn xs" onClick={onAddColumn} title={t("加一列")} aria-label={t("加一列")}><Plus size={14} /></button></th>}
        row={(r,ri)=>{
          const idx = start + ri;
          const pinnedTop = frozenRows.topByIndex.get(idx);
          const isEdge = pinnedTop !== undefined && (idx === frozenRows.lastIndex || !frozenRows.topByIndex.has(idx + 1));
          return renderGridRow(r, idx, ri === 0, pinnedTop, isEdge);
        }}
        footer={<>
          {!grouped && end<rows.length && spacer(rows.length-end)}
          {(!loaded || (!rows.length && filtered)) && <tr><td colSpan={count} className="dt-empty">{loaded?t("没有匹配的记录"):t("正在载入…")}</td></tr>}
          <tr className="dt-new">
            <td className="dt-idx"><button className="icon-btn xs" onClick={onAddRow} aria-label={t("新建行")}><Plus size={14} /></button></td>
            <td colSpan={count - 1}><button className="dt-new-btn" onClick={onAddRow}>{t("新建行")}</button></td>
          </tr></>}/>
      </div>
      {picker && (
        <Popover anchor={picker.anchor} onClose={() => setPicker(null)} width={picker.col.type === "relation" || picker.col.type === "attachment" ? 320 : 260}>
          {picker.col.type === "relation"
            ? <LinkPicker table={table} tables={tables} col={picker.col} links={picker.row.links[picker.col.id] ?? []}
              onChange={async (ids) => { await onSave(picker.row.id, picker.col.id, ids); }} />
            : picker.col.type === "attachment"
              ? <AttachmentPicker value={picker.row.values[picker.col.id] ?? null}
                onChange={async (items) => { await onSave(picker.row.id, picker.col.id, items); }} />
              : <ChoicePicker tableId={table.id} col={picker.col} value={picker.row.values[picker.col.id] ?? null}
                onChange={v=>{
                  if(picker.col.type==="select"){
                    setPicker(null);
                    picker.anchor.focus({preventScroll:true});
                  }
                  return onSave(picker.row.id,picker.col.id,v);
                }} />}
        </Popover>
      )}
      {cellCtx.node}
    </div></>
  );
});

type GridEvents={
  color:(r:RowOut,c:Column)=>void;
  openCellMenu:(cell:HTMLTableCellElement,rowIdx:number,colIdx:number,record:RowOut,c:Column)=>void;
  toggle:(id:string)=>void;rowMenu:(el:HTMLElement,index:number)=>void;
  clickCell:(cell:HTMLTableCellElement,r:RowOut,c:Column,rowIdx:number,colIdx:number,shiftKey:boolean)=>void;
  startRangeDrag:(e:React.PointerEvent,rowIdx:number,colIdx:number)=>void;
  startFillDrag:(e:React.PointerEvent)=>void;
  mark:(cell:HTMLTableCellElement)=>void;
  keyDown:(e:React.KeyboardEvent,row:number,col:number,cell:HTMLTableCellElement)=>void;
  paste:(rowIdx:number,colIdx:number,text:string)=>void;
  finish:(r:RowOut,c:Column,v:unknown,move?:EditMove)=>void;
};
// A saved row can have a new revision while most of its cells are unchanged.
const GridValue=memo(CellView,(a,b)=>{
  const id=a.col.id;
  return a.col===b.col && a.row.values[id]===b.row.values[id] &&
    a.row.errors?.[id]===b.row.errors?.[id] && a.row.links[id]===b.row.links[id];
});
const sliceEqual = (a?: RowRangeSlice, b?: RowRangeSlice) =>
  a === b || (!!a && !!b && a.left === b.left && a.right === b.right && a.topEdge === b.topEdge && a.bottomEdge === b.bottomEdge && a.handleCol === b.handleCol);
const fillEqual = (a?: RowFillSlice, b?: RowFillSlice) =>
  a === b || (!!a && !!b && a.left === b.left && a.right === b.right);
const mapEqual = (a: ReadonlyMap<number, number>, b: ReadonlyMap<number, number>) => {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
};

const GridRow=memo(function GridRow({r,index,columns,allColumns,colWindow,frozenLefts,pinnedPrefix,pinnedTop,pinnedRowEdge,wrap,condFormats,today,editing,editingSeed,editingAll,checked,events,paint,spans,firstVisible,end,corner,rowRange,rowFill}:{
  spans?:RowSpans;firstVisible:boolean;end:number;corner?:string;colWindow?:ColWindow;frozenLefts:ReadonlyMap<number,number>;pinnedPrefix:number;pinnedTop?:number;pinnedRowEdge?:boolean;wrap?:Record<string,boolean>;
  condFormats?:CondFormatRule[];today:string;
  rowRange?:RowRangeSlice;rowFill?:RowFillSlice;
  r:RowOut;index:number;columns:Column[];allColumns:Column[];editing?:string;editingSeed?:string;editingAll?:boolean;checked:boolean;
  events:React.RefObject<GridEvents>;paint?:PaintMap;
}){
  const cond = useMemo(() => evalCondFormats(condFormats, allColumns, r, today), [condFormats, allColumns, r, today]);
  const isRowPinned = pinnedTop !== undefined;
  const rowPinCls = isRowPinned ? `dt-row-pinned-cell${pinnedRowEdge ? " dt-row-pinned-edge" : ""}` : "";
  const rowPinStyle: React.CSSProperties | undefined = isRowPinned ? { top: pinnedTop } : undefined;
  const renderCell = (c: Column, i: number) => {
    const span = spans?.get(i);
    if (span && (span.left !== i || (span.top !== index && !firstVisible))) return null;
    const isEditing = editing === c.id;
    const record = span?.anchor ?? r;
    const frozenLeft = frozenLefts.get(i);
    const isFrozen = frozenLeft !== undefined;
    const isEdge = isFrozen && !frozenLefts.has(i + 1);
    const inSel = !!rowRange && i >= rowRange.left && i <= rowRange.right;
    const inFill = !!rowFill && i >= rowFill.left && i <= rowFill.right;
    const showHandle = !!rowRange && rowRange.handleCol === i;
    const ps = paintStyle(paint, record.id, c.id);
    const cfColor = !ps?.backgroundColor ? (cond.cellColors[c.id] ?? cond.rowColor) : undefined;
    const cellStyle: React.CSSProperties | undefined =
      isFrozen || isRowPinned
        ? { ...ps, ...(isFrozen ? { left: frozenLeft } : {}), ...(isRowPinned ? { top: pinnedTop } : {}) }
        : ps;
    const cls = [
      "dt-cell",
      `t-${c.type}`,
      i === 0 ? "dt-first" : "",
      isFrozen ? `dt-frozen${isEdge ? " dt-frozen-edge" : ""}` : "",
      rowPinCls,
      wrap?.[c.id] ? "dt-wrap-cell" : "",
      cfColor ? `cf-${cfColor}` : "",
      isEditing ? "editing" : "",
      inSel ? "in-range" : "",
      inSel && rowRange.topEdge ? "range-t" : "",
      inSel && rowRange.bottomEdge ? "range-b" : "",
      inSel && i === rowRange.left ? "range-l" : "",
      inSel && i === rowRange.right ? "range-r" : "",
      inFill && !inSel ? "in-fill" : "",
    ].filter(Boolean).join(" ");
    return (
      <td key={c.id} data-grid-col={i} data-corner={corner === c.id || undefined}
        rowSpan={span ? Math.min(end - 1, span.bottom) - index + 1 : undefined}
        colSpan={span ? span.right - span.left + 1 : undefined}
        style={cellStyle}
        data-numeric={typeof record.values[c.id] === "number" || undefined}
        className={cls}
        tabIndex={-1}>
        {isEditing
          ? <InlineEditor col={c} value={record.values[c.id] ?? null} seed={editingSeed} all={editingAll}
            onDone={(v, move) => events.current.finish(record, c, v, move)} />
          : <GridValue col={c} row={record}
              onQuickSave={c.type === "rating" ? (val) => events.current.finish(record, c, val) : undefined} />}
        {showHandle && (
          <span className="dt-fill-handle" data-fill-handle="1" title={t("拖拽填充")}
            onPointerDown={(e) => events.current.startFillDrag(e)} />
        )}
      </td>
    );
  };

  return <>
    <td className={`dt-idx${rowPinCls ? ` ${rowPinCls}` : ""}`} data-grid-row={index} data-pinned-row={isRowPinned ? "1" : undefined} style={rowPinStyle}>
      <button className="dt-num" aria-label={t("第 {n} 行操作",{n:index+1})} aria-haspopup="menu"
        onClick={e=>events.current.rowMenu(e.currentTarget,index)} onContextMenu={e=>{e.preventDefault();events.current.rowMenu(e.currentTarget,index)}}>
        {isRowPinned && <Pin size={10} className="dt-row-pin-mark" aria-hidden="true" />}
        <span>{index+1}</span>
      </button>
      <input type="checkbox" className="dt-check" aria-label={t("选中这一行")} checked={checked}
        onChange={()=>events.current.toggle(r.id)} />

    </td>
    {colWindow ? (
      <>
        {columns.slice(0, pinnedPrefix).map((c, idx) => renderCell(c, idx))}
        {colWindow.leftWidth > 0 && <td className={`dt-hspacer${rowPinCls ? ` ${rowPinCls}` : ""}`} style={rowPinStyle} aria-hidden="true" />}
        {columns.slice(colWindow.start, colWindow.end).map((c, j) => renderCell(c, colWindow.start + j))}
        {colWindow.rightWidth > 0 && <td className={`dt-hspacer${rowPinCls ? ` ${rowPinCls}` : ""}`} style={rowPinStyle} aria-hidden="true" />}
      </>
    ) : (
      columns.map((c, i) => renderCell(c, i))
    )}
    <td className={rowPinCls || undefined} style={rowPinStyle} />
  </>;
},(a,b)=>a.index===b.index && a.checked===b.checked && a.editing===b.editing && a.editingSeed===b.editingSeed && a.editingAll===b.editingAll &&
  a.spans===b.spans && a.firstVisible===b.firstVisible && a.end===b.end && a.corner===b.corner &&
  a.paint===b.paint && a.events===b.events && a.wrap===b.wrap &&
  a.condFormats===b.condFormats && a.allColumns===b.allColumns && a.today===b.today &&
  a.pinnedPrefix===b.pinnedPrefix && a.pinnedTop===b.pinnedTop && a.pinnedRowEdge===b.pinnedRowEdge &&
  sliceEqual(a.rowRange, b.rowRange) && fillEqual(a.rowFill, b.rowFill) &&
  mapEqual(a.frozenLefts, b.frozenLefts) &&
  a.colWindow?.start===b.colWindow?.start && a.colWindow?.end===b.colWindow?.end &&
  a.colWindow?.leftWidth===b.colWindow?.leftWidth && a.colWindow?.rightWidth===b.colWindow?.rightWidth &&
  (a.columns===b.columns || (a.columns.length===b.columns.length && a.columns.every((c,i)=>c===b.columns[i]))) &&
  // A dependency or FX quote can change computed cells without changing row.rev.
  (a.r===b.r || rowContentEqual(a.r,b.r)));

/// 写完一格之后去哪：Tab 右边一格（1）、Shift+Tab 左边一格（-1）、回车下一行（"down"）
type EditMove = 1 | -1 | "down";
function InlineEditor({ col, value, seed, all, onDone }: { col: Column; value: CellValue; seed?: string; all?: boolean; onDone: (v: unknown, move?: EditMove) => void }) {
  const initial = value === null || value === undefined ? "" : col.type === "date" && col.time ? String(value).replace(" ", "T") : String(value);
  const [text, setText] = useState(seed ?? initial);
  const done = useRef(false);
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  // 光标放在已有内容的后面：直接打字开始编辑时第一个字已经在框里，光标留在开头的话接着打的字会排到它前面。
  // Tab、回车跳过来的（all）全选。日期等输入框不支持 setSelectionRange，会抛错。
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    try { el.setSelectionRange(all && seed === undefined ? 0 : el.value.length, el.value.length); } catch { /* 这种输入框没有光标位置 */ }
  }, []);
  const finish = (move?: EditMove, cancel = false) => {
    if (done.current) return;
    done.current = true;
    if (cancel || (seed === undefined && text === initial)) { onDone(undefined, move); return; }
    onDone(col.type === "date" ? text.replace("T", " ") : text, move);
  };
  const props = {
    ref:field, className:"dt-input", autoFocus:true, value:text,
    "data-pristine":seed === undefined && text === initial ? "" : undefined,
    onChange:(e:React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>)=>setText(e.target.value),
    onBlur:()=>finish(),
    onKeyDown:(e:React.KeyboardEvent)=>{
      if(e.nativeEvent.isComposing || e.keyCode===229)return;
      if(e.key==="Enter" && !(col.type==="text" && e.shiftKey)){ e.preventDefault(); finish("down"); }
      else if(e.key==="Escape"){ e.preventDefault(); finish(undefined,true); }
      else if(e.key==="Tab"){ e.preventDefault(); finish(e.shiftKey?-1:1); }
    },
  };
  // A single-line input silently strips pasted newlines, including on re-edit.
  if(col.type==="text")return <textarea {...props} rows={1}/>;
  const type = col.type === "date"
    ? (col.time ? "datetime-local" : "date")
    : col.type === "url" ? "url"
    : col.type === "email" ? "email"
    : col.type === "phone" ? "tel"
    : "text";
  const numericMode = col.type === "number" || col.type === "progress" || col.type === "rating";
  return <input {...props} type={type} inputMode={numericMode ? "decimal" : undefined}
    placeholder={col.type === "progress" ? "0–100" : col.type === "url" ? "https://" : undefined} />;
}

// MARK: 显示一格

// MARK: 弹出框

function Popover({ anchor, onClose, children, width = 280 }: { anchor: HTMLElement; onClose: () => void; children: ReactNode; width?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const anchorModal = anchor.closest(".modal-scrim");
  const [sheet, setSheet] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 560px)").matches);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight?: number }>(() => place(anchor, width));
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const el = e.target as Node;
      if (ref.current?.contains(el) || anchor.contains(el)) return;
      // 弹框里又弹出的框（确认框、右键菜单等）不算点外面；但若 Popover 本身在弹框内，点同一弹框的其余区域应关闭
      const targetEl = el as HTMLElement;
      if (targetEl.closest?.(".ctx-menu")) return;
      const hitModal = targetEl.closest?.(".modal-scrim") ?? null;
      if (hitModal && hitModal !== anchorModal) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && ref.current?.contains(active)) active.blur();
      onClose();
    };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.isComposing && e.keyCode!==229) { e.stopPropagation(); onClose(); anchor.focus({preventScroll:true}); } };
    const mq = window.matchMedia("(max-width: 560px)");
    const reflow = () => {
      setSheet(mq.matches);
      setPos(place(anchor, width));
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", reflow);
    mq.addEventListener("change", reflow);
    return () => { window.removeEventListener("pointerdown", down, true); window.removeEventListener("keydown", key, true); window.removeEventListener("resize", reflow); mq.removeEventListener("change", reflow); };
  }, [anchor, anchorModal, onClose, width]);
  useEffect(() => {
    if (sheet) return;
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    const below = Math.max(120, innerHeight - a.bottom - 12);
    const above = Math.max(120, a.top - 12);
    let nextTop = pos.top;
    let nextMax = pos.maxHeight;
    if (r.bottom > innerHeight - 8) {
      if (above > below) {
        const clampedH = Math.min(r.height, above);
        nextTop = Math.max(8, a.top - clampedH - 4);
        nextMax = Math.floor(above);
      } else {
        nextTop = Math.min(Math.max(8, a.bottom + 4), innerHeight - 128);
        nextMax = Math.floor(below);
      }
    }
    if (nextTop !== pos.top || nextMax !== pos.maxHeight) {
      setPos((p) => ({ ...p, top: nextTop, maxHeight: nextMax }));
    }
  });
  const modalClass = anchorModal ? " dt-pop-in-modal" : "";
  if (sheet) {
    return createPortal(
      <>
        <div className={`dt-pop-scrim${modalClass}`} aria-hidden="true" onClick={onClose} />
        <div ref={ref} className={`dt-pop dt-pop-sheet${modalClass}`} role="dialog" aria-modal="true">
          <div className="dt-sheet-handle" aria-hidden="true" />
          {children}
        </div>
      </>,
      document.body,
    );
  }
  return createPortal(
    <div ref={ref} className={`dt-pop${modalClass}`} style={{ left: pos.left, top: pos.top, width: Math.min(width, innerWidth - 16), maxHeight: pos.maxHeight, overflowY: pos.maxHeight ? "auto" : undefined }}>{children}</div>,
    document.body,
  );
}

function place(anchor: HTMLElement, width: number) {
  const r = anchor.getBoundingClientRect();
  const w = Math.min(width, innerWidth - 16);
  return { left: Math.max(8, Math.min(r.left, innerWidth - w - 8)), top: r.bottom + 4 };
}

function ChoicePicker({ tableId,col, value, onChange }: { tableId:string; col: Column; value: CellValue; onChange: (v: CellValue) => Promise<void> | void }) {
  const [q, setQ] = useState("");
  const multi = col.type === "multi";
  const cur = multi ? (Array.isArray(value) ? value : []) : value ? [String(value)] : [];
  const [sel, setSel] = useState<string[]>(cur);
  const [options,setOptions]=useState<Choice[]>();
  const [error,setError]=useState("");
  const sourceVersion=useTablesVersion(s=>s.tables[col.choiceRange?.table??""]);
  useEffect(()=>{
    if (!col.choiceRange) return;
    let active=true;
    setOptions(undefined); setError("");
    Tables.choices(tableId,col.id).then(list=>{if(active)setOptions(list);})
      .catch(e=>{if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[tableId,col.id,col.choiceRange,sourceVersion]);
  const choices = ((col.choiceRange?options:col.choices) ?? []).filter((c) => !q.trim() || c.name.toLowerCase().includes(q.trim().toLowerCase()));
  const exact = choices.find((c) => c.name.toLowerCase() === q.trim().toLowerCase());
  const pick = (name: string) => {
    if (multi) {
      const next = sel.includes(name) ? sel.filter((x) => x !== name) : [...sel, name];
      setSel(next);
      void onChange(next);
    } else void onChange(sel[0] === name ? null : name);
    setQ("");
  };
  return (
    <div className="dt-picker" onKeyDown={e=>{
      if(e.nativeEvent.isComposing || e.keyCode===229 || !["ArrowUp","ArrowDown"].includes(e.key))return;
      const items=Array.from(e.currentTarget.querySelectorAll<HTMLElement>("input,.dt-picker-item"));
      const i=items.indexOf(e.target as HTMLElement);
      if(i<0)return;
      e.preventDefault();
      items[(i+(e.key==="ArrowDown"?1:-1)+items.length)%items.length].focus();
    }}>
      <input className="input" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={col.choiceRange?t("搜索选项"):t("搜索或新建选项")}
        onKeyDown={e=>{
          if(e.nativeEvent.isComposing || e.keyCode===229)return;
          if(e.key==="Enter" && q.trim() && (!col.choiceRange || exact || choices.length===1))
            pick(exact?.name ?? (choices.length===1 ? choices[0].name : q.trim()));
        }} />
      <div className="dt-picker-list">
        {choices.map((c) => (
          <button key={c.name} className="dt-picker-item" onClick={() => pick(c.name)}>
            <span className={`dt-chip c-${c.color || "gray"}`}>{c.name}</span>
            {sel.includes(c.name) && <Check size={14} className="dt-picker-check" />}
          </button>
        ))}
        {!col.choiceRange && q.trim() && !exact && <button className="dt-picker-item" onClick={() => pick(q.trim())}><Plus size={13} />{t("新建选项「{name}」", { name: q.trim() })}</button>}
        {col.choiceRange && !choices.length && <div className="hint">{error || (options?t("范围内没有匹配的选项"):t("加载中…"))}</div>}
        {!col.choiceRange && !choices.length && !q.trim() && <div className="hint" style={{ padding: 8 }}>{t("还没有选项，输入文字新建。")}</div>}
      </div>
      {!multi && sel.length > 0 && <button className="btn sm ghost" onClick={() => void onChange(null)}><X size={13} />{t("清空")}</button>}
    </div>
  );
}

function AttachmentPicker({ value, onChange }: { value: CellValue; onChange: (items: string[]) => Promise<void> | void }) {
  const [cur, setCur] = useState<string[]>(() => (Array.isArray(value) ? value : []));
  const [uploading, setUploading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const set = (next: string[]) => { setCur(next); void onChange(next); };
  const handleFiles = async (files: FileList | null) => {
    if (!files?.length || uploading) return;
    setUploading(true);
    try {
      const added: string[] = [];
      for (const f of Array.from(files).slice(0, Math.max(0, 20 - cur.length))) {
        const key = await API.upload(f, f.name);
        added.push(formatAttachmentRef(key, f.name));
      }
      if (added.length) set([...cur, ...added]);
    } catch (e) {
      toast(errorText(e), undefined, { error: true });
    } finally {
      setUploading(false);
    }
  };
  return (
    <div className="dt-picker">
      {cur.length > 0 ? (
        <div className="dt-att-list">
          {cur.map((raw) => {
            const { key, name } = parseAttachmentRef(raw);
            return (
              <div key={raw} className="dt-att-item">
                <button type="button" className="dt-att-open" onClick={() => void API.blob(key).then((b) => saveBlob(b, name)).catch((e) => toast(errorText(e)))}>
                  <Paperclip size={13} /><span>{name}</span>
                </button>
                <button type="button" className="icon-btn xs" aria-label={t("去掉")} onClick={() => set(cur.filter((x) => x !== raw))}><X size={12} /></button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="hint" style={{ padding: 4 }}>{t("还没有附件。")}</div>
      )}
      <input ref={inputRef} type="file" multiple hidden onChange={(e) => { void handleFiles(e.target.files); e.target.value = ""; }} />
      <button type="button" className="btn sm" disabled={uploading || cur.length >= 20} onClick={() => inputRef.current?.click()}>
        <Upload size={13} />{uploading ? t("正在上传…") : t("上传附件")}
      </button>
    </div>
  );
}

function LinkPicker({ table, tables, col, links, onChange }: { table: TableMeta; tables: TableMeta[]; col: Column; links: LinkRef[]; onChange: (ids: string[]) => Promise<void> | void }) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState<{ id: string; title: string; preview?: string[] }[]>([]);
  const [cur, setCur] = useState<LinkRef[]>(links);
  const [creating, setCreating] = useState(false);
  const [, navigate] = useLocation();
  useEffect(() => {
    let live = true;
    const h = setTimeout(() => { Tables.candidates(table.id, col.id, q).then((r) => live && setItems(r.items)).catch(() => undefined); }, 150);
    return () => { live = false; clearTimeout(h); };
  }, [q, table.id, col.id]);
  const target = col.target && "table" in col.target ? tables.find((x) => x.id === (col.target as { table: string }).table) : null;
  const toNote = !!col.target && "note" in col.target;
  const set = (next: LinkRef[]) => { setCur(next); void onChange(next.map((l) => l.id)); };
  const add = (it: { id: string; title: string }) => {
    if (cur.some((l) => l.id === it.id)) return;
    set(col.single ? [it] : [...cur, it]);
  };
  const open = (l: LinkRef) => {
    if (toNote) navigate(`/notes/${l.id}`);
    else if (target) navigate(`/tables/${target.id}?row=${encodeURIComponent(l.id)}`);
  };
  const trimmed = q.trim();
  const canQuickCreate = !toNote && !!target && !!trimmed && !target.columns[0]?.required &&
    !target.columns.slice(1).some((c) => c.required && c.defaultValue === undefined) &&
    !items.some((it) => it.title.trim().toLowerCase() === trimmed.toLowerCase());
  const quickCreate = async () => {
    if (!target || !trimmed || creating) return;
    setCreating(true);
    try {
      const firstCol = target.columns[0];
      const res = await Tables.insert(target.id, [{ [firstCol.id]: trimmed }]);
      const created = res.rows[0];
      const item = { id: created.id, title: trimmed };
      setItems((list) => [item, ...list]);
      add(item);
      setQ("");
    } catch (e) {
      toast(errorText(e), undefined, { error: true });
    } finally {
      setCreating(false);
    }
  };
  return (
    <div className="dt-picker">
      {cur.length > 0 && (
        <div className="dt-chips dt-picker-cur">
          {cur.map((l) => (
            <span key={l.id} className={`dt-link ${l.missing ? "missing" : ""}`}>
              <span className="dt-link-open" onClick={() => !l.missing && open(l)} title={t("打开")}>{l.missing ? t("（已删除）") : l.title || t("（未命名）")}</span>
              <button aria-label={t("去掉")} onClick={() => set(cur.filter((x) => x.id !== l.id))}><X size={11} /></button>
            </span>
          ))}
        </div>
      )}
      <input className="input" autoFocus value={q} onChange={(e) => setQ(e.target.value)}
        placeholder={toNote ? t("搜索知识库的页面") : t("在「{table}」里搜索", { table: target?.name ?? "" })} />
      <div className="dt-picker-list">
        {items.filter((it) => !cur.some((l) => l.id === it.id)).map((it) => (
          <button key={it.id} className="dt-picker-item dt-link-cand" onClick={() => add(it)}>
            {toNote ? <FileText size={13} /> : <Table2 size={13} />}
            <span className="dt-link-cand-main">
              <span className="dt-link-cand-title">{it.title || t("（未命名）")}</span>
              {it.preview && it.preview.length > 0 && (
                <span className="dt-link-cand-sub">{it.preview.join(" · ")}</span>
              )}
            </span>
          </button>
        ))}
        {canQuickCreate && (
          <button type="button" className="dt-picker-item dt-link-create" disabled={creating} onClick={() => void quickCreate()}>
            <Plus size={13} /><span>{t("新建并关联「{name}」", { name: trimmed })}</span>
          </button>
        )}
        {!items.length && !canQuickCreate && <div className="hint" style={{ padding: 8 }}>{toNote ? t("没有找到页面。") : t("没有找到记录。")}</div>}
      </div>
    </div>
  );
}

// MARK: 筛选、排序、列

function FilterEditor({ table, view, onChange }: { table: TableMeta; view: TableView; onChange: (p: Partial<TableView>) => void }) {
  const set = (filters: ViewFilter[]) => onChange({ filters });
  const groups = view.filterGroups ?? [];
  const setGroups = (next: FilterGroup[]) => onChange({ filterGroups: next.length ? next : undefined });
  const cols = table.columns;
  const totalClauses = view.filters.length + groups.length;
  const renderRow = (f: ViewFilter, idx: number, onUpdate: (p: Partial<ViewFilter>) => void, onRemove: () => void) => {
    const c = cols.find((x) => x.id === f.column) ?? cols[0];
    const ops = opsFor(c);
    return (
      <div key={idx} className="dt-filter-row">
        <select className="select" value={c.id} onChange={(e) => { const nc = cols.find((x) => x.id === e.target.value)!; onUpdate({ column: nc.id, op: opsFor(nc)[0], value: undefined }); }}>
          {cols.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
        <select className="select" value={ops.includes(f.op) ? f.op : ops[0]} onChange={(e) => onUpdate({ op: e.target.value as FilterOp })}>
          {ops.map((o) => <option key={o} value={o}>{OPS[o]()}</option>)}
        </select>
        {f.op !== "empty" && f.op !== "not_empty" && <FilterValue tableId={table.id} col={c} op={ops.includes(f.op) ? f.op : ops[0]} value={f.value} onChange={(v) => onUpdate({ value: v })} />}
        <button className="icon-btn xs" onClick={onRemove} aria-label={t("删除条件")}><X size={13} /></button>
      </div>
    );
  };
  return (
    <div className="dt-editor">
      {totalClauses > 1 && (
        <div className="segmented" style={{ marginBottom: 8 }}>
          <button className={view.match !== "any" ? "on" : ""} onClick={() => onChange({ match: "all" })}>{t("全部满足")}</button>
          <button className={view.match === "any" ? "on" : ""} onClick={() => onChange({ match: "any" })}>{t("满足任一")}</button>
        </div>
      )}
      {totalClauses === 0 && <p className="hint">{t("还没有筛选条件。")}</p>}
      {view.filters.map((f, i) =>
        renderRow(
          f,
          i,
          (p) => set(view.filters.map((x, j) => (j === i ? { ...x, ...p } : x))),
          () => set(view.filters.filter((_, j) => j !== i)),
        ),
      )}
      {groups.map((g, gi) => (
        <div key={gi} className="dt-filter-group">
          <div className="dt-filter-group-head">
            <div className="segmented">
              <button type="button" className={g.match !== "any" ? "on" : ""} onClick={() => setGroups(groups.map((x, j) => (j === gi ? { ...x, match: "all" } : x)))}>{t("组内全部满足")}</button>
              <button type="button" className={g.match === "any" ? "on" : ""} onClick={() => setGroups(groups.map((x, j) => (j === gi ? { ...x, match: "any" } : x)))}>{t("组内满足任一")}</button>
            </div>
            <button type="button" className="icon-btn xs" aria-label={t("删除条件组")} onClick={() => setGroups(groups.filter((_, j) => j !== gi))}><X size={13} /></button>
          </div>
          {g.filters.map((f, fi) =>
            renderRow(
              f,
              fi,
              (p) => setGroups(groups.map((x, j) => (j === gi ? { ...x, filters: x.filters.map((rf, k) => (k === fi ? { ...rf, ...p } : rf)) } : x))),
              () => {
                const nextFilters = g.filters.filter((_, k) => k !== fi);
                if (!nextFilters.length) setGroups(groups.filter((_, j) => j !== gi));
                else setGroups(groups.map((x, j) => (j === gi ? { ...x, filters: nextFilters } : x)));
              },
            ),
          )}
          <button type="button" className="btn sm ghost" onClick={() => setGroups(groups.map((x, j) => (j === gi ? { ...x, filters: [...x.filters, { column: cols[0].id, op: opsFor(cols[0])[0] }] } : x)))}>
            <Plus size={13} />{t("组内加条件")}
          </button>
        </div>
      ))}
      <div className="dt-filter-actions">
        <button className="btn sm ghost" onClick={() => set([...view.filters, { column: cols[0].id, op: opsFor(cols[0])[0] }])}><Plus size={13} />{t("加条件")}</button>
        {groups.length < 10 && (
          <button type="button" className="btn sm ghost" onClick={() => setGroups([...groups, { match: "any", filters: [{ column: cols[0].id, op: opsFor(cols[0])[0] }] }])}>
            <Plus size={13} />{t("加条件组")}
          </button>
        )}
      </div>
    </div>
  );
}

function FilterValue({ tableId, col, op, value, onChange }: { tableId: string; col: Column; op: FilterOp; value: unknown; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(value === undefined || value === null ? "" : Array.isArray(value) ? value.join(", ") : String(value));
  const [relItems, setRelItems] = useState<{ id: string; title: string }[]>([]);
  const commitTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    setText(value === undefined || value === null ? "" : Array.isArray(value) ? value.join(", ") : String(value));
  }, [value]);
  useEffect(() => () => { clearTimeout(commitTimer.current); }, [col.id, op]);
  useEffect(() => {
    if (col.type !== "relation") return;
    let active = true;
    Tables.candidates(tableId, col.id, "").then((r) => { if (active) setRelItems(r.items); }).catch(() => undefined);
    return () => { active = false; };
  }, [tableId, col.id, col.type]);

  if (col.type === "checkbox") {
    return <select className="select" value={value === true || value === "true" ? "true" : "false"} onChange={(e) => onChange(e.target.value === "true")}>
      <option value="true">{t("已勾选")}</option><option value="false">{t("未勾选")}</option>
    </select>;
  }
  if ((col.type === "select" || col.type === "multi") && col.choices?.length) {
    if (op === "in") {
      const picked = Array.isArray(value)
        ? value.map(String)
        : typeof value === "string" && value.trim()
          ? value.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean)
          : [];
      const toggle = (name: string) => {
        const next = picked.includes(name) ? picked.filter((x) => x !== name) : [...picked, name];
        onChange(next);
      };
      return (
        <div className="dt-filter-in">
          {col.choices.map((c) => (
            <button key={c.name} type="button" className={`dt-chip c-${c.color || "gray"} ${picked.includes(c.name) ? "on" : "off"}`}
              aria-pressed={picked.includes(c.name)} onClick={() => toggle(c.name)}>
              {c.name}
            </button>
          ))}
        </div>
      );
    }
    return <select className="select" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
      <option value="" />
      {col.choices.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
    </select>;
  }
  if (col.type === "date") {
    const str = String(value ?? "");
    const presetHit = DATE_FILTER_PRESETS.some((p) => p.value === str);
    return (
      <div className="dt-filter-date">
        <select className="select" aria-label={t("日期预设")} value={presetHit ? str : "__custom"}
          onChange={(e) => {
            if (e.target.value === "__custom") onChange(presetHit ? "" : str);
            else onChange(e.target.value);
          }}>
          <option value="__custom">{t("指定日期")}</option>
          {DATE_FILTER_PRESETS.map((p) => (
            <option key={p.value} value={p.value}>{lang === "en" ? p.en : p.zh}</option>
          ))}
        </select>
        {!presetHit && (
          <input className="input" type="date" value={/^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : ""}
            onChange={(e) => { setText(e.target.value); onChange(e.target.value); }} />
        )}
      </div>
    );
  }
  if (col.type === "relation" && relItems.length > 0 && (op === "eq" || op === "ne")) {
    return (
      <select className="select" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
        <option value="" />
        {relItems.map((it) => <option key={it.id} value={it.title}>{it.title || t("（未命名）")}</option>)}
      </select>
    );
  }
  const scheduleCommit = (next: string) => {
    clearTimeout(commitTimer.current);
    commitTimer.current = setTimeout(() => {
      commitTimer.current = undefined;
      onChangeRef.current(next);
    }, 300);
  };
  return <input className="input" value={text} placeholder={t("值")}
    onChange={(e) => { const next = e.target.value; setText(next); scheduleCommit(next); }}
    onBlur={() => { clearTimeout(commitTimer.current); commitTimer.current = undefined; if (text !== String(value ?? "")) onChange(text); }}
    onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { clearTimeout(commitTimer.current); commitTimer.current = undefined; onChange(text); } }} />;
}

function BulkEditDialog({ table, count, onClose, onApply }: {
  table: TableMeta; count: number; onClose: () => void; onApply: (colId: string, value: unknown) => Promise<void>;
}) {
  const editableCols = useMemo(() => table.columns.filter((c) => !isReadOnlyColumn(c) && c.type !== "relation" && c.type !== "attachment"), [table.columns]);
  const [colId, setColId] = useState(editableCols[0]?.id ?? "");
  const [clearMode, setClearMode] = useState(false);
  const [val, setVal] = useState<string>("");
  const [boolVal, setBoolVal] = useState(true);
  const [multiVal, setMultiVal] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const col = editableCols.find((c) => c.id === colId) ?? editableCols[0];

  const submit = async () => {
    if (!col || busy) return;
    setBusy(true);
    try {
      let nextVal: unknown;
      if (clearMode) nextVal = col.type === "checkbox" ? false : col.type === "multi" ? [] : null;
      else if (col.type === "checkbox") nextVal = boolVal;
      else if (col.type === "multi") nextVal = multiVal;
      else if (col.type === "date") nextVal = val.replace("T", " ") || null;
      else nextVal = val === "" ? null : val;
      await onApply(col.id, nextVal);
    } finally { setBusy(false); }
  };

  if (!col) {
    return (
      <Modal closeButton title={t("批量修改")} onClose={onClose} actions={<button className="btn ghost" onClick={onClose}>{t("关闭")}</button>}>
        <p className="hint">{t("这张表没有可批量修改的列。")}</p>
      </Modal>
    );
  }
  return (
    <Modal closeButton title={t("批量修改 {n} 行", { n: count })} onClose={() => { if (!busy) onClose(); }} actions={<>
      <button className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy} onClick={() => void submit()}>{busy ? t("正在保存…") : t("应用修改")}</button>
    </>}>
      <label className="field"><span>{t("目标列")}</span>
        <select className="select" value={col.id} onChange={(e) => { setColId(e.target.value); setVal(""); setMultiVal([]); setClearMode(false); }}>
          {editableCols.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <div className="field-inline">
        <Toggle checked={clearMode} onChange={setClearMode} />
        <span>{t("清空该列的值")}</span>
      </div>
      {!clearMode && (
        <div className="field"><span>{t("新值")}</span>
          {col.type === "checkbox" ? (
            <select className="select" value={boolVal ? "true" : "false"} onChange={(e) => setBoolVal(e.target.value === "true")}>
              <option value="true">{t("已勾选")}</option>
              <option value="false">{t("未勾选")}</option>
            </select>
          ) : col.type === "select" && col.choices?.length ? (
            <select className="select" value={val} onChange={(e) => setVal(e.target.value)}>
              <option value="">{t("（空）")}</option>
              {col.choices.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
            </select>
          ) : col.type === "multi" && col.choices?.length ? (
            <div className="dt-filter-in">
              {col.choices.map((c) => (
                <button key={c.name} type="button" className={`dt-chip c-${c.color || "gray"} ${multiVal.includes(c.name) ? "on" : "off"}`}
                  onClick={() => setMultiVal((cur) => cur.includes(c.name) ? cur.filter((x) => x !== c.name) : [...cur, c.name])}>
                  {c.name}
                </button>
              ))}
            </div>
          ) : (
            <input className="input" autoFocus type={col.type === "date" ? (col.time ? "datetime-local" : "date") : "text"}
              inputMode={col.type === "number" ? "decimal" : undefined} value={val}
              onChange={(e) => setVal(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
          )}
        </div>
      )}
    </Modal>
  );
}

function SortEditor({ table, view, onChange }: { table: TableMeta; view: TableView; onChange: (p: Partial<TableView>) => void }) {
  const set = (sorts: ViewSort[]) => onChange({ sorts });
  const cols = table.columns;
  return (
    <div className="dt-editor">
      {view.sorts.length === 0 && <p className="hint">{t("按添加的先后排列。")}</p>}
      {view.sorts.map((s, i) => (
        <div key={i} className="dt-filter-row">
          <select className="select" value={s.column} onChange={(e) => set(view.sorts.map((x, j) => (j === i ? { ...x, column: e.target.value } : x)))}>
            {cols.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          <div className="segmented">
            <button className={!s.desc ? "on" : ""} onClick={() => set(view.sorts.map((x, j) => (j === i ? { ...x, desc: false } : x)))}>{t("升序")}</button>
            <button className={s.desc ? "on" : ""} onClick={() => set(view.sorts.map((x, j) => (j === i ? { ...x, desc: true } : x)))}>{t("降序")}</button>
          </div>
          <button className="icon-btn xs" onClick={() => set(view.sorts.filter((_, j) => j !== i))} aria-label={t("删除排序")}><X size={13} /></button>
        </div>
      ))}
      {view.sorts.length < 5 && <button className="btn sm ghost" onClick={() => set([...view.sorts, { column: cols.find((c) => !view.sorts.some((s) => s.column === c.id))?.id ?? cols[0].id }])}><Plus size={13} />{t("加排序")}</button>}
    </div>
  );
}

function FieldsEditor({ table, view, onChange, onReorder,moveTo }: { moveTo:(ids:string[])=>void; table: TableMeta; view: TableView; onChange: (p: Partial<TableView>) => void; onReorder: (ids: string[]) => void }) {
  const [picked,setPicked]=useState<string[]>([]);
  const ids = table.columns.map((c) => c.id);
  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= ids.length) return;
    const next = [...ids];
    [next[i], next[j]] = [next[j], next[i]];
    onReorder(next);
  };
  return (
    <div className="dt-editor">
      {picked.length>0&&<button className="btn sm" onClick={()=>moveTo(ids.filter(id=>picked.includes(id)))}>{t("移动选中的 {n} 列",{n:picked.length})}</button>}
      {table.columns.map((c, i) => {
        const Icon = TYPE_ICON[c.type];
        const hidden = view.hidden.includes(c.id);
        return (
          <div key={c.id} className="dt-field-row">
            <input type="checkbox" aria-label={t("选中列「{name}」",{name:c.name})} checked={picked.includes(c.id)}
              onChange={e=>setPicked(e.target.checked?[...picked,c.id]:picked.filter(id=>id!==c.id))}/>
            <button className="icon-btn xs" disabled={i === 0} onClick={() => onChange({ hidden: hidden ? view.hidden.filter((h) => h !== c.id) : [...view.hidden, c.id] })}
              aria-label={hidden ? t("显示") : t("隐藏")} title={i === 0 ? t("第一列不能隐藏") : hidden ? t("显示") : t("隐藏")}>{hidden ? <EyeOff size={14} /> : <Eye size={14} />}</button>
            <Icon size={13} className="dt-th-icon" />
            <span className={`dt-field-name ${hidden ? "off" : ""}`}>{c.name}</span>
            <button className="icon-btn xs" disabled={i === 0} onClick={() => move(i, -1)} aria-label={t("上移")}><ArrowUp size={13} /></button>
            <button className="icon-btn xs" disabled={i === ids.length - 1} onClick={() => move(i, 1)} aria-label={t("下移")}><ArrowDown size={13} /></button>
          </div>
        );
      })}
      {view.hidden.length > 0 && <button className="btn sm ghost" onClick={() => onChange({ hidden: [] })}>{t("全部显示")}</button>}
    </div>
  );
}

// MARK: 编辑列

function ColumnDialog({ table, tables, column, before, after, onClose, onSaved }: {
  table: TableMeta; tables: TableMeta[]; column?: Column; before?:string; after?: string; onClose: () => void; onSaved: (m: TableMeta) => void;
}) {
  const [count,setCount]=useState(1);
  const editing = !!column;
  const [name, setName] = useState(column?.name ?? "");
  const [type, setType] = useState<ColumnType>(column?.type ?? "text");
  const [desc, setDesc] = useState(column?.description ?? "");
  const [choices, setChoices] = useState<(Choice & { from?: string })[]>(() => (column?.choices ?? []).map((c) => ({ ...c, from: c.name })));
  const [time, setTime] = useState(!!column?.time);
  const [style, setStyle] = useState(column?.format?.style ?? "plain");
  const [grouping,setGrouping]=useState(column?.format?.grouping);
  const [decimals, setDecimals] = useState<string>(column?.format?.decimals == null ? "" : String(column.format.decimals));
  const [symbol, setSymbol] = useState(column?.format?.symbol ?? (lang === "zh" ? "¥" : "$"));
  const [target, setTarget] = useState<string>(() => (column?.target ? ("note" in column.target ? "__notes" : column.target.table) : tables.find((x) => x.id !== table.id)?.id ?? "__notes"));
  const [single, setSingle] = useState(!!column?.single);
  const [ratingMax, setRatingMax] = useState(column?.max ?? 5);
  const [prefix, setPrefix] = useState(column?.prefix ?? "");
  const [padWidth, setPadWidth] = useState(column?.pad ?? 4);
  const relCols = useMemo(() => table.columns.filter((c) => c.type === "relation" && c.target && "table" in c.target && c.id !== column?.id), [table.columns, column?.id]);
  const [relColId, setRelColId] = useState(column?.lookup?.relationCol ?? column?.rollup?.relationCol ?? relCols[0]?.id ?? "");
  const selectedRel = relCols.find((c) => c.id === relColId);
  const relTargetTable = selectedRel?.target && "table" in selectedRel.target ? tables.find((x) => x.id === (selectedRel.target as { table: string }).table) : null;
  const [targetColId, setTargetColId] = useState(column?.lookup?.targetCol ?? column?.rollup?.targetCol ?? "");
  const [rollupFn, setRollupFn] = useState<RollupFn>(column?.rollup?.fn ?? "sum");
  const [required, setRequired] = useState(!!column?.required);
  const [unique, setUnique] = useState(!!column?.unique);
  const [aiPrompt, setAiPrompt] = useState(column?.ai?.prompt ?? "");
  const [aiAuto, setAiAuto] = useState(!!column?.ai?.autoOnAdd);
  const [defaultText, setDefaultText] = useState(() => {
    const dv = column?.defaultValue;
    if (dv === undefined || dv === null) return "";
    return Array.isArray(dv) ? dv.join(", ") : String(dv);
  });
  const [source,setSource]=useState(column?.choiceRange?.table??"");
  const [sourceCol,setSourceCol]=useState(column?.choiceRange?.column??"");
  const [start,setStart]=useState(String(column?.choiceRange?.start??1));
  const [end,setEnd]=useState(String(column?.choiceRange?.end??""));
  const sources=tables.filter(s=>s.id!==table.id);
  const sourceFields=sources.find(s=>s.id===source)?.columns.filter(c=>!["multi","relation"].includes(c.type))??[];
  const linked=type==="select" && !!source;
  const originalRange=column?.choiceRange;
  const preserved=originalRange && originalRange.table===source && originalRange.column===sourceCol &&
    +start===originalRange.start && end===String(originalRange.end??"") ? originalRange : undefined;
  const invalid=linked && (preserved?.parts?.length===0 || !sourceFields.some(c=>c.id===sourceCol) || !Number.isInteger(+start) || +start<1 ||
    +start>1048575 || (end!=="" && (!Number.isInteger(+end) || +end<+start || +end>1048575)));
  const original=formulaRefs(column?.formula??"",table,tables);
  const [formula, setFormula] = useState(original);
  const special=useMemo(()=>column?.sheetOps?rowFormulas(column,table,tables):[],[column,table,tables]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState("");
  const [asking, setAsking] = useState(false);
  const [suggestion, setSuggestion] = useState<FormulaSuggestion | null>(null);
  const isFirst = table.columns[0]?.id === column?.id || (!editing && (table.columns.length === 0||before===table.columns[0]?.id));
  const relTarget = editing && column?.type === "relation" && type === "relation";
  const isReadOnlyType = isReadOnlyColumn({ type });
  const canUnique = !isReadOnlyType && type !== "checkbox" && type !== "attachment" && type !== "multi" && type !== "relation";
  const canAiFill = type === "text" || type === "select" || type === "multi" || type === "number";
  const lookupInvalid = type === "lookup" && (!relColId || !targetColId);
  const rollupInvalid = type === "rollup" && (!relColId || (rollupFn !== "count" && !targetColId));

  const save = async () => {
    setBusy(true);
    setError(null);
    const c: Partial<Omit<Column, "ai">> & { ai?: Column["ai"] | null; renames?: Record<string, string> } = { name: name.trim(), type, description: desc.trim() };
    if (type==="select") c.choiceRange=linked ? preserved??{table:source,column:sourceCol,start:+start,...(end?{end:+end}:{})} : null;
    if (!linked && (type === "select" || type === "multi")) {
      c.choices = choices.filter((x) => x.name.trim()).map((x) => ({ name: x.name.trim(), color: x.color }));
      c.renames = Object.fromEntries(choices.filter((x) => x.from && x.from !== x.name.trim() && x.name.trim()).map((x) => [x.from!, x.name.trim()]));
    }
    if (type === "date") c.time = time;
    if (type === "number" || type === "formula" || type === "rollup") c.format = { grouping, style: style as "plain", decimals: decimals === "" ? null : Number(decimals), ...(style === "currency" ? { symbol } : {}) };
    if (type === "rating") c.max = ratingMax;
    if (type === "auto_number") { c.prefix = prefix; c.pad = padWidth; }
    if (type === "lookup") c.lookup = { relationCol: relColId, targetCol: targetColId };
    if (type === "rollup") c.rollup = { relationCol: relColId, ...(targetColId ? { targetCol: targetColId } : {}), fn: rollupFn };
    if (type === "relation" && !relTarget) c.target = target === "__notes" ? { note: true } : { table: target };
    if (type === "relation") c.single = single;
    if (type === "formula") c.formula = formula===original ? column?.formula : formulaRefs(formula,table,tables,true);
    if (!isReadOnlyType) {
      c.required = required;
      if (canUnique) c.unique = unique;
      c.defaultValue = defaultText.trim() === "" ? null : defaultText.trim();
      if (canAiFill) {
        c.ai = aiPrompt.trim() ? { prompt: aiPrompt.trim(), ...(aiAuto ? { autoOnAdd: true } : {}) } : (editing && column?.ai ? null : undefined);
      }
    }
    try {
      onSaved(editing ? await Tables.updateColumn(table.id, column!.id, c) : await Tables.addColumn(table.id, c as Partial<Column>, after, before, type === "text" ? count : 1));
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  /// 一句话写公式：模型写好、服务器校验并用前几行试算，填进公式框；名字没填时顺便填上
  const suggest = async () => {
    if (!ask.trim() || asking) return;
    setAsking(true);
    setError(null);
    try {
      const r = await Tables.suggestFormula(table.id, ask, editing && column?.type === "formula" ? column.id : undefined);
      r.formula=formulaRefs(r.formula,table,tables);
      setFormula(r.formula);
      if (!name.trim()) setName(r.name);
      setSuggestion(r);
    } catch (e) { setError(errorText(e)); } finally { setAsking(false); }
  };

  const types = COLUMN_TYPES.filter((k) => !(isFirst && k === "relation"));
  return (
    <Modal closeButton title={editing ? t("编辑列") : t("加一列")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={!name.trim() || busy || invalid || lookupInvalid || rollupInvalid || (type === "formula" && !formula.trim())} onClick={save}>{t("保存")}</button>
    </>}>
      {!editing&&type==="text"&&<label className="field"><span>{t("插入列数")}</span><input type="number" className="input" min={1} max={120-table.columns.length} value={count||""} onChange={e=>setCount(Number(e.target.value))}/></label>}
      <label className="field"><span>{t("列名")}</span><input className="input" autoFocus value={name} onChange={(e) => { setName(e.target.value); setError(null); }} /></label>
      <div className="field"><span>{t("类型")}</span>
        <div className="dt-types">
          {types.map((k) => {
            const Icon = TYPE_ICON[k];
            return <button key={k} type="button" className={`dt-type ${type === k ? "on" : ""}`} onClick={() => { setType(k); setError(null); }}><Icon size={14} />{typeLabel(k)}</button>;
          })}
        </div>
        {editing && column && type !== column.type && <p className="hint">{t("换类型时，已有的值按显示的文字转换；转换不了的会清空。")}</p>}
      </div>

      {type==="select" && <div className="field">
        <label>{t("选项来源")}
          <select className="select" value={source} onChange={e=>{setSource(e.target.value);setSourceCol("");setStart("1");setEnd("");}}>
            <option value="">{t("手动设置选项")}</option>
            {source && !sources.some(s=>s.id===source) && <option value={source}>{t("来源已不可用")}</option>}
            {sources.map(s=><option key={s.id} value={s.id}>{s.workbook ? (s.workbook.id===table.workbook?.id?"":s.workbook.name+" / ")+s.workbook.sheet : s.name}</option>)}
          </select>
        </label>
        {linked && <>
          <label>{t("来源列")}<select className="select" value={sourceCol} onChange={e=>setSourceCol(e.target.value)}>
            <option value="">{t("选择一列")}</option>
            {sourceFields.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
          </select></label>
          <div className="field-inline">
            <label>{t("起始行")}<input className="input" type="number" min={1} value={start} onChange={e=>setStart(e.target.value)}/></label>
            <label>{t("结束行")}<input className="input" type="number" min={+start||1} value={end} placeholder={t("至末行")} onChange={e=>setEnd(e.target.value)}/></label>
          </div>
          <p className="hint">{t("按来源表原始顺序，从第 1 条数据开始，不计表头。结束行留空可包含新增行。空值和重复项自动忽略。")}</p>
          {preserved?.parts && <p className="hint">{preserved.parts.map(s=>s.start+"–"+(s.end??t("至末行"))).join(", ") || "#REF!"}</p>}
          {invalid && sourceCol && <p className="error-text">{t("请检查来源列和行范围")}</p>}
        </>}
      </div>}
      {!linked && (type === "select" || type === "multi") && (
        <div className="field"><span>{t("选项")}</span>
          {choices.map((c, i) => (
            <div key={i} className="dt-choice-row">
              <button type="button" className={`dt-swatch c-${c.color || "gray"}`} title={t("换颜色")}
                onClick={() => setChoices(choices.map((x, j) => (j === i ? { ...x, color: CHOICE_COLORS[(CHOICE_COLORS.indexOf(x.color) + 1) % CHOICE_COLORS.length] } : x)))} />
              <input className="input" value={c.name} onChange={(e) => setChoices(choices.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              <button type="button" className="icon-btn xs" onClick={() => setChoices(choices.filter((_, j) => j !== i))} aria-label={t("删除选项")}><X size={13} /></button>
            </div>
          ))}
          <button type="button" className="btn sm ghost" style={{ justifySelf: "start" }} onClick={() => setChoices([...choices, { name: "", color: CHOICE_COLORS[(choices.length + 1) % CHOICE_COLORS.length] }])}><Plus size={13} />{t("加选项")}</button>
          {editing && <p className="hint">{t("删掉的选项会从已有的值里去掉。")}</p>}
        </div>
      )}

      {type === "date" && <div className="field-inline"><Toggle checked={time} onChange={setTime} /><span>{t("带时间")}</span></div>}

      {type === "rating" && (
        <label className="field"><span>{t("最高星级")}</span>
          <select className="select" value={ratingMax} onChange={(e) => setRatingMax(Number(e.target.value))}>
            {[3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n} value={n}>{t("{n} 星", { n })}</option>)}
          </select>
        </label>
      )}

      {type === "auto_number" && (
        <div className="field"><span>{t("编号格式")}</span>
          <div className="field-inline">
            <label style={{ flex: 1 }}><span>{t("前缀（可选）")}</span>
              <input className="input" value={prefix} maxLength={20} placeholder="REQ-" onChange={(e) => setPrefix(e.target.value)} />
            </label>
            <label style={{ width: 110 }}><span>{t("补零位数")}</span>
              <select className="select" value={padWidth} onChange={(e) => setPadWidth(Number(e.target.value))}>
                <option value={0}>{t("不补零")}</option>
                {[2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{t("{n} 位", { n })}</option>)}
              </select>
            </label>
          </div>
          <p className="hint">{t("示例：{sample}，新增记录时由服务端按序自动生成。", { sample: `${prefix}${padWidth ? String(1).padStart(padWidth, "0") : "1"}` })}</p>
        </div>
      )}

      {(type === "lookup" || type === "rollup") && (
        <div className="field">
          <span>{type === "lookup" ? t("查找配置") : t("汇总配置")}</span>
          {relCols.length === 0 ? (
            <p className="error-text">{t("当前表还没有指向其他表的关联列，请先添加关联列。")}</p>
          ) : (
            <div className="dt-editor">
              <label>{t("经由关联列")}
                <select className="select" value={relColId} onChange={(e) => { setRelColId(e.target.value); setTargetColId(""); }}>
                  {relCols.map((rc) => <option key={rc.id} value={rc.id}>{rc.name}</option>)}
                </select>
              </label>
              {type === "rollup" && (
                <label>{t("汇总方式")}
                  <select className="select" value={rollupFn} onChange={(e) => setRollupFn(e.target.value as RollupFn)}>
                    {ROLLUP_FNS.map((fn) => <option key={fn} value={fn}>{SUMMARY_LABEL[fn]()}</option>)}
                  </select>
                </label>
              )}
              {(type === "lookup" || rollupFn !== "count") && (
                <label>{t("目标字段")}
                  <select className="select" value={targetColId} onChange={(e) => setTargetColId(e.target.value)}>
                    <option value="">{t("选择一列")}</option>
                    {(relTargetTable?.columns ?? []).map((tc) => <option key={tc.id} value={tc.id}>{tc.name}</option>)}
                  </select>
                </label>
              )}
            </div>
          )}
        </div>
      )}

      {(type === "number" || type === "formula" || type === "rollup") && (
        <div className="field"><span>{type === "formula" || type === "rollup" ? t("结果是数字时的显示方式") : t("显示方式")}</span>
          <div className="dt-format">
            <div className="segmented">
              {([["plain", t("数字")], ["percent", t("百分比")], ["currency", t("货币")]] as const).map(([k, l]) =>
                <button key={k} type="button" className={style === k ? "on" : ""} onClick={() => setStyle(k)}>{l}</button>)}
            </div>
            {style === "currency" && <input className="input" style={{ width: 60 }} value={symbol} onChange={(e) => setSymbol(e.target.value)} aria-label={t("货币符号")} />}
            <select className="select" style={{ width: "auto" }} value={decimals} onChange={(e) => setDecimals(e.target.value)} aria-label={t("小数位数")}>
              <option value="">{t("小数位：自动")}</option>
              {[0, 1, 2, 3, 4].map((n) => <option key={n} value={n}>{t("{n} 位小数", { n })}</option>)}
            </select>
            <div className="field-inline"><Toggle label={t("千分位分隔符")} checked={grouping??(style==="currency")} onChange={setGrouping}/>
              <span>{t("千分位分隔符")} (1,234)</span></div>
          </div>
        </div>
      )}

      {type === "relation" && (
        <div className="field"><span>{t("关联到")}</span>
          <select className="select" value={target} disabled={relTarget} onChange={(e) => setTarget(e.target.value)}>
            {tables.map((x) => <option key={x.id} value={x.id}>{x.id === table.id ? t("{name}（本表）", { name: x.name }) : x.name}</option>)}
            <option value="__notes">{t("知识库的页面")}</option>
          </select>
          {!relTarget && target !== "__notes" && target !== table.id && <p className="hint">{t("「{target}」里会自动加一列「{name}」，两边看到的是同一份关联。", { target: tables.find((x) => x.id === target)?.name ?? "", name: table.name })}</p>}
          {relTarget && <p className="hint">{t("关联的目标建好后不能改。")}</p>}
          <div className="field-inline"><Toggle checked={single} onChange={setSingle} /><span>{t("只能关联一条")}</span></div>
        </div>
      )}

      {type === "formula" && (
        <div className="field"><span>{t("公式")}</span>
          {special.length>0 && <><span className="hint">{t("Excel 逐行公式（只读）")}</span>
            <textarea className="textarea dt-formula" rows={Math.min(8,special.length+2)} readOnly value={special.join("\n")}/></>}
          {(!special.length || original!=='""') && <><div className="dt-ask">
            <Sparkles size={14} />
            <input className="input" value={ask} onChange={(e) => setAsk(e.target.value)} placeholder={t("用一句话说要算什么，例如：单价乘数量，打八折")}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void suggest(); } }} />
            <button type="button" className="btn sm" disabled={!ask.trim() || asking} onClick={() => void suggest()}>{asking ? t("正在写…") : t("写公式")}</button>
          </div>
          {suggestion && suggestion.formula === formula && (
            <div className="dt-suggest">
              {suggestion.explain && <p>{suggestion.explain}</p>}
              {suggestion.preview.length > 0 && (
                <table><tbody>{suggestion.preview.map((p, i) => <tr key={i}><td>{p.title || t("（无名称）")}</td><td>{p.value || "—"}</td></tr>)}</tbody></table>
              )}
            </div>
          )}
          <FormulaEditor
            table={table}
            tables={tables}
            editingCol={column}
            value={formula}
            onChange={(v) => { setFormula(v); setError(null); }}
          /></>
          }
        </div>
      )}

      {!isReadOnlyType && (
        <div className="field dt-constraints">
          <span>{t("校验与默认值")}</span>
          <div className="field-inline">
            <Toggle checked={required} onChange={setRequired} /><span>{t("必填")}</span>
            {canUnique && <><Toggle checked={unique} onChange={setUnique} /><span>{t("唯一值")}</span></>}
          </div>
          {type !== "attachment" && type !== "relation" && (
            <input className="input" value={defaultText} onChange={(e) => setDefaultText(e.target.value)}
              placeholder={t("默认值（可选，新增行时自动填充）")} />
          )}
        </div>
      )}

      {canAiFill && (
        <div className="field dt-constraints">
          <span>{t("AI 自动填充（可选）")}</span>
          <textarea
            className="textarea"
            rows={2}
            value={aiPrompt}
            onChange={(e) => setAiPrompt(e.target.value)}
            placeholder={t("例如：根据 {标题} 和 {备注} 自动归类行业或提炼摘要")}
          />
          {aiPrompt.trim() && (
            <div className="field-inline">
              <Toggle checked={aiAuto} onChange={setAiAuto} />
              <span>{t("配置后可在列菜单一键批量填充空单元格")}</span>
            </div>
          )}
        </div>
      )}

      <label className="field"><span>{t("说明（可选）")}</span><input className="input" value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
      {error && <p className="error-text">{error}</p>}
    </Modal>
  );
}

// MARK: 整行

/// 一条修改里的各列：改之前 → 改之后（新增的只有新值，删除的只有原值）
function ChangeFields({ fields, mode }: { fields: ChangeField[]; mode: "add" | "update" | "delete" }) {
  if (!fields.length) return null;
  return (
    <div className="dt-change">
      {fields.map((f, i) => (
        <div key={i} className="dt-change-row">
          <span className="dt-change-name">{f.name}</span>
          <span className="dt-change-val">
            {mode !== "add" && f.old && <span className={mode === "update" ? "dt-change-old" : ""}>{f.old}</span>}
            {mode === "update" && <span className="dt-change-arrow">→</span>}
            {mode !== "delete" && <span>{f.value || <i>{t("（空）")}</i>}</span>}
          </span>
        </div>
      ))}
    </div>
  );
}

/// 表格上方：助理从对话里看出该记一笔的，等用户确认。接受才写进表格（之后可以在修改记录里恢复）
function SuggestionBar({ tableId, list, onDone, onOpenRow }: { tableId: string; list: RowSuggestionView[]; onDone: (id: string) => void; onOpenRow: (rowId: string) => void }) {
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (s: RowSuggestionView, accept: boolean) => {
    setBusy(s.id);
    try {
      if (accept) { await Tables.acceptSuggestion(tableId, s.id); toast(s.action === "add" ? t("已加进表格") : t("已修改")); }
      else await Tables.rejectSuggestion(tableId, s.id);
      onDone(s.id);
    } catch (e) { toast(errorText(e)); } finally { setBusy(null); }
  };
  return (
    <div className="dt-sug">
      <button className="dt-sug-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Sparkles size={14} />{t("助理建议 {n} 条记录", { n: list.length })}
        <span className="dt-sug-hint">{t("来自对话，接受后才写进表格")}</span>
      </button>
      {open && list.map((s) => (
        <div key={s.id} className="dt-sug-item">
          <div className="dt-sug-main">
            <div className="dt-sug-title">
              {s.action === "add" ? t("新增一行") : s.missing ? t("修改一行（这一行已经不在了）") : <>{t("修改")} <button className="link-btn" onClick={() => s.rowId && onOpenRow(s.rowId)}>{s.rowTitle || t("（未命名）")}</button></>}
            </div>
            <ChangeFields fields={s.fields} mode={s.action} />
            {(s.reason || s.source) && <div className="dt-sug-why">{s.reason}{s.reason && s.source ? " · " : ""}{s.source ? t("对话「{title}」", { title: s.source }) : ""} · {formatTime(s.ts)}</div>}
          </div>
          <div className="dt-sug-actions">
            <button className="btn sm primary" disabled={busy === s.id || s.missing} onClick={() => void act(s, true)}><Check size={13} />{t("接受")}</button>
            <button className="btn sm" disabled={busy === s.id} onClick={() => void act(s, false)}>{t("忽略")}</button>
          </div>
        </div>
      ))}
    </div>
  );
}

/// 修改记录：谁在什么时候加、改、删了哪一行，可以恢复（改的改回去，删的放回来，加的删掉）
function HistoryDialog({ table, rowId, onClose }: { table: TableMeta; rowId?: string; onClose: () => void }) {
  const [entries, setEntries] = useState<RowLogEntry[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const load = useCallback(async (before?: number) => {
    try {
      const r = await Tables.history(table.id, { row: rowId, before });
      setEntries((cur) => (before && cur ? [...cur, ...r.entries] : r.entries));
      setMore(r.more);
    } catch (e) { setError(errorText(e)); }
  }, [table.id, rowId]);
  useEffect(() => { void load(); }, [load]);
  const restore = async (e: RowLogEntry) => {
    setBusy(e.n);
    try {
      await Tables.restoreLog(table.id, e.n);
      toast(e.action === "add" ? t("已删掉这一行") : e.action === "delete" ? t("已放回表格") : t("已改回去"));
      await load();
    } catch (err) { toast(errorText(err)); } finally { setBusy(null); }
  };
  const who: Record<string, string> = { user: t("你"), assistant: t("助理"), suggestion: t("你（接受助理的建议）"), import: t("导入文件"), restore: t("恢复"), form: t("收集表单") };
  const what = { add: t("新增"), update: t("修改"), delete: t("删除") };
  return (
    <Modal title={rowId ? t("这一行的修改记录") : t("修改记录")} onClose={onClose} actions={<button className="btn primary" onClick={onClose}>{t("完成")}</button>}>
      <p className="hint" style={{ marginTop: 0 }}>{t("每次新增、修改、删除行都会记下来，保留 90 天。点「恢复」把那一次改动撤回去。")}</p>
      {error && <p className="error-text">{error}</p>}
      {entries && entries.length === 0 && <div className="empty">{t("还没有修改记录。")}</div>}
      <div className="dt-log">
        {entries?.map((e) => (
          <div key={e.n} className={`dt-log-item ${e.undone ? "undone" : ""}`}>
            <div className="dt-log-main">
              <div className="dt-log-head">
                <span className={`dt-log-act ${e.action}`}>{what[e.action]}</span>
                <b>{e.title || t("（未命名）")}</b>
                <span className="dt-log-meta">{who[e.actor] ?? e.actor} · {formatTime(e.ts)}{e.undone ? ` · ${t("已恢复")}` : ""}</span>
              </div>
              <ChangeFields fields={e.fields} mode={e.action} />
            </div>
            {!e.undone && <button className="btn sm" disabled={!e.restorable || busy === e.n} title={e.reason ?? ""} onClick={() => void restore(e)}><RotateCcw size={13} />{t("恢复")}</button>}
          </div>
        ))}
      </div>
      {more && entries && <button className="btn sm" style={{ marginTop: 10 }} onClick={() => void load(entries[entries.length - 1].n)}>{t("更早的")}</button>}
    </Modal>
  );
}

function RowDialog({ initial, table, tables, record, onClose, onChanged, onDeleted, onHistory }: {
  initial?:RowOut; table: TableMeta; tables: TableMeta[]; record: string | NewRow; onClose: () => void; onChanged: (r: RowOut) => void; onDeleted: (id: string) => void; onHistory: (id:string) => void;
}) {
  const [row, setRow] = useState<RowOut | null>(initial??null);
  const deferred = typeof record !== "string" && !!record.deferred && !row?.id;
  const rowId=typeof record==="string"?record:row?.id;
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<{ col: Column; anchor: HTMLElement } | null>(null);
  const [removing,setRemoving]=useState(false);
  const [creating,setCreating]=useState(false);
  const version = useTablesVersion((s) => s.tables[table.id] ?? 0);
  const confirm = useConfirm();
  const accept = (r: RowOut) => setRow(old => old?.id===r.id && old.rev>r.rev ? old : r);
  const observed=useRef(initial?version:-1);
  useEffect(()=>{
    if(typeof record==="string" || !record.ready)return;
    let active=true;
    record.ready.then(r=>{if(active)accept(r)},()=>{}); // Parent reports insertion errors.
    return ()=>{active=false};
  },[record]);
  useEffect(() => {
    if(!rowId){observed.current=version;return}
    if(observed.current===version)return;
    let active=true;
    Tables.row(table.id,rowId).then(r=>{if(active)accept(r)}).catch(e=>{if(active)setError(errorText(e))});
    return ()=>{active=false};
  }, [table.id, rowId, version]);
  const draftRef = useRef<Record<string, CellValue>>(initial?.values ?? {});
  // Keep the editor mounted while the server allocates the ID. Queue early
  // blur events in order, even when the user closes before insert returns.
  const writes=useRef(Promise.resolve());
  const save = (colId:string,v:unknown) => {
    if (deferred) {
      draftRef.current = { ...draftRef.current, [colId]: v as CellValue };
      setRow((old) => (old ? { ...old, values: { ...old.values, [colId]: v as CellValue } } : old));
      return Promise.resolve();
    }
    writes.current=writes.current.then(async()=>{
      const id=typeof record==="string"?record:(await record.ready!).id;
      const r=await Tables.updateRow(table.id,id,{[colId]:v});
      accept(r);
      onChanged(r);
    }).catch(e=>{toast(errorText(e),undefined,{error:true})});
    return writes.current;
  };
  const submitDeferred = async () => {
    if (typeof record === "string" || !record.onCreate || !row || creating) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest(".dt-form")) active.blur();
    setCreating(true);
    setError(null);
    try {
      const created = await record.onCreate(draftRef.current);
      accept(created);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setCreating(false);
    }
  };
  const close=()=>{
    // Escape and tapping the backdrop can unmount a focused input before blur.
    const active=document.activeElement;
    if(active instanceof HTMLElement && active.closest(".dt-form"))active.blur();
    onClose();
  };
  const title = row ? formatValue(table.columns[0], row.values[table.columns[0]?.id] ?? null) || t("（未命名）") : "";
  return (
    <Modal closeButton title={!rowId?t("新建行"):row ? title : t("记录")} onClose={close} actions={<>
      {row && rowId && <button disabled={removing} aria-busy={removing} className="btn danger" style={{ marginRight: "auto" }} onClick={async () => {
        if (!await confirm.ask(t("删除这一行？"), { confirm: t("删除"), danger: true })) return;
        try { setRemoving(true);await Tables.deleteRows(table.id, [row]); onDeleted(rowId); } catch (e) { setRemoving(false);toast(errorText(e)); }
      }}><Trash2 size={14} />{t("删除")}</button>}
      {row && rowId && <button className="btn" onClick={()=>onHistory(rowId)}><History size={14} />{t("修改记录")}</button>}
      {deferred ? (
        <>
          <button className="btn ghost" onClick={close}>{t("取消")}</button>
          <button className="btn primary" disabled={creating} onClick={() => void submitDeferred()}>{creating ? t("正在保存…") : t("创建")}</button>
        </>
      ) : (
        <button className="btn primary" onClick={close}>{t("完成")}</button>
      )}
    </>}>
      {error && <p className="error-text">{error}</p>}
      {row && <div className="modal-scroll dt-form">
        {table.columns.filter(c=>!c.sheetRange).map((c) => {
          const Icon = TYPE_ICON[c.type];
          return (
            <div key={c.id} className="dt-form-row">
              <div className="dt-form-label" title={c.description ?? ""}><Icon size={13} />{c.name}{c.required && <span className="dt-req">*</span>}</div>
              <div className="dt-form-value">
                <FieldEditor table={table} col={c} row={row} onSave={(v) => save(c.id, v)} onPick={(anchor) => setPick({ col: c, anchor })} />
              </div>
            </div>
          );
        })}
        <p className="hint">{rowId?t("创建于 {a} · 修改于 {b}", { a: formatTime(row.created), b: formatTime(row.mtime) }):deferred?t("填写必填字段后点击「创建」保存。"):t("正在添加行…")}</p>
      </div>}
      {pick && row && (
        <Popover anchor={pick.anchor} onClose={() => setPick(null)} width={pick.col.type === "relation" || pick.col.type === "attachment" ? 320 : 260}>
          {pick.col.type === "relation"
            ? <LinkPicker table={table} tables={tables} col={pick.col} links={row.links[pick.col.id] ?? []} onChange={(ids) => save(pick.col.id, ids)} />
            : pick.col.type === "attachment"
              ? <AttachmentPicker value={row.values[pick.col.id] ?? null} onChange={(items) => save(pick.col.id, items)} />
              : <ChoicePicker tableId={table.id} col={pick.col} value={row.values[pick.col.id] ?? null} onChange={async (v) => { await save(pick.col.id, v); if (pick.col.type === "select") setPick(null); }} />}
        </Popover>
      )}
      {confirm.node}
    </Modal>
  );
}

function FieldEditor({ table, col, row, onSave, onPick }: { table: TableMeta; col: Column; row: RowOut; onSave: (v: unknown) => void; onPick: (anchor: HTMLElement) => void }) {
  const v = row.values[col.id] ?? null;
  const initial = v === null ? "" : col.type === "date" && col.time ? String(v).replace(" ", "T") : String(v);
  const [text, setText] = useState(initial);
  useEffect(() => setText(initial), [initial]);
  const commit = () => { if (text !== initial) onSave(col.type === "date" ? text.replace("T", " ") : text); };
  if (isReadOnlyColumn(col)) {
    return <div className="dt-form-ro"><CellView table={table} col={col} row={row} expanded /></div>;
  }
  switch (col.type) {
    case "checkbox":
      return <Toggle checked={v === true} onChange={(x) => onSave(x)} />;
    case "rating":
      return <div className="dt-form-ro"><CellView table={table} col={col} row={row} onQuickSave={(val) => onSave(val)} /></div>;
    case "select": case "multi": case "relation": case "attachment":
      return (
        <button className="dt-form-pick" onClick={(e) => onPick(e.currentTarget)}>
          {(col.type === "relation" ? (row.links[col.id] ?? []).length : Array.isArray(v) ? v.length : v ? 1 : 0)
            ? <CellView table={table} col={col} row={row} expanded />
            : <span className="dt-placeholder">{col.type === "attachment" ? t("上传附件…") : col.type === "relation" ? t("选择…") : t("选择选项…")}</span>}
        </button>
      );
    case "text":
      return <textarea className="textarea dt-form-text" rows={Math.min(8, Math.max(1, text.split("\n").length))} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />;
    default: {
      const inputType = col.type === "date"
        ? (col.time ? "datetime-local" : "date")
        : col.type === "url" ? "url"
        : col.type === "email" ? "email"
        : col.type === "phone" ? "tel"
        : "text";
      const numeric = col.type === "number" || col.type === "progress";
      return <input className="input" type={inputType} inputMode={numeric ? "decimal" : undefined}
        placeholder={col.type === "progress" ? "0–100" : col.type === "url" ? "https://" : undefined}
        value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }} />;
    }
  }
}
