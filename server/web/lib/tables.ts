// 网页端的表格：REST 调用（/api/tables/...）和变化通知（WebSocket 的 tables_changed）
import type { ViewSpecV1, ViewResultV1 } from "../../src/views/protocol";
import { create } from "zustand";
import { navigate } from "wouter/use-browser-location";
import { api, auth, libraryFetch, APIError, saveBlob } from "./api";
import { t } from "./i18n";
import type { ImportPlan, ImportPreview } from "../../src/tables/importPlan";
import type { AutomationAction, AutomationLogEntry, AutomationTrigger, Column, ColumnAiConfig, ColumnSummaryValue, CondColor, CondFormatRule, DashboardChart, FilterGroup, FormFieldConfig, FormulaSuggestion, PublicFormField, PublicFormView, QueryResult as BaseQueryResult, RollupFn, RowLogEntry, RowOut, RowSuggestionView, SummaryFn, TableAutomation, TableFormConfig, TableMeta, TableView, ViewFilter, ViewSort } from "../../src/tables/types";

export type { RowLogEntry, RowSuggestionView, ChangeField, RowActor } from "../../src/tables/types";

export type { AutomationAction, AutomationLogEntry, AutomationTrigger, Column, ColumnAiConfig, ColumnSummaryValue, ColumnType, Choice, CondColor, CondFormatRule, DashboardChart, FilterGroup, FormFieldConfig, LookupConfig, PublicFormField, PublicFormView, RollupConfig, RollupFn, RowOut, SummaryFn, TableAutomation, TableFormConfig, TableMeta, TableView, ViewFilter, ViewSort, FilterOp, CellValue, LinkRef, FormulaSuggestion } from "../../src/tables/types";
export type QueryResult = BaseQueryResult & { tableRows?: number };
export { COND_COLORS, ROLLUP_FNS, SUMMARY_FNS, isReadOnlyColumn, layouts } from "../../src/tables/types";
export type { ImportPlan, ImportPreview } from "../../src/tables/importPlan";

/// 收到 tables_changed 时递增：list 是表格清单，tables[id] 是某张表的内容；seq / tableSeq 记录最新已知的 tablesSeq
export const useTablesVersion = create<{
  list: number;
  tables: Record<string, number>;
  seq: number;
  tableSeq: Record<string, number>;
  bump(id: string | null, tablesSeq?: number): void;
}>((set) => ({
  list: 0,
  tables: {},
  seq: 0,
  tableSeq: {},
  bump: (id, tablesSeq) =>
    set((s) => {
      const nextSeq = typeof tablesSeq === "number" && tablesSeq > s.seq ? tablesSeq : s.seq;
      const nextTableSeq =
        id && typeof tablesSeq === "number" && tablesSeq > (s.tableSeq[id] ?? 0)
          ? { ...s.tableSeq, [id]: tablesSeq }
          : s.tableSeq;
      return id
        ? { list: s.list + 1, tables: { ...s.tables, [id]: (s.tables[id] ?? 0) + 1 }, seq: nextSeq, tableSeq: nextTableSeq }
        : { list: s.list + 1, seq: nextSeq, tableSeq: nextTableSeq };
    }),
}));

// Only library navigation groups sheets. App bindings and relation pickers need every table.
export type DirectoryTable=Pick<TableMeta,"id"|"name"|"description"|"mtime"|"rows"|"workbook"> & {columnCount:number};
export function workbookList<T extends Omit<DirectoryTable,"columnCount">>(tables: T[]) {
  const groups = new Map<string,T[]>();
  for (const t of tables) {
    const key = t.workbook?.id ?? t.id;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(t);
  }
  return [...groups.values()].map(group => {
    group.sort((a,b)=>(a.workbook?.position??0)-(b.workbook?.position??0)||a.id.localeCompare(b.id));
    const first = group[0];
    return {...first, name:first.workbook?.name ?? first.name, sheets:group,
      mtime:Math.max(...group.map(t=>t.mtime)),rows:group.reduce((n,t)=>n+t.rows,0)};
  });
}

const enc = encodeURIComponent;

/// 跳到别处（另一张表的某行、关联的笔记）和下载导出的文件。网页里照常处理；
/// iPhone / Mac App 里的内置网页（web/embed/tables.tsx、editor.tsx）换成交给 App
export const tableHost: {
  open: (href: string) => void;
  /// 设了就由它下载（path 是 /api 后面的部分）
  save: ((path: string, filename: string) => void|Promise<void>) | null;
  /// 表格页带不带助理侧栏（App 里的内置表格页不带，助理在 App 自己的界面里）
  agent: boolean;
  /// App 里：点 ✨ 交给 App 打开它自己的助理面板，带上这张表、当前视图和勾选的行
  canShare?: () => boolean;
  share?: (source: string) => void;
  askAgent: ((ctx: { seq: number; id: string; name: string; view: string; viewName: string; rows: string[]; addPrompt?: string }) => void) | null;
} = {
  open: (href) => navigate(href),
  save: null,
  agent: true,
  askAgent: null,
};

