import {validMerges} from "./merges";
import {validPaint} from "./paint";
import {validChoiceRange} from "./choiceRange";
import {validOp} from "./special";
import {validCondFormats, validDashboardCharts, validFilterGroups, validFrozenCols, validFrozenRows} from "./presentation";
import type { Changes, TableJournal } from "./activity";
// Personal replicas exchange typed table definitions and stored cells, never SQLite files,
// computed values, user-provided SQL or enterprise records. Each database owns its sequence.
import { COLUMN_TYPES, LIMITS, ROLLUP_FNS, SUMMARY_FNS, isReadOnlyColumn, type CellValue, type Column, type TableRow, type TableView, type WorkbookMembership } from "./types";
import { TableError, isComputed, normalizeValue } from "./engine";

type Definition = { workbook?: WorkbookMembership; name: string; description: string; columns: Column[]; views: TableView[] };
type Values = Record<string, CellValue>;
type Common = { purged?: boolean; id: string; created: number; mtime?: number; deleted: boolean };
export type Change = Common & ({ table: string; ord: number; values: Values } | { definition: Definition });
export type CommittedOpReceipt = { opId: string; baseSeq: number; commitSeq: number; ids: string[] };
export type Page = { seq: number; more: boolean; items: Change[]; suggestions?: Record<string, number>; committedOp?: CommittedOpReceipt };
export type ReplicaRowEvent = { tableId: string; added: TableRow[]; updated: TableRow[]; beforeMap: Map<string, Record<string, CellValue>> };
type Raw = { id: string; created: number; mtime: number; deleted: number; seq: number; owner: string | null;
  ord: number; data: string; name: string; description: string; columns: string; workbook: string | null; views: string };
const maxBatch = 250;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const key = (sql: SqlStorage, k: string) => sql.exec<{v:string}>("SELECT v FROM tbl_meta WHERE k=?", k).toArray()[0]?.v;
const put = (sql: SqlStorage, k: string, v: string) => sql.exec("INSERT OR REPLACE INTO tbl_meta(k,v) VALUES (?,?)", k, v);
export const version = (sql: SqlStorage) => Number(key(sql, "seq") ?? 0);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const stripMtime = (x: unknown) => {
  if (!x || typeof x !== "object" || Array.isArray(x) || !("mtime" in x)) return x;
  const { mtime: _m, ...rest } = x as Record<string, unknown>;
  return rest;
};
const sameChange = (a: unknown, b: unknown) => JSON.stringify(stripMtime(a)) === JSON.stringify(stripMtime(b));

function ensureCommitReceiptsTable(sql: SqlStorage) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS tbl_replica_commits (op_id TEXT PRIMARY KEY, base_seq INTEGER NOT NULL, commit_seq INTEGER NOT NULL, ts INTEGER NOT NULL, ids TEXT NOT NULL)",
  );
}

export function readCommitReceipt(sql: SqlStorage, opId?: string): CommittedOpReceipt | undefined {
  if (!opId || !UUID_RE.test(opId)) return undefined;
  const exists = sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tbl_replica_commits'").toArray().length > 0;
  if (!exists) return undefined;
  const row = sql
    .exec<{ op_id: string; base_seq: number; commit_seq: number; ids: string }>(
      "SELECT op_id, base_seq, commit_seq, ids FROM tbl_replica_commits WHERE op_id = ?",
      opId,
    )
    .toArray()[0];
  if (!row) return undefined;
  return { opId: row.op_id, baseSeq: row.base_seq, commitSeq: row.commit_seq, ids: JSON.parse(row.ids) as string[] };
}

export function tablePage(sql: SqlStorage, since: number, opId?: string): Page {
  const data = sql.exec<Raw>(`
    SELECT id,created,mtime,deleted,seq,NULL owner,NULL ord,NULL data,name,description,columns,views,workbook FROM tbl_tables WHERE seq>?
    UNION ALL SELECT id,created,mtime,deleted,seq,table_id,ord,data,NULL,NULL,NULL,NULL,NULL FROM tbl_rows WHERE seq>?
    UNION ALL SELECT id,0,0,1,seq,owner,0,NULL,NULL,NULL,NULL,NULL,NULL FROM tbl_removed WHERE seq>?
    ORDER BY seq LIMIT ?`, since, since, since, maxBatch + 1).toArray();
  const more = data.length > maxBatch;
  if (more) data.pop();
  const items = data.map((r): Change => {
    const base = { id: r.id, created: r.created, deleted: !!r.deleted };
    if (r.data===null && r.columns===null) return r.owner===null
      ? {...base,purged:true,definition:{name:"",description:"",columns:[],views:[]}}
      : {...base,purged:true,table:r.owner,ord:0,values:{}};
    return r.owner === null
      ? { ...base, mtime: r.mtime, definition: { name: r.name, description: r.description, columns: JSON.parse(r.columns), views: JSON.parse(r.views), ...(r.workbook ? { workbook:JSON.parse(r.workbook) } : {}) } }
      : { ...base, mtime: r.mtime, table: r.owner, ord: r.ord, values: JSON.parse(r.data) };
  });
  const committedOp = readCommitReceipt(sql, opId);
  return { seq: more ? data[data.length - 1].seq : version(sql), more, items, ...(committedOp ? { committedOp } : {}) };
}

export function valid(item: Change) {
  if (!item || item.purged || typeof item.id !== "string" || typeof item.deleted !== "boolean" || !Number.isSafeInteger(item.created)) return false;
  if (item.mtime !== undefined && !Number.isSafeInteger(item.mtime)) return false;
  if ("definition" in item) {
    const d = item.definition;
    return /^t[a-z0-9]{9}$/.test(item.id) && d && typeof d.name === "string" && !!d.name.trim() && d.name.length <= 120 &&
      (d.workbook === undefined || (!!d.workbook && typeof d.workbook.id === "string" && /^w[a-z0-9]{9}$/.test(d.workbook.id) &&
        (d.workbook.trashBatch===undefined || (item.deleted && typeof d.workbook.trashBatch==="string" && /^b[a-z0-9]{9}$/.test(d.workbook.trashBatch))) &&
        (d.workbook.folder===undefined || (typeof d.workbook.folder==="string" && d.workbook.folder.length<=240 &&
          !d.workbook.folder.split("/").some(s=>s==="."||s===".."||/[\\\x00-\x1f]/.test(s)))) &&
        typeof d.workbook.name === "string" && !!d.workbook.name.trim() && d.workbook.name.length <= 100 &&
        typeof d.workbook.sheet === "string" && !!d.workbook.sheet.trim() && d.workbook.sheet.length <= 100 &&
        Number.isSafeInteger(d.workbook.position) && d.workbook.position >= 0)) &&
      typeof d.description === "string" && d.description.length <= 2000 &&
      Array.isArray(d.columns) && d.columns.length > 0 && d.columns.length <= LIMITS.columns &&
      d.columns.every(c => c && /^c[a-z0-9]{6}$/.test(c.id) && typeof c.name === "string" && COLUMN_TYPES.includes(c.type) &&
        (!c.choices || Array.isArray(c.choices) && c.choices.every(x => typeof x?.name === "string")) &&
        (c.choiceRange==null || (c.type==="select" && validChoiceRange(c.choiceRange))) &&
        (c.sheetOps===undefined || (c.type==="formula" && c.mixed && c.sheetOps && typeof c.sheetOps==="object" &&
          Object.entries(c.sheetOps).every(([rid,op])=>/^r[a-z0-9]{9}$/.test(rid) && validOp(op)))) &&
        (c.mixed===undefined || (c.mixed===true && c.type==="formula")) &&
        (c.formulaLink===undefined || (c.formulaLink===true && c.type==="relation" && c.target && "table" in c.target && !c.inverse)) &&
        (c.sheetRange===undefined || (c.sheetRange===true && c.type==="relation" && c.target && "table" in c.target)) &&
        (c.max===undefined || (c.type==="rating" && typeof c.max==="number" && Number.isInteger(c.max) && c.max>=3 && c.max<=10)) &&
        (c.prefix===undefined || (c.type==="auto_number" && typeof c.prefix==="string" && c.prefix.length<=20)) &&
        (c.pad===undefined || (c.type==="auto_number" && typeof c.pad==="number" && Number.isInteger(c.pad) && c.pad>=0 && c.pad<=8)) &&
        (c.lookup===undefined || (c.type==="lookup" && !!c.lookup && /^c[a-z0-9]{6}$/.test(c.lookup.relationCol) && /^c[a-z0-9]{6}$/.test(c.lookup.targetCol))) &&
        (c.rollup===undefined || (c.type==="rollup" && !!c.rollup && /^c[a-z0-9]{6}$/.test(c.rollup.relationCol) &&
          (c.rollup.targetCol===undefined || /^c[a-z0-9]{6}$/.test(c.rollup.targetCol)) && (ROLLUP_FNS as readonly string[]).includes(c.rollup.fn))) &&
        (c.required===undefined || typeof c.required==="boolean") &&
        (c.unique===undefined || typeof c.unique==="boolean") &&
        (c.defaultValue===undefined || c.defaultValue===null || typeof c.defaultValue==="string" || typeof c.defaultValue==="boolean" ||
          Number.isFinite(c.defaultValue) || (Array.isArray(c.defaultValue) && c.defaultValue.every(x=>typeof x==="string"))) &&
        (c.ai===undefined || (!!c.ai && typeof c.ai==="object" && !Array.isArray(c.ai) &&
          typeof c.ai.prompt==="string" && c.ai.prompt.length<=1000 &&
          (c.ai.autoOnAdd===undefined || typeof c.ai.autoOnAdd==="boolean"))) &&
        (!c.formula || typeof c.formula === "string")) &&
      new Set(d.columns.map(c => c.id)).size === d.columns.length &&
      Array.isArray(d.views) && d.views.length <= LIMITS.views &&
      d.views.every(v => v && (v.merges===undefined||validMerges(v.merges)) && (v.paint===undefined || validPaint(v.paint)) &&
        (v.summaries===undefined || (!!v.summaries && typeof v.summaries==="object" && !Array.isArray(v.summaries) &&
          Object.entries(v.summaries).every(([cid,fn])=>/^c[a-z0-9]{6}$/.test(cid) && (SUMMARY_FNS as readonly string[]).includes(fn)))) &&
        (v.frozen===undefined || (typeof v.frozen==="number" && Number.isInteger(v.frozen) && v.frozen>=0 && v.frozen<=3)) &&
        (v.frozenCols===undefined || validFrozenCols(v.frozenCols)) &&
        (v.frozenRows===undefined || validFrozenRows(v.frozenRows)) &&
        (v.wrap===undefined || (!!v.wrap && typeof v.wrap==="object" && !Array.isArray(v.wrap) &&
          Object.entries(v.wrap).every(([cid,on])=>/^c[a-z0-9]{6}$/.test(cid) && typeof on==="boolean"))) &&
        (v.condFormats===undefined || validCondFormats(v.condFormats)) &&
        (v.charts===undefined || validDashboardCharts(v.charts)) &&
        (v.filterGroups===undefined || validFilterGroups(v.filterGroups)) &&
        typeof v.id === "string" && typeof v.name === "string" && Array.isArray(v.filters) && Array.isArray(v.sorts) && Array.isArray(v.hidden));
  }
  return /^r[a-z0-9]{9}$/.test(item.id) && /^t[a-z0-9]{9}$/.test(item.table) && Number.isFinite(item.ord) &&
    item.values && typeof item.values === "object" && !Array.isArray(item.values) &&
    Object.entries(item.values).every(([id,v]) => /^c[a-z0-9]{6}$/.test(id) && (v === null || typeof v === "boolean" ||
      Number.isFinite(v) || typeof v === "string" && v.length <= LIMITS.cellChars || Array.isArray(v) && v.every(x => typeof x === "string")));
}

const isCellEmpty = (c: Column, v: CellValue | undefined) => {
  if (v === undefined || v === null || v === "") return true;
  if (typeof v === "string" && v.trim() === "") return true;
  if (Array.isArray(v) && v.length === 0) return true;
  if (c.type === "checkbox" && v === false) return true;
  return false;
};
const normUniqueKey = (v: CellValue) => (typeof v === "string" ? v.trim().toLowerCase() : String(v));

function calibrateServerAutoNumber(sql: SqlStorage, tableId: string, col: Column, raw: unknown) {
  const prefix = col.prefix ?? "";
  if (typeof raw !== "string" || (prefix && !raw.startsWith(prefix))) return;
  const tail = prefix ? raw.slice(prefix.length) : raw;
  if (!/^\d+$/.test(tail)) return;
  const n = Number(tail);
  if (!Number.isSafeInteger(n) || n <= 0) return;
  const k = `autonum:${tableId}:${col.id}`;
  const cur = Number(key(sql, k) ?? 0);
  if (!Number.isFinite(cur) || n > cur) put(sql, k, String(n));
}

function isAutoNumberTaken(sql: SqlStorage, tableId: string, colId: string, value: string, excludeRowId?: string): boolean {
  const rows = excludeRowId
    ? sql.exec<{ data: string }>("SELECT data FROM tbl_rows WHERE table_id = ? AND deleted = 0 AND id != ?", tableId, excludeRowId).toArray()
    : sql.exec<{ data: string }>("SELECT data FROM tbl_rows WHERE table_id = ? AND deleted = 0", tableId).toArray();
  for (const r of rows) {
    try {
      if ((JSON.parse(r.data) as Record<string, unknown>)[colId] === value) return true;
    } catch {}
  }
  return false;
}

function allocServerAutoNumber(sql: SqlStorage, tableId: string, col: Column): string {
  const k = `autonum:${tableId}:${col.id}`;
  const stored = key(sql, k);
  let cur = Number(stored ?? 0);
  if (!Number.isFinite(cur) || cur < 0) cur = 0;
  const prefix = col.prefix ?? "";
  if (stored === undefined) {
    const existing = sql.exec<{ data: string }>("SELECT data FROM tbl_rows WHERE table_id = ?", tableId).toArray();
    for (const r of existing) {
      try {
        const raw = (JSON.parse(r.data) as Record<string, unknown>)[col.id];
        if (typeof raw !== "string" || (prefix && !raw.startsWith(prefix))) continue;
        const tail = prefix ? raw.slice(prefix.length) : raw;
        if (/^\d+$/.test(tail)) {
          const n = Number(tail);
          if (Number.isSafeInteger(n) && n > cur) cur = n;
        }
      } catch {}
    }
  }
  const pad = col.pad && col.pad > 0 ? col.pad : 0;
  let next = cur;
  let candidate = "";
  for (;;) {
    next++;
    candidate = `${prefix}${pad ? String(next).padStart(pad, "0") : String(next)}`;
    if (!isAutoNumberTaken(sql, tableId, col.id, candidate)) break;
  }
  put(sql, k, String(next));
  return candidate;
}

// Compare the stored representation with the current schema. Never coerce
// an offline value into another type, or silently hide an orphaned cell.
function rowValidator(sql: SqlStorage) {
  const schemas = new Map<string,Map<string,Column>>();
  return (item: Change) => {
    if ("definition" in item || item.deleted) return true;
    let columns = schemas.get(item.table);
    if (!columns) {
      const t = sql.exec<{columns:string;deleted:number}>("SELECT columns,deleted FROM tbl_tables WHERE id=?", item.table).toArray()[0];
      if (!t || t.deleted) return false;
      columns = new Map((JSON.parse(t.columns) as Column[]).map(c=>[c.id,c]));
      schemas.set(item.table,columns);
    }
    for (const [id,value] of Object.entries(item.values)) {
      const col = columns.get(id);
      if (col?.type==="formula" && col.mixed && (value===null || Number.isFinite(value) || (!!col.sheetOps && typeof value==="string"))) continue;
      if (!col || isComputed(col) || col.sheetRange) return false;
      // Historical selections remain valid stored text if the source later changes.
      if (value === null || (col.choiceRange && typeof value==="string")) continue;
      try {
        if (!same(value,normalizeValue(col,value,{resolveLink:(_,id)=>id}))) return false;
      } catch { return false; }
    }
    return true;
  };
}

// Check the final state, including rows inserted by other devices. A schema
// batch can span several pages, so validate only after the last part.
function schemaFits(sql:SqlStorage, id:string) {
  const validRow=rowValidator(sql);
  // sql.js materializes each result. Bound the peak without skipping a
  // single live row, including records created by a different replica.
  let cursor = -1;
  for (;;) {
    const rows = sql.exec<{id:string;seq:number;data:string}>(`SELECT id,seq,data FROM tbl_rows
      WHERE table_id=? AND deleted=0 AND seq>? ORDER BY seq LIMIT 128`,id,cursor).toArray();
    for (const row of rows) {
      if (!validRow({id:row.id,table:id,values:JSON.parse(row.data),deleted:false,created:0,ord:0})) return false;
      cursor = row.seq;
    }
    if (rows.length < 128) return true;
  }
}