// Translate the exact displayed local cursor into the server cursor only
// after replication. Never substitute a fresh selection for a stale one.
export async function tableSource(id:string, view:TableView, rows:string[], seq?:number) {
  if (rows.length>50) throw Error(t("最多选择 50 行"));
  if (seq===undefined) throw Error(t("请等待表格加载完成"));
  const result=await api<{seq?:number}>("POST","/tables/_selected",{ids:[id],seq,view});
  if (!Number.isSafeInteger(result.seq)) throw Error(t("表格尚未同步"));
  return result.seq!;
}

async function upload<T>(path: string, file: File): Promise<T> {
  const headers = new Headers({ "content-type": file.type || "application/octet-stream" });
  auth.headers(headers);
  const res = await libraryFetch(`${path}`, { method: "POST", headers, body: file });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try { const j = await res.json() as { error?: string }; if (j.error) msg = j.error; } catch { /* 不是 JSON */ }
    throw new APIError(msg, res.status);
  }
  return await res.json() as T;
}

export const Tables = {
  choices:(id:string,col:string)=>api<NonNullable<Column["choices"]>>("GET",`/tables/${enc(id)}/choices/${enc(col)}`),
  /// suggestions：各表待确认的记录建议条数
  directory:()=>api<{tables:DirectoryTable[];trash:DirectoryTable[];suggestions?:Record<string,number>}>("GET","/tables?directory=1"),
  active:()=>api<{tables:TableMeta[];suggestions?:Record<string,number>}>("GET","/tables?active=1"),
  removeBook:(id:string,sheets:string[])=>api("DELETE",`/tables/${enc(id)}/workbook`,{sheets}),
  list: () => api<{ tables: TableMeta[]; trash: TableMeta[]; seq: number; suggestions?: Record<string, number> }>("GET", "/tables"),
  /// 行的修改记录（新的在前）；row 只看这一行，before 翻页
  history: (id: string, q: { row?: string | null; before?: number | null } = {}) =>
    api<{ entries: RowLogEntry[]; more: boolean }>("GET", `/tables/${enc(id)}/history?${q.row ? `row=${enc(q.row)}&` : ""}${q.before ? `before=${q.before}` : ""}`),
  restoreLog: (id: string, n: number) => api<{ ok: true; rowId: string }>("POST", `/tables/${enc(id)}/history/${n}/restore`),
  restoreLogs: (id: string, ids: number[], target: "local" | "server" = "local") =>
    api<{ ok: true; restored: number; logIds: number[] }>(
      "POST",
      `/tables/${enc(id)}/history/restore-batch${target === "server" ? "?target=server" : ""}`,
      { ids },
    ),
  /// 助理建议的记录
  suggestions: (id: string) => api<{ suggestions: RowSuggestionView[] }>("GET", `/tables/${enc(id)}/suggestions`),
  acceptSuggestion: (id: string, sid: string) => api<{ row: RowOut }>("POST", `/tables/${enc(id)}/suggestions/${enc(sid)}/accept`),
  rejectSuggestion: (id: string, sid: string) => api<{ ok: boolean }>("POST", `/tables/${enc(id)}/suggestions/${enc(sid)}/reject`),
  /// 声明式 view 块
  view: (spec: ViewSpecV1 | (ViewSpecV1 & { query: ViewSpecV1["query"] & { search?: string } }), offset = 0) =>
    api<ViewResultV1>("POST", "/tables/view", { spec, page: { offset } }),
  /// 笔记里的 Markdown 表格转成表格（第一行是列名）
  fromMarkdown: (name: string, markdown: string) => api<TableMeta>("POST", "/tables/from-markdown", { name, markdown }),
  suggestFormula: (id: string, prompt: string, column?: string) => api<FormulaSuggestion>("POST", `/tables/${enc(id)}/formula/suggest`, { prompt, column }),
  previewFormula: (id: string, formula: string, column?: string, limit = 3) =>
    api<{ ok: boolean; error?: string; items: { rowId: string; title: string; value: string; error?: string }[] }>("POST", `/tables/${enc(id)}/formula/preview`, { formula, column, limit }),
  get: (id: string) => api<TableMeta>("GET", `/tables/${enc(id)}`),
  create: (b: { name: string; description?: string; columns?: Partial<Column>[] }) => api<TableMeta>("POST", "/tables", b),
  update: (id: string, b: { name?: string; description?: string; views?: TableView[] }) => api<TableMeta>("PATCH", `/tables/${enc(id)}`, b),
  addSheet: (id:string,name:string) => api<TableMeta>("POST", `/tables/${enc(id)}/sheets`, {name}),
  renameSheet: (id:string,name:string) => api<TableMeta>("PATCH", `/tables/${enc(id)}/sheets`, {name}),
  moveBook:(id:string,folder:string)=>api<TableMeta>("PATCH", `/tables/${enc(id)}/folder`, {folder}),
  renameBook: (id:string,name:string) => api<TableMeta>("PATCH", `/tables/${enc(id)}/workbook`, {name}),
  remove: (id: string) => api("DELETE", `/tables/${enc(id)}`),
  purge: (id: string) => api<{ ok: true }>("DELETE", `/tables/${enc(id)}?permanent=1`),
  restore: (id: string) => api<TableMeta>("POST", `/tables/${enc(id)}/restore`),
  query: (id: string, b: { since?: number; view?: string; filters?: ViewFilter[]; filterGroups?: FilterGroup[]; match?: "all" | "any"; sorts?: ViewSort[]; search?: string; offset?: number; limit?: number; ids?: string[]; summaries?: Record<string, SummaryFn> }) =>
    api<QueryResult & {seq:number; positions?:number[]}>("POST", `/tables/${enc(id)}/query`, b),
  summaries: (id: string, b: { view?: string; filters?: ViewFilter[]; filterGroups?: FilterGroup[]; match?: "all" | "any"; search?: string; ids?: string[]; summaries?: Record<string, SummaryFn> }) =>
    api<{ summaries: Record<string, ColumnSummaryValue>; seq: number }>("POST", `/tables/${enc(id)}/summaries`, b),
  addColumn: (id: string, column: Partial<Column> & { inverseName?: string }, after?: string,before?:string,count?:number) => api<TableMeta>("POST", `/tables/${enc(id)}/columns`, { column, after,before,count }),
  updateColumn: (id: string, col: string, patch: Omit<Partial<Column>, "ai"> & { ai?: Column["ai"] | null; renames?: Record<string, string> }) => api<TableMeta>("PATCH", `/tables/${enc(id)}/columns/${enc(col)}`, patch),
  deleteColumn: (id: string, col: string) => api<TableMeta>("DELETE", `/tables/${enc(id)}/columns/${enc(col)}`),
  reorderColumns: (id: string, ids: string[]) => api<TableMeta>("POST", `/tables/${enc(id)}/columns/order`, { ids }),
  candidates: (id: string, col: string, q: string) => api<{ items: { id: string; title: string; preview?: string[] }[] }>("GET", `/tables/${enc(id)}/columns/${enc(col)}/candidates?q=${enc(q)}`),
  aiFillColumn: (id: string, col: string, opts: { rowIds?: string[]; onlyEmpty?: boolean } = {}) =>
    api<{ filled: number; skipped: number; errors: number; conflicts?: number; aborted?: boolean; firstError?: string; errorCode?: string; logIds: number[]; rows: RowOut[] }>("POST", `/tables/${enc(id)}/columns/${enc(col)}/ai-fill`, opts),
  listForms: (id: string) => api<{ forms: TableFormConfig[] }>("GET", `/tables/${enc(id)}/forms`),
  createForm: (id: string, b: { title?: string; intro?: string; successMsg?: string; enabled?: boolean; fields?: FormFieldConfig[] }) =>
    api<TableFormConfig & { shareKey?: string }>("POST", `/tables/${enc(id)}/forms`, b),
  updateForm: (id: string, formId: string, b: { title?: string; intro?: string; successMsg?: string; enabled?: boolean; fields?: FormFieldConfig[] }) =>
    api<TableFormConfig>("PATCH", `/tables/${enc(id)}/forms/${enc(formId)}`, b),
  deleteForm: (id: string, formId: string) => api<{ ok: true }>("DELETE", `/tables/${enc(id)}/forms/${enc(formId)}`),
  listAutomations: (id: string) => api<{ automations: TableAutomation[]; logs: AutomationLogEntry[] }>("GET", `/tables/${enc(id)}/automations`),
  createAutomation: (id: string, b: { name?: string; enabled?: boolean; trigger: AutomationTrigger; action: AutomationAction }) =>
    api<TableAutomation>("POST", `/tables/${enc(id)}/automations`, b),
  updateAutomation: (id: string, autoId: string, b: { name?: string; enabled?: boolean; trigger?: AutomationTrigger; action?: AutomationAction }) =>
    api<TableAutomation>("PATCH", `/tables/${enc(id)}/automations/${enc(autoId)}`, b),
  deleteAutomation: (id: string, autoId: string) => api<{ ok: true }>("DELETE", `/tables/${enc(id)}/automations/${enc(autoId)}`),
  runDateAutomations: (id: string) => api<{ triggered: number }>("POST", `/tables/${enc(id)}/automations/run-dates`, {}),
  insert: (id: string, rows: Record<string, unknown>[], after?: string | null,before?:string) => api<{ rows: RowOut[]; logIds?: number[] }>("POST", `/tables/${enc(id)}/rows`, { rows, after,before }),
  row: (id: string, row: string) => api<RowOut>("GET", `/tables/${enc(id)}/rows/${enc(row)}`),
  updateRow: (id: string, row: string, values: Record<string, unknown>) => api<RowOut>("PATCH", `/tables/${enc(id)}/rows/${enc(row)}`, { values }),
  updateRows: (id: string, rows: { id: string; values: Record<string, unknown>; expectedRev?: number }[]) =>
    api<{ rows: RowOut[]; logIds: number[]; seq?: number }>("PATCH", `/tables/${enc(id)}/rows`, { rows }),
  batchWriteRows: (id: string, payload: { updates?: { id: string; values: Record<string, unknown> }[]; inserts?: Record<string, unknown>[] }) =>
    api<{ updated: RowOut[]; inserted: RowOut[]; logIds: number[] }>("POST", `/tables/${enc(id)}/rows/batch-write`, payload),
  deleteRows: (id: string, rows: Pick<RowOut, "id" | "rev">[], seq?: number) =>
    api<{ deleted: number; logIds?: number[] }>("POST", `/tables/${enc(id)}/rows/delete`, {
      ids: rows.map(row => row.id), revisions: rows.map(row => row.rev), seq,
    }),
  moveRows: (id: string, ids: string[], before: string | null,after?:string,position?:number) => api("POST", `/tables/${enc(id)}/rows/move`, { ids, before,after,position }),
  backlinks: (noteId: string) => api<{ links: { table: string; tableName: string; column: string; columnName: string; rows: { id: string; title: string }[] }[] }>("GET", `/tables/backlinks?note=${enc(noteId)}`),
  /// 新建一张表并导入 CSV / Excel
  importNew: (file: File) => upload<TableMeta>(`/tables/import?filename=${enc(file.name)}`, file),
  /// 导入前预览（前几行、最后几行和猜的方案）
  importPreview: (file: File) => upload<ImportPreview>(`/tables/import/preview?filename=${enc(file.name)}`, file),
  /// 请助理看预览提整理方案
  suggestImport: (preview: ImportPreview) => api<ImportPlan>("POST", "/tables/import/suggest", { preview }),
  /// 按方案导入成新表
  importArchive:(file:File,mode:"merge"|"copy"|"restore")=>upload<TableMeta>(`/tables/import?filename=${enc(file.name)}&mode=${mode}${mode==="restore"?"&confirm=1":""}`,file),
  importWorkbook: (file: File,copy=false) => upload<TableMeta>(`/tables/import?filename=${enc(file.name)}&workbook=1${copy?"&mode=copy":""}`, file),
  importPlan: (file: File, plan: ImportPlan,copy=false) => upload<TableMeta & { skippedCells?: number }>(`/tables/import?filename=${enc(file.name)}${copy?"&mode=copy":""}&plan=${enc(JSON.stringify({ ...plan, note: undefined }))}`, file),
  /// 往已有的表里追加
  importInto: (id: string, file: File) => upload<{ added: number; skippedCells: number; unknownColumns: string[] }>(`/tables/${enc(id)}/import?filename=${enc(file.name)}`, file),
  /// 下载导出的文件（要带登录信息，所以先取回来再存）
  download: async (id: string, format: "csv" | "xlsx" | "ardelva" | "table.json", view?: string, title?: string) => {
    const path = format==="table.json"?`/tables/${enc(id)}/descriptor`:`/tables/${enc(id)}/export?format=${format}${view ? `&view=${enc(view)}` : ""}`;
    if (tableHost.save) { await tableHost.save(path, `${(title || "table").replace(/[\\/:*?"<>|]/g, "_")}.${format}`); return; }
    const h = new Headers();
    auth.headers(h);
    const res = await libraryFetch(`${path}`, { headers: h });
    if (!res.ok) throw new APIError(t("下载失败（{status}）", { status: res.status }), res.status);
    const name = decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `table.${format}`);
    const filename = format==="table.json"?`${(title||"table").replace(/[\\/:*?"<>|]/g,"_")}.table.json`:name;
    saveBlob(await res.blob(), filename);
  },
};