/// 服务端在整批提交事务末尾校验 required / unique / auto_number / relation 最终一致性
export function checkReplicaConstraints(sql: SqlStorage, touchedTables: Set<string>, touchedRowsByTable?: Map<string, Set<string>>) {
  for (const tableId of touchedTables) {
    const row = sql.exec<{ columns: string; deleted: number }>("SELECT columns, deleted FROM tbl_tables WHERE id = ?", tableId).toArray()[0];
    if (!row || row.deleted) continue;
    const cols = JSON.parse(row.columns) as Column[];
    const reqCols = cols.filter((c) => c.required && !isReadOnlyColumn(c));
    const uniqCols = cols.filter((c) => c.unique && !isReadOnlyColumn(c));
    const autoCols = cols.filter((c) => c.type === "auto_number");
    const relCols = cols.filter((c) => c.type === "relation" && c.target && "table" in c.target);
    if (!reqCols.length && !uniqCols.length && !autoCols.length && !relCols.length) continue;

    const uploadedIds = touchedRowsByTable?.get(tableId);
    const liveRows = sql.exec<{ id: string; data: string }>("SELECT id, data FROM tbl_rows WHERE table_id = ? AND deleted = 0", tableId).toArray();
    const parsedRows = liveRows.map((r) => ({ id: r.id, values: JSON.parse(r.data) as Record<string, CellValue> }));

    if (reqCols.length) {
      for (const r of parsedRows) {
        if (uploadedIds && !uploadedIds.has(r.id)) continue;
        for (const c of reqCols) {
          if (isCellEmpty(c, r.values[c.id])) {
            throw new TableError(`「${c.name}」为必填列，不能为空`, 409, c.id);
          }
        }
      }
    }

    if (uniqCols.length) {
      for (const c of uniqCols) {
        const seen = new Set<string>();
        for (const r of parsedRows) {
          const v = r.values[c.id];
          if (isCellEmpty(c, v)) continue;
          const k = normUniqueKey(v!);
          if (seen.has(k)) {
            throw new TableError(`「${c.name}」要求唯一，值「${String(v)}」已存在`, 409, c.id);
          }
          seen.add(k);
        }
      }
    }

    if (autoCols.length) {
      for (const c of autoCols) {
        const seen = new Set<string>();
        for (const r of parsedRows) {
          const v = r.values[c.id];
          if (typeof v !== "string" || !v.trim()) {
            throw new TableError(`「${c.name}」自动编号不能为空`, 409, c.id);
          }
          if (seen.has(v)) {
            throw new TableError(`「${c.name}」编号「${v}」重复，请同步后重试`, 409, c.id);
          }
          seen.add(v);
        }
      }
    }

    if (relCols.length && uploadedIds?.size) {
      const targetCache = new Map<string, Set<string> | null>();
      for (const c of relCols) {
        const targetId = (c.target as { table: string }).table;
        if (!targetCache.has(targetId)) {
          const exists = sql.exec<{ deleted: number }>("SELECT deleted FROM tbl_tables WHERE id = ?", targetId).toArray()[0];
          if (!exists || exists.deleted) {
            targetCache.set(targetId, null);
          } else {
            const tRows = sql.exec<{ id: string }>("SELECT id FROM tbl_rows WHERE table_id = ? AND deleted = 0", targetId).toArray();
            targetCache.set(targetId, new Set(tRows.map((x) => x.id)));
          }
        }
        const validTargets = targetCache.get(targetId);
        if (!validTargets) continue;
        for (const r of parsedRows) {
          if (!uploadedIds.has(r.id)) continue;
          const refs = r.values[c.id];
          if (!Array.isArray(refs)) continue;
          for (const refId of refs) {
            if (!validTargets.has(refId)) {
              throw new TableError(`「${c.name}」引用的目标记录不存在，请同步后重试`, 409, c.id);
            }
          }
        }
      }
    }
  }
}

export function checkDefinitions(sql:SqlStorage, ids:Set<string>) {
  for(const id of ids) if (!schemaFits(sql,id)) throw new TableError("表结构与现有记录冲突，请同步后检查",409);
}

/// 当列在本次提交中由非自动编号类型改为 auto_number（或向已有表新增 auto_number 列）时，
/// 由服务器按确定顺序（ord, created, id）统一回填并覆盖任何旧文本，确保各副本最终一致
export function backfillConvertedAutoNumbers(
  sql: SqlStorage,
  convertedAutoCols: Map<string, Set<string>>,
  seq: number,
  touchedRowsByTable: Map<string, Set<string>>,
  rewritten?: Change[],
): number {
  if (!convertedAutoCols.size) return seq;
  const rewrittenById = new Map<string, number>();
  if (rewritten) {
    for (let i = 0; i < rewritten.length; i++) rewrittenById.set(rewritten[i].id, i);
  }
  for (const [tableId, colIds] of convertedAutoCols) {
    if (!colIds.size) continue;
    const tRow = sql.exec<{ columns: string; deleted: number }>("SELECT columns, deleted FROM tbl_tables WHERE id = ?", tableId).toArray()[0];
    if (!tRow || tRow.deleted) continue;
    const cols = (JSON.parse(tRow.columns) as Column[]).filter((c) => c.type === "auto_number" && colIds.has(c.id));
    if (!cols.length) continue;
    for (const c of cols) put(sql, `autonum:${tableId}:${c.id}`, "0");
    const live = sql.exec<{ id: string; ord: number; created: number; mtime: number; data: string; seq: number }>(
      "SELECT id, ord, created, mtime, data, seq FROM tbl_rows WHERE table_id = ? AND deleted = 0 ORDER BY ord ASC, created ASC, id ASC",
      tableId,
    ).toArray();
    const touchedSet = touchedRowsByTable.get(tableId);
    for (let i = 0; i < live.length; i++) {
      const row = live[i];
      const vals = JSON.parse(row.data) as Values;
      let changed = false;
      for (const c of cols) {
        const prefix = c.prefix ?? "";
        const pad = c.pad && c.pad > 0 ? c.pad : 0;
        const nextNum = `${prefix}${pad ? String(i + 1).padStart(pad, "0") : String(i + 1)}`;
        if (vals[c.id] !== nextNum) {
          vals[c.id] = nextNum;
          changed = true;
        }
      }
      if (!changed) continue;
      const newData = JSON.stringify(vals);
      const alreadyTouched = !!touchedSet?.has(row.id);
      if (alreadyTouched) {
        sql.exec("UPDATE tbl_rows SET data = ? WHERE id = ?", newData, row.id);
      } else {
        sql.exec("UPDATE tbl_rows SET data = ?, seq = ?, rev = rev + 1 WHERE id = ?", newData, ++seq, row.id);
      }
      if (rewritten) {
        const entry: Change = { id: row.id, created: row.created, mtime: row.mtime, deleted: false, table: tableId, ord: row.ord, values: vals };
        const prevIdx = rewrittenById.get(row.id);
        if (prevIdx !== undefined) rewritten[prevIdx] = entry;
        else {
          rewrittenById.set(row.id, rewritten.length);
          rewritten.push(entry);
        }
      }
    }
    for (const c of cols) put(sql, `autonum:${tableId}:${c.id}`, String(live.length));
  }
  return seq;
}

export interface ApplyPageOpts {
  preserveMtime?: boolean;
  /** 仅用于归档 copy/restore：保留归档内未冲突的既有编号，冲突或缺失仍由服务端权威分配 */
  preserveArchiveAutoNumber?: boolean;
  rewritten?: Change[];
  rowEvents?: Map<string, ReplicaRowEvent>;
  touchedTables?: Set<string>;
  touchedRowsByTable?: Map<string, Set<string>>;
  convertedAutoCols?: Map<string, Set<string>>;
}

// Called inside the user's storage.transactionSync on the server and on an uncommitted
// database snapshot on the device. A stale writer must pull and merge before retrying.
export function applyTablePage(
  sql: SqlStorage,
  expected: number,
  items: Change[],
  server = false,
  batchSchemas?: Set<string>,
  activity?: Map<string, Changes>,
  opts?: ApplyPageOpts,
) {
  if (version(sql) !== expected) throw new TableError("表格已更新，请重新同步", 409);
  if (!Array.isArray(items) || items.length > maxBatch || items.some(x => !valid(x))) throw new TableError("表格同步数据无效");
  const touched = opts?.touchedTables ?? new Set<string>();
  const touchedRows = opts?.touchedRowsByTable ?? new Map<string, Set<string>>();
  const convertedAutoCols = opts?.convertedAutoCols ?? new Map<string, Set<string>>();
  const schemas = batchSchemas ?? new Set<string>();
  const autoColCache = new Map<string, Column[]>();
  const getAutoCols = (tableId: string): Column[] => {
    let list = autoColCache.get(tableId);
    if (!list) {
      const r = sql.exec<{ columns: string }>("SELECT columns FROM tbl_tables WHERE id = ?", tableId).toArray()[0];
      list = r ? (JSON.parse(r.columns) as Column[]).filter((c) => c.type === "auto_number") : [];
      autoColCache.set(tableId, list);
    }
    return list;
  };
  function changes(id: string): Changes {
    const c = activity!.get(id) ?? {};
    activity!.set(id, c);
    return c;
  }
  const compatible = rowValidator(sql);
  let seq = expected;
  const now = Date.now();
  for (const item of items) {
    const {id, created, deleted} = item;
    const itemMtime = server && !opts?.preserveMtime ? now : (item.mtime ?? now);
    if (server && sql.exec("SELECT 1 FROM tbl_removed WHERE id=?",id).toArray().length)
      throw new TableError("记录已清除，请重新同步",409);
    if ("definition" in item) {
      const d = item.definition;
      if (server && !deleted) {
        const old = sql.exec<{columns:string;deleted:number}>("SELECT columns,deleted FROM tbl_tables WHERE id=?",id).toArray()[0];
        if (activity && !old) changes(id).created = true;
        if (!old || old.deleted || old.columns !== JSON.stringify(d.columns)) schemas.add(id);
        // 在覆盖定义前保留旧列类型：仅原类型已为 auto_number 的列允许沿用旧值，改型或新增 auto_number 列由服务器统一重算
        if (old && !old.deleted) {
          const oldTypes = new Map((JSON.parse(old.columns) as Column[]).map((c) => [c.id, c.type]));
          for (const col of d.columns) {
            if (col.type === "auto_number" && oldTypes.get(col.id) !== "auto_number") {
              let set = convertedAutoCols.get(id);
              if (!set) { set = new Set<string>(); convertedAutoCols.set(id, set); }
              set.add(col.id);
            }
          }
        }
      }
      sql.exec(`INSERT INTO tbl_tables(id,name,description,columns,views,workbook,rev,seq,created,mtime,deleted)
        VALUES(?,?,?,?,?,?,1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,
        columns=excluded.columns,views=excluded.views,workbook=excluded.workbook,rev=rev+1,seq=excluded.seq,mtime=excluded.mtime,deleted=excluded.deleted`,
        id, d.name, d.description, JSON.stringify(d.columns), JSON.stringify(d.views), d.workbook ? JSON.stringify(d.workbook) : null, ++seq, created, itemMtime, +deleted);
      autoColCache.delete(id);
      touched.add(id);
    } else {
      if (server && !compatible(item)) throw new TableError("表结构已更新，请同步后检查冲突记录",409);
      const old = sql.exec<{table_id:string;data:string;rev:number;deleted:number}>("SELECT table_id,data,rev,deleted FROM tbl_rows WHERE id=?", id).toArray()[0];
      if (old && old.table_id !== item.table) throw new TableError("记录所属表不可更改", 409);
      const isRestore = !deleted && !!old && old.deleted === 1;
      let finalValues: Values = deleted ? {} : { ...item.values };
      let mutatedByServer = false;
      // 服务端权威分配自动编号：
      // 1) 改型为 auto_number 的列留待整批末尾确定性回填；
      // 2) 既有有效行保留服务端原编号；
      // 3) 墓碑恢复行依据服务端可信删除日志核验原编号未占用时保留原号；
      // 4) 全新行由服务端权威分配（归档 copy/restore 允许保留未冲突编号）。
      if (server && !deleted) {
        const autoCols = getAutoCols(item.table);
        if (autoCols.length) {
          const converted = convertedAutoCols.get(item.table);
          const oldVals = old && !old.deleted ? (JSON.parse(old.data) as Values) : null;
          let restoredFromLog: Values | null = null;
          if (isRestore) {
            const delLog = sql.exec<{ before: string | null }>(
              "SELECT before FROM tbl_row_log WHERE table_id = ? AND row_id = ? AND action = 'delete' ORDER BY n DESC LIMIT 1",
              item.table, id,
            ).toArray()[0];
            if (delLog?.before) {
              try { restoredFromLog = JSON.parse(delLog.before) as Values; } catch {}
            }
          }
          for (const ac of autoCols) {
            if (converted?.has(ac.id)) continue;
            let authoritative: string;
            if (oldVals && typeof oldVals[ac.id] === "string" && oldVals[ac.id]) {
              authoritative = oldVals[ac.id] as string;
            } else if (
              isRestore &&
              restoredFromLog &&
              typeof restoredFromLog[ac.id] === "string" &&
              restoredFromLog[ac.id] &&
              finalValues[ac.id] === restoredFromLog[ac.id] &&
              !isAutoNumberTaken(sql, item.table, ac.id, restoredFromLog[ac.id] as string, id)
            ) {
              authoritative = restoredFromLog[ac.id] as string;
              calibrateServerAutoNumber(sql, item.table, ac, authoritative);
            } else if (
              !old &&
              opts?.preserveArchiveAutoNumber &&
              typeof finalValues[ac.id] === "string" &&
              (finalValues[ac.id] as string).trim() &&
              !isAutoNumberTaken(sql, item.table, ac.id, finalValues[ac.id] as string, id)
            ) {
              authoritative = finalValues[ac.id] as string;
              calibrateServerAutoNumber(sql, item.table, ac, authoritative);
            } else {
              authoritative = allocServerAutoNumber(sql, item.table, ac);
            }
            if (finalValues[ac.id] !== authoritative) {
              finalValues[ac.id] = authoritative;
              mutatedByServer = true;
            }
          }
        }
      }
      const data = JSON.stringify(finalValues);
      sql.exec(`INSERT INTO tbl_rows(id,table_id,ord,data,rev,seq,created,mtime,deleted)
        VALUES(?,?,?,?,1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ord=excluded.ord,data=excluded.data,rev=rev+1,
        seq=excluded.seq,mtime=excluded.mtime,deleted=excluded.deleted`, id, item.table, item.ord, data, ++seq, created, itemMtime, +deleted);
      touched.add(item.table);
      if (!deleted) {
        const set = touchedRows.get(item.table) ?? new Set<string>();
        set.add(id);
        touchedRows.set(item.table, set);
      }
      if (server && opts?.rewritten && (mutatedByServer || item.mtime !== itemMtime)) {
        opts.rewritten.push({ id, created, mtime: itemMtime, deleted, table: item.table, ord: item.ord, values: finalValues });
      }
      if (server && (!old || old.data !== data || old.deleted !== +deleted)) {
        const action = deleted ? "delete" : !old || old.deleted ? "add" : "update";
        const actor = isRestore ? "restore" : "user";
        if (activity && (!deleted || (old && !old.deleted))) {
          (changes(item.table)[action] ??= []).push(id);
        }
        sql.exec(`INSERT INTO tbl_row_log(table_id,row_id,ts,action,actor,before,after,ord) VALUES(?,?,?,?,?,?,?,?)`,
          item.table, id, itemMtime, action, actor, old?.data ?? null, deleted ? null : data, item.ord);
        // 墓碑恢复不视为全新新增，避免重复触发 row_added 自动化或 autoOnAdd AI 填充
        if (opts?.rowEvents && !deleted && !isRestore) {
          const ev: ReplicaRowEvent = opts.rowEvents.get(item.table) ?? { tableId: item.table, added: [], updated: [], beforeMap: new Map() };
          const newRev = old ? old.rev + 1 : 1;
          const committedRow: TableRow = { id, rev: newRev, seq, created, mtime: itemMtime, values: finalValues };
          if (action === "add") {
            ev.added.push(committedRow);
          } else {
            ev.updated.push(committedRow);
            if (old) ev.beforeMap.set(id, JSON.parse(old.data) as Record<string, CellValue>);
          }
          opts.rowEvents.set(item.table, ev);
        }
      }
    }
  }
  if (server) {
    if (sql.exec<{n:number}>("SELECT count(*) n FROM tbl_tables WHERE deleted=0").one().n > LIMITS.tables) throw new TableError("表格数量超限");
    for (const id of touched) {
      if (!sql.exec("SELECT 1 FROM tbl_tables WHERE id=?", id).toArray().length) throw new TableError("表格不存在", 409);
      if (sql.exec<{n:number}>("SELECT count(*) n FROM tbl_rows WHERE table_id=? AND deleted=0", id).one().n > LIMITS.rowsPerTable) throw new TableError("表格行数超限");
    }
  }
  if (server && !batchSchemas) {
    seq = backfillConvertedAutoNumbers(sql, convertedAutoCols, seq, touchedRows, opts?.rewritten);
    checkDefinitions(sql, schemas);
    checkReplicaConstraints(sql, touched, touchedRows);
  }
  put(sql,"seq",String(seq));
  return seq;
}

export type UploadBatch = {id:string; index:number; total:number};
const pageBytes = 768 * 1024;
const batchLimit = 256;

// Invoked inside transactionSync. No intermediate commit advances the visible
// sequence. A competing writer invalidates the whole batch, including its prefix.
export function applyReplicaUpload(
  sql: SqlStorage,
  since: number,
  items: Change[],
  batch?: UploadBatch,
  journal?: TableJournal,
  exclude: string[] = [],
  opts?: { rewritten?: Change[]; rowEvents?: Map<string, ReplicaRowEvent>; opId?: string; alreadyCommitted?: { value: boolean } },
) {
  const effectiveOpId = opts?.opId ?? batch?.id;
  if (effectiveOpId !== undefined && effectiveOpId !== "" && !UUID_RE.test(effectiveOpId)) {
    throw new TableError("同步操作标识无效");
  }
  if (effectiveOpId) {
    ensureCommitReceiptsTable(sql);
    const prev = readCommitReceipt(sql, effectiveOpId);
    if (prev) {
      if (opts?.alreadyCommitted) opts.alreadyCommitted.value = true;
      return batch && batch.index < batch.total - 1 ? since : prev.commitSeq;
    }
  }
  const activity = journal ? new Map<string, Changes>() : undefined;
  function recordCommit(seq: number, committedIds: string[]) {
    if (!effectiveOpId) return;
    ensureCommitReceiptsTable(sql);
    const now = Date.now();
    sql.exec(
      "INSERT OR REPLACE INTO tbl_replica_commits(op_id, base_seq, commit_seq, ts, ids) VALUES(?,?,?,?,?)",
      effectiveOpId,
      since,
      seq,
      now,
      JSON.stringify(committedIds),
    );
    sql.exec("DELETE FROM tbl_replica_commits WHERE ts < ?", now - 7 * 86_400_000);
  }
  function finish(seq: number, committedIds?: string[]) {
    if (committedIds) recordCommit(seq, committedIds);
    if (activity) for (const [id, change] of activity) {
      if (!exclude.includes(id)) journal!.record(seq, id, change, "replica");
    }
    return seq;
  }
  if (!batch) {
    const nextSeq = applyTablePage(sql, since, items, true, undefined, activity, opts);
    return finish(nextSeq, items.map((x) => x.id));
  }
  const {id,index,total}=batch;
  if (!UUID_RE.test(id) || !Number.isSafeInteger(index) || !Number.isSafeInteger(total) ||
      index<0 || index>=total || total<2 || total>batchLimit || !Array.isArray(items) ||
      !items.length || items.length>maxBatch || items.some(x=>!valid(x))) throw new TableError("表格上传分片无效");
  if (version(sql)!==since) throw new TableError("表格已更新，请重新同步",409);
  const payload=JSON.stringify(items);
  if (new TextEncoder().encode(payload).length > 1500000) throw new TableError("表格分片过大");
  sql.exec("CREATE TABLE IF NOT EXISTS tbl_replica_stage (id TEXT, part INTEGER, total INTEGER, base INTEGER, ts INTEGER, data TEXT, PRIMARY KEY(id,part))");
  sql.exec("DELETE FROM tbl_replica_stage WHERE base<>? OR ts<?",since,Date.now()-3600000);
  if (index === 0) sql.exec("DELETE FROM tbl_replica_stage WHERE id=?", id);
  const count=sql.exec<{n:number}>("SELECT COUNT(*) n FROM tbl_replica_stage WHERE id=? AND total=?",id,total).one().n;
  if (count!==index) throw new TableError("表格上传分片不连续，请重新同步",409);
  if (index < total-1) {
    sql.exec("INSERT INTO tbl_replica_stage VALUES(?,?,?,?,?,?)",id,index,total,since,Date.now(),payload);
    return since;
  }
  const schemas=new Set<string>();
  const touchedTables = new Set<string>();
  const touchedRowsByTable = new Map<string, Set<string>>();
  const convertedAutoCols = new Map<string, Set<string>>();
  const pageOpts: ApplyPageOpts = { ...opts, touchedTables, touchedRowsByTable, convertedAutoCols };
  const committedIds: string[] = [];
  let seq=since;
  for (let i=0;i<index;i++) {
    const chunk=sql.exec<{data:string}>("SELECT data FROM tbl_replica_stage WHERE id=? AND part=?",id,i).one();
    const parsed = JSON.parse(chunk.data) as Change[];
    for (const c of parsed) committedIds.push(c.id);
    seq=applyTablePage(sql,seq,parsed,true,schemas,activity,pageOpts);
  }
  for (const c of items) committedIds.push(c.id);
  seq=applyTablePage(sql,seq,items,true,schemas,activity,pageOpts);
  seq=backfillConvertedAutoNumbers(sql, convertedAutoCols, seq, touchedRowsByTable, opts?.rewritten);
  put(sql, "seq", String(seq));
  checkDefinitions(sql,schemas);
  checkReplicaConstraints(sql, touchedTables, touchedRowsByTable);
  sql.exec("DELETE FROM tbl_replica_stage WHERE base=?",since);
  return finish(seq, committedIds);
}

type Transport = (input: {since: number; items?: Change[]; batch?:UploadBatch; directories?: string[]; opId?: string}) => Promise<Page>;
const fields = (c: Change) => "definition" in c ? c.definition : { ...c.values, $order: c.ord };

function mergeViews(base: unknown, local: unknown, remote: unknown): TableView[] | null {
  if (!Array.isArray(base) || !Array.isArray(local) || !Array.isArray(remote)) return null;
  const bMap = new Map((base as TableView[]).map((v) => [v.id, v]));
  const lMap = new Map((local as TableView[]).map((v) => [v.id, v]));
  const rMap = new Map((remote as TableView[]).map((v) => [v.id, v]));
  const bIds = (base as TableView[]).map((v) => v.id);
  const lIds = (local as TableView[]).map((v) => v.id);
  const rIds = (remote as TableView[]).map((v) => v.id);
  // 先遍历三方视图 ID 并集：任何一侧删除而被另一侧修改的视图都必须产出可恢复冲突，禁止静默丢弃或复活
  for (const id of new Set([...bIds, ...lIds, ...rIds])) {
    const bv = bMap.get(id);
    const lv = lMap.get(id);
    const rv = rMap.get(id);
    if (bv && lv && !rv && !same(bv, lv)) return null;
    if (bv && !lv && rv && !same(bv, rv)) return null;
    if (!bv && lv && rv && !same(lv, rv)) return null;
  }
  let targetIds: string[];
  if (same(lIds, rIds) || same(bIds, lIds)) targetIds = rIds;
  else if (same(bIds, rIds)) targetIds = lIds;
  else return null;
  const merged: TableView[] = [];
  for (const id of targetIds) {
    const bv = bMap.get(id) as Record<string, unknown> | undefined;
    const lv = lMap.get(id) as Record<string, unknown> | undefined;
    const rv = rMap.get(id) as Record<string, unknown> | undefined;
    if (same(lv, rv) || same(bv, lv)) { if (rv) merged.push(rv as unknown as TableView); continue; }
    if (same(bv, rv)) { if (lv) merged.push(lv as unknown as TableView); continue; }
    if (!bv || !lv || !rv) return null;
    const out: Record<string, unknown> = { ...rv };
    for (const k of new Set([...Object.keys(bv), ...Object.keys(lv)])) {
      if (same(bv[k], lv[k])) continue;
      if (same(lv[k], rv[k])) continue;
      if (!same(bv[k], rv[k])) return null;
      if (Object.hasOwn(lv, k) && lv[k] !== undefined) out[k] = lv[k];
      else delete out[k];
    }
    merged.push(out as unknown as TableView);
  }
  return merged;
}

// An overlapping edit is retained as a recoverable local version. Independent fields
// merge even when the two devices saved the same row in a different order.
export function mergeChange(base: Change | undefined, local: Change, remote: Change): Change | null {
  if (sameChange(local,remote) || sameChange(base,local)) return remote;
  if (sameChange(base,remote)) return local;
  if (local.deleted && remote.deleted) return remote;
  if (!base || local.deleted || remote.deleted || base.deleted) return null;
  const a: Record<string,unknown> = fields(base), b: Record<string,unknown> = fields(local), c: Record<string,unknown> = fields(remote);
  const out = {...c};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (same(a[k],b[k])) continue;
    if (!same(a[k],c[k]) && !same(b[k],c[k])) {
      if ("definition" in remote && k === "views") {
        const mv = mergeViews(a[k], b[k], c[k]);
        if (mv) { out[k] = mv; continue; }
      }
      return null;
    }
    if (Object.hasOwn(b,k)) out[k] = b[k]; else delete out[k];
  }
  if ("definition" in remote) return {...remote, definition:out as Definition};
  const { $order, ...values } = out;
  return {...remote, ord:Number($order), values:values as Values};
}

function storedChange(sql:SqlStorage, remote:Change):Change | undefined {
  if ("definition" in remote) {
    const row=sql.exec<Raw>("SELECT * FROM tbl_tables WHERE id=?",remote.id).toArray()[0];
    if(row) return {id:row.id,created:row.created,mtime:row.mtime,deleted:!!row.deleted,definition:{
      name:row.name,description:row.description,columns:JSON.parse(row.columns),views:JSON.parse(row.views),...(row.workbook ? {workbook:JSON.parse(row.workbook)} : {})}};
  } else {
    const row=sql.exec<Raw>("SELECT *,table_id owner FROM tbl_rows WHERE id=?",remote.id).toArray()[0];
    if(row) return {id:row.id,created:row.created,mtime:row.mtime,deleted:!!row.deleted,table:row.owner!,ord:row.ord,values:JSON.parse(row.data)};
  }
}

/// 按条数（maxBatch=250）和字节预算（pageBytes=768KB）分页应用权威回执到本机 SQLite
function applyChangesPaged(sql: SqlStorage, items: Change[]) {
  if (!items.length) return;
  const encoder = new TextEncoder();
  let slice: Change[] = [];
  let bytes = 0;
  for (const item of items) {
    const itemBytes = encoder.encode(JSON.stringify(item)).length + 1;
    if (slice.length && (slice.length >= maxBatch || bytes + itemBytes > pageBytes)) {
      applyTablePage(sql, version(sql), slice);
      slice = [];
      bytes = 0;
    }
    slice.push(item);
    bytes += itemBytes;
  }
  if (slice.length) applyTablePage(sql, version(sql), slice);
}

const MAX_SUBMITTED_SNAPSHOT_BYTES = 512 * 1024;

export type PendingOpMeta = {
  opId: string;
  baseSeq: number;
  itemHashes: Record<string, string>;
  /** 体积在预算内时保留本次实际上传条目快照（合并远端后），供原地持久化重试时重建三方合并基线 */
  submittedItems?: Record<string, Change>;
  /** 同步拉取前的本机持久化待传条目哈希，用于在回执丢失后从同步前快照恢复时识别真实新编辑 */
  localHashes?: Record<string, string>;
  /** 当实际上传条目因合并远端字段而不同于同步前本机快照且在预算内时，保留同步前本机快照 */
  localItems?: Record<string, Change>;
  /** 拉取后、上传前各待传条目的 base.<id> 哈希，用于区分重试时 SQLite 是同步前快照还是已落盘的拉取态 */
  postPullBaseHashes?: Record<string, string>;
};

export type SyncTablesOptions = {
  /** 外部持久化层保存的上次未完成上传凭据（当本机 SQLite 临时变更被丢弃时仍可用于 opId 对账） */
  pendingOp?: PendingOpMeta | null;
  /** 发出首片上传前持久化操作身份、实际上传基准与变更哈希；返回 false 表示本机快照已过期需中止上传 */
  persistPendingOp?: (op: PendingOpMeta) => Promise<boolean | void> | boolean | void;
};

function isValidPendingOp(v: unknown): v is PendingOpMeta {
  if (!v || typeof v !== "object") return false;
  const p = v as Partial<PendingOpMeta>;
  return (
    typeof p.opId === "string" &&
    UUID_RE.test(p.opId) &&
    typeof p.baseSeq === "number" &&
    Number.isSafeInteger(p.baseSeq) &&
    p.baseSeq >= 0 &&
    !!p.itemHashes &&
    typeof p.itemHashes === "object"
  );
}

function changeHash(c: Change): string {
  const s = JSON.stringify(stripMtime(c));
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch * 31) ^ i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0") + ":" + s.length;
}

function readPendingOp(sql: SqlStorage): PendingOpMeta | null {
  const raw = key(sql, "sync.pending_op");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (isValidPendingOp(parsed)) return parsed;
  } catch {}
  return null;
}

function clearPendingOp(sql: SqlStorage) {
  sql.exec("DELETE FROM tbl_meta WHERE k = 'sync.pending_op'");
}

/// 统一的权威物理删除落盘：供普通下载、大回执分页回拉和丢回执对账共用，清理表/行、基线与相关历史
function applyAuthoritativePurge(
  sql: SqlStorage,
  remote: Change,
  pageSeq: number,
  pending: Map<string, Change>,
  conflicts: Change[],
  touched: Set<string>,
  purgedIds?: Set<string>,
  purgedTables?: Set<string>,
) {
  const owner = "table" in remote ? remote.table : remote.id;
  for (const [id, item] of pending) {
    if (id !== remote.id && !("definition" in remote && "table" in item && item.table === owner)) continue;
    if (!item.deleted) {
      conflicts.push(item);
      put(sql, "conflict." + id + "." + pageSeq, JSON.stringify(item));
    }
    pending.delete(id);
  }
  if ("definition" in remote) {
    const rows = sql.exec<{ id: string }>("SELECT id FROM tbl_rows WHERE table_id=?", owner).toArray();
    for (const r of rows) purgedIds?.add(r.id);
    purgedTables?.add(owner);
    sql.exec("DELETE FROM tbl_meta WHERE k IN (SELECT 'base.'||id FROM tbl_rows WHERE table_id=?)", owner);
    sql.exec("DELETE FROM tbl_rows WHERE table_id=?", owner);
    sql.exec("DELETE FROM tbl_row_log WHERE table_id=?", owner);
    sql.exec("DELETE FROM tbl_tables WHERE id=?", owner);
  } else {
    sql.exec("DELETE FROM tbl_rows WHERE id=?", remote.id);
  }
  sql.exec("DELETE FROM tbl_meta WHERE k=?", "base." + remote.id);
  purgedIds?.add(remote.id);
  touched.add(owner);
}

export async function syncTables(sql: SqlStorage, send: Transport, audit=false, opts?: SyncTablesOptions) {
  audit ||= Date.now()-Number(key(sql,"sync.audit")??0)>=86400000;
  const local = Number(key(sql,"sync.local") ?? 0);
  const storedRemote = Number(key(sql,"sync.remote") ?? 0);
  let since = audit ? 0 : storedRemote;
  const pending = new Map<string,Change>();
  const touched = new Set<string>();
  const conflicts: Change[] = [];
  const remember = (item: Change) => put(sql, "base."+item.id, JSON.stringify(item));
  const preSyncPending = new Map<string, Change>();
  for (let cursor = local; cursor < version(sql);) {
    const page = tablePage(sql,cursor);
    for (const item of page.items) {
      pending.set(item.id, item);
      preSyncPending.set(item.id, item);
    }
    cursor = page.seq;
  }

  // 加载上次未收到回执的持久化操作凭据（无论增量同步还是全量审计均核对）
  const savedOp = isValidPendingOp(opts?.pendingOp) ? opts!.pendingOp : readPendingOp(sql);
  const candidateOp: PendingOpMeta | null = savedOp;
  let confirmedOp: CommittedOpReceipt | undefined;
  let sentCheckOp = false;

  let changed = false;
  do {
    const checkOpId = !sentCheckOp && candidateOp ? candidateOp.opId : undefined;
    sentCheckOp = true;
    const page = await send({since, directories:JSON.parse(key(sql,"personal.directories") ?? "[]"), ...(checkOpId ? { opId: checkOpId } : {})});
    if (page.seq < since || page.more && page.seq <= since) throw new Error("表格同步版本不连续");
    if (checkOpId && page.committedOp?.opId === checkOpId) {
      confirmedOp = page.committedOp;
    }
    // Accepting or dismissing a suggestion can change the badge without advancing
    // the row cursor. This is a server projection, never part of the upload.
    if (!page.more && page.suggestions) {
      const prior: Record<string, number> = JSON.parse(key(sql,"sync.suggestions") ?? "{}");
      for (const id of new Set([...Object.keys(prior), ...Object.keys(page.suggestions)])) {
        if (prior[id] !== page.suggestions[id]) {
          touched.add(id);
          changed = true;
        }
      }
      if (touched.size) put(sql,"sync.suggestions",JSON.stringify(page.suggestions));
    }
    const incoming: Change[] = [];
    const flushIncoming = () => {
      if (!incoming.length) return;
      applyChangesPaged(sql, incoming);
      incoming.length = 0;
    };
    for (const remote of page.items) {
      if (remote.purged) {
        flushIncoming();
        applyAuthoritativePurge(sql, remote, page.seq, pending, conflicts, touched);
        continue;
      }
      const mine = pending.get(remote.id);
      const base = key(sql,"base."+remote.id);
      if (audit && !mine && base && sameChange(JSON.parse(base), remote)) {
        const stored=storedChange(sql,remote);
        if (sameChange(stored,remote)) continue;
        if (stored) {
          conflicts.push(stored);
          put(sql,"conflict."+remote.id+".audit."+page.seq,JSON.stringify(stored));
        }
      }
      let next: Change | null;
      if (mine && candidateOp && Object.hasOwn(candidateOp.itemHashes, remote.id)) {
        const curBaseHash = base ? changeHash(JSON.parse(base)) : "";
        const hasPostPullBase =
          !!candidateOp.postPullBaseHashes && Object.hasOwn(candidateOp.postPullBaseHashes, remote.id);
        const usePreSyncOrigin = hasPostPullBase && curBaseHash !== candidateOp.postPullBaseHashes![remote.id];
        const originHash = usePreSyncOrigin
          ? (candidateOp.localHashes?.[remote.id] ?? candidateOp.itemHashes[remote.id])
          : candidateOp.itemHashes[remote.id];
        const originItem = usePreSyncOrigin
          ? (candidateOp.localItems?.[remote.id] ??
            (candidateOp.localHashes?.[remote.id] === candidateOp.itemHashes[remote.id]
              ? candidateOp.submittedItems?.[remote.id]
              : undefined))
          : candidateOp.submittedItems?.[remote.id];
        const mineHash = changeHash(mine);

        if (confirmedOp) {
          if (mineHash === originHash) {
            // 服务端持久化凭据已确认本操作 opId 落库，且该行自同步前快照以来无本机新编辑：
            // 直接采纳服务端权威快照（保留远端独立字段、自动编号、set_field 自动化与 AI 回填），不判伪冲突不重传
            next = remote;
          } else {
            // 本机在丢回执后又主动修改了该行（包括改回原值、撤销或编辑第三列）：
            // 以同步前持久化本地状态（或原地落盘时的已提交版本）作为三方合并基线，仅将真实本机差异合并到权威状态；
            // 若超出快照预算未保存基线，则保守保留可恢复冲突。
            next = originItem ? mergeChange(originItem, mine, remote) : null;
          }
        } else if (savedOp) {
          // 本机存在持久化待确认操作，但服务端无法证明提交状态（例如提交凭据已过期清理或上传未到达服务端）：
          // 既不能仅凭本机凭据认定已提交，也不能在用户改回原值/撤销或另一设备改回旧基线后静默覆盖；证据不足时保留可恢复冲突。
          if (sameChange(mine, remote)) {
            next = remote;
          } else if (mineHash !== originHash) {
            next = null;
          } else if (base && sameChange(JSON.parse(base), remote) && page.seq > savedOp.baseSeq) {
            next = null;
          } else {
            next = mergeChange(base ? JSON.parse(base) : undefined, mine, remote);
          }
        } else {
          next = mergeChange(base ? JSON.parse(base) : undefined, mine, remote);
        }
      } else {
        next = mine ? mergeChange(base ? JSON.parse(base) : undefined, mine, remote) : remote;
      }
      if (mine && !next) {
        conflicts.push(mine);
        put(sql, "conflict."+mine.id+"."+page.seq, JSON.stringify(mine));
      }
      const item = next ?? remote;
      if (!sameChange(item,remote)) pending.set(item.id,item);
      else pending.delete(item.id);
      if (!sameChange(item,mine) || (item.mtime !== undefined && item.mtime !== mine?.mtime)) {
        touched.add("definition" in item ? item.id : item.table);
        incoming.push(item);
      }
      remember(remote);
    }
    flushIncoming();
    if (page.seq !== since) changed = true;
    since = page.seq;
    if (!page.more) break;
  } while (true);

  if (savedOp && ((confirmedOp && since >= confirmedOp.commitSeq) || pending.size === 0)) {
    clearPendingOp(sql);
  }
  // Reject a destructive local schema edit as a unit with its row rewrites.
  // Preserve the rejected data for export and restore the remote baseline.
  const rejected=new Set<string>();
  for (const item of pending.values()) {
    if ("definition" in item && !item.deleted && key(sql,"base."+item.id) && !schemaFits(sql,item.id)) rejected.add(item.id);
  }
  if (rejected.size) for (const [id,item] of pending) {
    const owner="definition" in item ? id : item.table;
    if (!rejected.has(owner)) continue;
    conflicts.push(item);
    put(sql,"conflict."+id+"."+since,JSON.stringify(item));
    pending.delete(id);
    const base=key(sql,"base."+id);
    if (base) applyTablePage(sql,version(sql),[JSON.parse(base)]);
    else sql.exec("DELETE FROM tbl_rows WHERE id=?",id);
    touched.add(owner);
    changed=true;
  }
  const compatible=rowValidator(sql);
  // Also detect local unique/required constraint conflicts against just-pulled remote rows before upload
  const tableColsCache = new Map<string, Column[]>();
  const uniqueTaken = new Map<string, Map<string, Set<string>>>();
  const getCols = (tableId: string): Column[] => {
    let cs = tableColsCache.get(tableId);
    if (!cs) {
      const r = sql.exec<{ columns: string; deleted: number }>("SELECT columns, deleted FROM tbl_tables WHERE id = ?", tableId).toArray()[0];
      cs = r && !r.deleted ? (JSON.parse(r.columns) as Column[]) : [];
      tableColsCache.set(tableId, cs);
    }
    return cs;
  };
  const getUniqueSets = (tableId: string): Map<string, Set<string>> => {
    let map = uniqueTaken.get(tableId);
    if (!map) {
      map = new Map();
      const uniqCols = getCols(tableId).filter((c) => c.unique && !isReadOnlyColumn(c));
      if (uniqCols.length) {
        for (const c of uniqCols) map.set(c.id, new Set());
        const live = sql.exec<{ id: string; data: string }>("SELECT id, data FROM tbl_rows WHERE table_id = ? AND deleted = 0", tableId).toArray();
        for (const r of live) {
          if (pending.has(r.id)) continue; // non-pending (remote/committed) rows claim unique values first
          const vals = JSON.parse(r.data) as Values;
          for (const c of uniqCols) {
            const v = vals[c.id];
            if (!isCellEmpty(c, v)) map.get(c.id)!.add(normUniqueKey(v!));
          }
        }
      }
      uniqueTaken.set(tableId, map);
    }
    return map;
  };
  for (const [id,item] of pending) {
    if ("definition" in item) continue;
    let bad = !compatible(item);
    if (!bad && !item.deleted) {
      const cols = getCols(item.table);
      const uSets = getUniqueSets(item.table);
      for (const c of cols) {
        if (c.required && !isReadOnlyColumn(c) && isCellEmpty(c, item.values[c.id])) { bad = true; break; }
        if (c.unique && !isReadOnlyColumn(c)) {
          const v = item.values[c.id];
          if (!isCellEmpty(c, v) && uSets.get(c.id)?.has(normUniqueKey(v!))) { bad = true; break; }
        }
      }
      if (!bad) {
        for (const c of cols) {
          if (c.unique && !isReadOnlyColumn(c)) {
            const v = item.values[c.id];
            if (!isCellEmpty(c, v)) uSets.get(c.id)?.add(normUniqueKey(v!));
          }
        }
      }
    }
    if (!bad) continue;
    conflicts.push(item);
    put(sql,"conflict."+id+"."+since,JSON.stringify(item));
    pending.delete(id);
    const base=key(sql,"base."+id);
    if (base) applyTablePage(sql,version(sql),[JSON.parse(base)]);
    else sql.exec("DELETE FROM tbl_rows WHERE id=?",id);
    touched.add(item.table);
    changed=true;
  }
  const sorted = [...pending.values()].sort((a,b) => Number("definition" in b)-Number("definition" in a));
  const chunks:Change[][]=[];
  let size=0;
  const encoder=new TextEncoder();
  for (const item of sorted) {
    const bytes=encoder.encode(JSON.stringify(item)).length+1;
    if (!chunks.length || chunks.at(-1)!.length===maxBatch || size+bytes>pageBytes) {
      chunks.push([]);
      size=0;
    }
    chunks.at(-1)!.push(item);
    size+=bytes;
  }
  if (chunks.length>batchLimit) throw new TableError("单次同步表格过大，请拆分导入");
  const dirs = JSON.parse(key(sql,"personal.directories") ?? "[]");

  // 完整拉取所有权威分页（先拉齐全部页再落盘，防止中途失败越过未应用事件或留下半截状态）
  const pullAuthoritativePages = async (fromSeq: number, opId?: string): Promise<{ seq: number; pages: Page[]; committedOp?: CommittedOpReceipt }> => {
    let cursor = fromSeq;
    const pages: Page[] = [];
    let receipt: CommittedOpReceipt | undefined;
    let first = true;
    for (;;) {
      const p = await send({ since: cursor, directories: dirs, ...(first && opId ? { opId } : {}) });
      first = false;
      if (p.seq < cursor || (p.more && p.seq <= cursor)) throw new Error("表格同步版本不连续");
      if (opId && p.committedOp?.opId === opId) receipt = p.committedOp;
      pages.push(p);
      cursor = p.seq;
      if (!p.more) break;
    }
    return { seq: cursor, pages, committedOp: receipt };
  };

  // 按服务端顺序应用所有权威事件（与普通下载共用权威物理删除处理，并记录最新权威快照与被删 ID）
  const applyAuthoritativePages = (pages: Page[], rewrittenMap: Map<string, Change>, purgedIds: Set<string>, purgedTables: Set<string>) => {
    const emptyPending = new Map<string, Change>();
    const buffered: Change[] = [];
    const flush = () => {
      if (!buffered.length) return;
      const deduped = new Map<string, Change>();
      for (const rw of buffered) deduped.set(rw.id, rw);
      const list = [...deduped.values()];
      applyChangesPaged(sql, list);
      for (const rw of list) {
        rewrittenMap.set(rw.id, rw);
        touched.add("definition" in rw ? rw.id : rw.table);
      }
      buffered.length = 0;
    };
    for (const p of pages) {
      for (const it of p.items) {
        if (it.purged) {
          flush();
          rewrittenMap.delete(it.id);
          applyAuthoritativePurge(sql, it, p.seq, emptyPending, conflicts, touched, purgedIds, purgedTables);
        } else {
          purgedIds.delete(it.id);
          if ("definition" in it) purgedTables.delete(it.id);
          buffered.push(it);
        }
      }
    }
    flush();
  };

  let uploadOpId = "";
  if (sorted.length > 0) {
    const itemHashes: Record<string, string> = {};
    const localHashes: Record<string, string> = {};
    const postPullBaseHashes: Record<string, string> = {};
    let snapshotBytes = 0;
    let snapshotOk = true;
    const submittedItems: Record<string, Change> = {};
    const localItems: Record<string, Change> = {};
    for (const item of sorted) {
      const uHash = changeHash(item);
      itemHashes[item.id] = uHash;
      const preLocal = preSyncPending.get(item.id);
      const lHash = preLocal ? changeHash(preLocal) : uHash;
      localHashes[item.id] = lHash;
      const postBase = key(sql, "base." + item.id);
      postPullBaseHashes[item.id] = postBase ? changeHash(JSON.parse(postBase)) : "";
      if (snapshotOk) {
        const strippedUpload = stripMtime(item) as Change;
        snapshotBytes += encoder.encode(JSON.stringify(strippedUpload)).length + item.id.length + 4;
        if (snapshotBytes <= MAX_SUBMITTED_SNAPSHOT_BYTES) {
          submittedItems[item.id] = strippedUpload;
        } else {
          snapshotOk = false;
        }
        if (snapshotOk && preLocal && lHash !== uHash) {
          const strippedLocal = stripMtime(preLocal) as Change;
          snapshotBytes += encoder.encode(JSON.stringify(strippedLocal)).length + item.id.length + 4;
          if (snapshotBytes <= MAX_SUBMITTED_SNAPSHOT_BYTES) {
            localItems[item.id] = strippedLocal;
          } else {
            snapshotOk = false;
          }
        }
      }
    }
    uploadOpId = crypto.randomUUID();
    const pendingMeta: PendingOpMeta = {
      opId: uploadOpId,
      baseSeq: since,
      itemHashes,
      localHashes,
      postPullBaseHashes,
      ...(snapshotOk
        ? {
            submittedItems,
            ...(Object.keys(localItems).length ? { localItems } : {}),
          }
        : {}),
    };
    put(sql, "sync.pending_op", JSON.stringify(pendingMeta));
    if (opts?.persistPendingOp) {
      const ok = await opts.persistPendingOp(pendingMeta);
      if (ok === false) return { changed: false, touched: [], conflicts: [], aborted: true };
    }
  }

  for (const [index,items] of chunks.entries()) {
    const batch = chunks.length > 1 ? { id: uploadOpId, index, total: chunks.length } : undefined;
    const final = index === chunks.length - 1;
    let page: Page;
    try {
      page = await send({ since, items, batch, directories: dirs, opId: uploadOpId });
    } catch (err) {
      // 最后一片回执丢失（网络超时/断开）时，用稳定 opId 向服务端持久化提交凭据对账，再拉取全部权威事件（含 purged）
      if (final && !(err instanceof TableError) && uploadOpId) {
        try {
          const pulled = await pullAuthoritativePages(since, uploadOpId);
          if (pulled.committedOp?.opId === uploadOpId && pulled.seq >= pulled.committedOp.commitSeq) {
            const rewrittenMap = new Map<string, Change>();
            const purgedIds = new Set<string>();
            const purgedTables = new Set<string>();
            applyAuthoritativePages(pulled.pages, rewrittenMap, purgedIds, purgedTables);
            for (const item of sorted) {
              if (purgedIds.has(item.id) || ("table" in item && purgedTables.has(item.table))) continue;
              remember(rewrittenMap.get(item.id) ?? item);
            }
            for (const rw of rewrittenMap.values()) {
              if (purgedIds.has(rw.id) || ("table" in rw && purgedTables.has(rw.table))) continue;
              remember(rw);
            }
            clearPendingOp(sql);
            since = pulled.seq;
            changed = true;
            break;
          }
        } catch {
          // 核对本身也失败时保留 sync.pending_op 与原游标，抛出原始网络错误，下次同步继续凭 opId 对账
        }
      }
      throw err;
    }
    if (final ? page.seq < since + sorted.length : page.seq !== since) {
      throw new Error("服务器未确认表格更新");
    }
    if (final) {
      const uploadBase = since;
      const rewrittenMap = new Map<string, Change>();
      const purgedIds = new Set<string>();
      const purgedTables = new Set<string>();
      if (page.more) {
        // 服务端回执超出单响应体预算：按页拉取本次提交及期间的全部权威事件（含 purged），全部拉齐后再落盘与推进游标
        const pulled = await pullAuthoritativePages(uploadBase, uploadOpId);
        applyAuthoritativePages(pulled.pages, rewrittenMap, purgedIds, purgedTables);
        since = pulled.seq;
      } else {
        applyAuthoritativePages([page], rewrittenMap, purgedIds, purgedTables);
        since = page.seq;
      }
      for (const item of sorted) {
        if (purgedIds.has(item.id) || ("table" in item && purgedTables.has(item.table))) continue;
        remember(rewrittenMap.get(item.id) ?? item);
      }
      for (const rw of rewrittenMap.values()) {
        if (purgedIds.has(rw.id) || ("table" in rw && purgedTables.has(rw.table))) continue;
        remember(rw);
      }
      clearPendingOp(sql);
      changed = true;
    }
  }
  if (audit) put(sql,"sync.audit",String(Date.now()));
  if (audit || changed || local !== version(sql)) {
    put(sql,"sync.local",String(version(sql)));
    put(sql,"sync.remote",String(since));
    put(sql,"personal.directories",key(sql,"personal.directories") ?? "[]");
    changed = true;
  }
  return {changed, touched:[...touched], conflicts};
}
