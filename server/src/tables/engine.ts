// 表格的取值：把用户或助理给的值规整成列的类型、算公式和关联取值、显示成文字、按条件筛选和排序。
// 不碰数据库：表和行由 DataSource 提供（服务里是 SQLite，测试里是内存）。
import {formulaLink} from "./choiceRange";
import {computeOp} from "./special";
import { compareVals, evaluate, formatPlain, FormulaError, MissingReference, isDate, isErr, parseFormula, toText, type Node, type Val } from "./formula";
import type { CellValue, Column, FilterGroup, FilterOp, LinkRef, NumberFormat, RowOut, TableMeta, TableRow, ViewFilter, ViewSort } from "./types";
import { CHOICE_COLORS, LIMITS, isReadOnlyColumn } from "./types";

export interface DataSource {
  table(id: string): TableMeta | null;
  rows(tableId: string): TableRow[];
  /// 关联笔记：笔记的标题（已删除或不存在时 null）
  note(id: string): { title: string; path: string } | null;
  /// 用户时区的今天 YYYY-MM-DD 和现在 YYYY-MM-DD HH:MM
  today: string;
  now: string;
  /// 可选：按用户时区格式化毫秒时间戳为 YYYY-MM-DD HH:MM
  formatTime?(ms: number): string;
}

export class TableError extends Error {
  constructor(message: string, public status = 400, public columnId?: string) { super(message); }
}

// MARK: 列

export function findColumn(t: TableMeta, ref: string): Column | null {
  const k = ref.trim();
  return t.columns.find((c) => c.id === k) ?? t.columns.find((c) => c.name === k) ?? t.columns.find((c) => c.name.toLowerCase() === k.toLowerCase()) ?? null;
}

export function needColumn(t: TableMeta, ref: string): Column {
  const c = findColumn(t, ref);
  if (!c) throw new TableError(`表格「${t.name}」里没有「${ref}」这一列。现有的列：${t.columns.map((x) => x.name).join("、")}`);
  return c;
}

/// 算出来的列（不落库，不能直接写）
export const isComputed = (c: Column) =>
  c.type === "formula" || c.type === "created_time" || c.type === "updated_time" || c.type === "lookup" || c.type === "rollup";

/// 只读列（含服务端自动编号）
export const isReadOnly = (c: Column) => isReadOnlyColumn(c);

export function parseAttachmentRef(raw: string): { key: string; name: string } {
  const i = raw.indexOf("|");
  if (i > 0) return { key: raw.slice(0, i), name: raw.slice(i + 1) || raw.slice(0, i) };
  const seg = raw.split("/").pop() || raw;
  return { key: raw, name: seg };
}

export function formatAttachmentRef(key: string, name: string): string {
  const cleanName = name.replace(/[\r\n|]/g, "_").slice(0, 180) || "file";
  return `${key}|${cleanName}`;
}

export function safeHref(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^(javascript|vbscript|data):/i.test(s)) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$|\?|#)/i.test(s)) return `https://${s}`;
  return null;
}

// MARK: 规整输入

const pad = (n: number) => String(n).padStart(2, "0");

export function formatEpochMinute(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function normalizeDate(raw: unknown, time: boolean): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Excel 的日期序号（1900 日期系统）
    if (raw > 20000 && raw < 80000) {
      const ms = Math.round((raw - 25569) * 86400_000);
      const d = new Date(ms);
      const s = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
      return time && raw % 1 ? `${s} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : s;
    }
    return null;
  }
  const s = String(raw).trim();
  const m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:[ T]+(\d{1,2})[:：](\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const date = `${y}-${pad(mo)}-${pad(d)}`;
  if (time && m[4] !== undefined) {
    const h = +m[4], min = +m[5];
    if (h > 23 || min > 59) return null;
    return `${date} ${pad(h)}:${pad(min)}`;
  }
  return date;
}

const INT_LITERAL = /^[+-]?\d+$/;
function cleanNumberInput(raw: unknown): { s: string; scale: number } | null {
  if (raw === null || raw === undefined || raw === "") return null;
  let s = String(raw).trim().replace(/[,，\s]/g, "").replace(/^[¥$￥€£]|元$/g, "");
  let scale = 1;
  if (s.endsWith("%")) { s = s.slice(0, -1); scale = 0.01; }
  else if (s.endsWith("万")) { s = s.slice(0, -1); scale = 10000; }
  else if (s.endsWith("亿")) { s = s.slice(0, -1); scale = 1e8; }
  return s ? { s, scale } : null;
}

function isUnsafeIntegerLiteral(s: string): boolean {
  if (!INT_LITERAL.test(s)) return false;
  try {
    const n = BigInt(s);
    return n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER);
  } catch { return false; }
}

export function parseNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "boolean") return raw ? 1 : 0;
  const cleaned = cleanNumberInput(raw);
  if (!cleaned) return null;
  if (cleaned.scale === 1 && isUnsafeIntegerLiteral(cleaned.s)) return null;
  const n = Number(cleaned.s) * cleaned.scale;
  return Number.isFinite(n) ? n : null;
}

export function parseBool(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  const s = String(raw ?? "").trim().toLowerCase();
  return ["true", "yes", "y", "1", "是", "✓", "✔", "x", "√", "对", "已完成", "done"].includes(s);
}

/// 文字拆成多个值（多选、关联按名字写时）
export function splitList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (raw === null || raw === undefined) return [];
  return String(raw).split(/[,，、;；\n]/).map((x) => x.trim()).filter(Boolean);
}

export interface NormalizeCtx {
  /// 关联：按 id 或名字找目标（表里的行 / 笔记），返回 id；找不到时 null
  resolveLink(col: Column, ref: string): string | null;
  /// 单选、多选遇到新选项时加进列里（返回 true 表示列变了）
  addChoice?(col: Column, name: string): void;
}

/// 用户、助理、导入给的值 → 存进数据库的值。值不对时抛 TableError
export function normalizeValue(col: Column, raw: unknown, ctx: NormalizeCtx): CellValue {
  if (raw === undefined) return null;
  switch (col.type) {
    case "text": {
      if (raw === null) return null;
      const s = Array.isArray(raw) ? raw.join(", ") : String(raw);
      if (s.length > LIMITS.cellChars) throw new TableError(`「${col.name}」的内容太长（最多 ${LIMITS.cellChars} 字）`);
      return s === "" ? null : s;
    }
    case "url": {
      if (raw === null || raw === "") return null;
      const s = String(raw).trim();
      if (!s) return null;
      if (s.length > 2000) throw new TableError(`「${col.name}」的链接太长`);
      if (/^(javascript|vbscript|data):/i.test(s) || !safeHref(s)) {
        throw new TableError(`「${col.name}」要填有效的网址（http/https），「${s.slice(0, 40)}」不是有效链接`);
      }
      return s;
    }
    case "email": {
      if (raw === null || raw === "") return null;
      const s = String(raw).trim();
      if (!s) return null;
      if (s.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
        throw new TableError(`「${col.name}」要填有效的邮箱地址，「${s.slice(0, 40)}」格式不对`);
      }
      return s;
    }
    case "phone": {
      if (raw === null || raw === "") return null;
      const s = String(raw).trim();
      if (!s) return null;
      if (s.length > 40 || !/^[\d+\-().\s]{3,40}$/.test(s)) {
        throw new TableError(`「${col.name}」要填有效的电话号码，「${s.slice(0, 40)}」格式不对`);
      }
      return s;
    }
    case "rating": {
      if (raw === null || raw === "") return null;
      const max = col.max && Number.isInteger(col.max) && col.max >= 3 && col.max <= 10 ? col.max : 5;
      const n = typeof raw === "number" ? raw : parseNumber(raw);
      if (n === null || !Number.isFinite(n)) throw new TableError(`「${col.name}」要填 0 到 ${max} 的评分`);
      const rounded = Math.round(n);
      if (rounded < 0 || rounded > max) throw new TableError(`「${col.name}」的评分范围是 0 到 ${max}`);
      return rounded === 0 ? null : rounded;
    }
    case "progress": {
      if (raw === null || raw === "") return null;
      let n: number | null;
      if (typeof raw === "string" && raw.trim().endsWith("%")) {
        const num = Number(raw.trim().slice(0, -1).replace(/[,，\s]/g, ""));
        n = Number.isFinite(num) ? num : null;
      } else {
        n = typeof raw === "number" ? raw : parseNumber(raw);
      }
      if (n === null || !Number.isFinite(n)) throw new TableError(`「${col.name}」要填 0 到 100 的进度数字`);
      if (n < 0 || n > 100) throw new TableError(`「${col.name}」的进度范围是 0 到 100`);
      return Math.round(n * 100) / 100;
    }
    case "attachment": {
      if (raw === null || raw === "") return null;
      const list = Array.isArray(raw) ? raw.map((x) => String(x ?? "").trim()).filter(Boolean) : [String(raw).trim()].filter(Boolean);
      if (list.length > 20) throw new TableError(`「${col.name}」每格最多 20 个附件`);
      const out: string[] = [];
      for (const item of list) {
        if (item.length > 400) throw new TableError(`「${col.name}」的附件标识太长`);
        if (!out.includes(item)) out.push(item);
      }
      return out.length ? out : null;
    }
    case "auto_number": {
      if (raw === null || raw === "") return null;
      const s = String(raw).trim();
      if (s.length > 80) throw new TableError(`「${col.name}」的编号太长`);
      return s || null;
    }
    case "number": {
      if (raw === null || raw === "") return null;
      if (typeof raw === "string") {
        const cleaned = cleanNumberInput(raw);
        if (cleaned && cleaned.scale === 1 && isUnsafeIntegerLiteral(cleaned.s)) {
          throw new TableError(`「${col.name}」超出整数安全范围（±9007199254740991），如需精确保存长编号请使用文本列`);
        }
      }
      const n = parseNumber(raw);
      if (n === null) throw new TableError(`「${col.name}」要填数字，「${String(raw)}」不是数字`);
      return n;
    }
    case "date": {
      if (raw === null || raw === "") return null;
      const d = normalizeDate(raw, !!col.time);
      if (!d) throw new TableError(`「${col.name}」要填日期（YYYY-MM-DD${col.time ? "，可以带 HH:MM" : ""}），「${String(raw)}」不是日期`);
      return d;
    }
    case "checkbox": return raw === null ? false : parseBool(raw);
    case "select": {
      if (raw === null || raw === "") return null;
      const name = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw).trim();
      if (!name) return null;
      return choiceName(col, name, ctx);
    }
    case "multi": {
      const names = splitList(raw);
      const out: string[] = [];
      for (const n of names) { const c = choiceName(col, n, ctx); if (!out.includes(c)) out.push(c); }
      return out.length ? out : null;
    }
    case "relation": {
      const refs = splitList(raw);
      const out: string[] = [];
      for (const r of refs) {
        const id = ctx.resolveLink(col, r);
        if (!id) throw new TableError(`「${col.name}」里找不到「${r}」${"note" in (col.target ?? {}) ? "这篇笔记" : "这条记录"}`);
        if (!out.includes(id)) out.push(id);
      }
      if (col.single && out.length > 1) return [out[out.length - 1]];
      return out.length ? out : null;
    }
    case "formula":
    case "created_time":
    case "updated_time":
    case "lookup":
    case "rollup":
      return null;
  }
}

function choiceName(col: Column, name: string, ctx: NormalizeCtx): string {
  const hit = (col.choices ?? []).find((c) => c.name === name) ?? (col.choices ?? []).find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (hit) return hit.name;
  if (name.length > 100) throw new TableError(`选项「${name.slice(0, 20)}…」太长`, 400, col.id);
  if (!ctx.addChoice) throw new TableError(`「${col.name}」没有「${name}」这个选项`, 400, col.id);
  ctx.addChoice(col, name);
  return name;
}

export function nextChoiceColor(col: Column): string {
  return CHOICE_COLORS[(col.choices?.length ?? 0) % CHOICE_COLORS.length];
}

// MARK: 计算

type Compiled = { node: Node } | { error: string; missing:boolean };

/// 一次请求里的计算器：缓存各表的行、编译好的公式和算出的值
export class Engine {
  private rowCache = new Map<string, Map<string, TableRow>>();
  private compiled = new Map<string, Compiled>();
  private memo = new Map<string, Val>();
  private rangeCache = new Map<string, Val[]>();
  private titleIndex = new Map<string, Map<string, string>>();
  private remainingText = 2_000_000;
  private busy = new Set<string>();

  constructor(public src: DataSource) {}

  rowsOf(tableId: string): Map<string, TableRow> {
    let m = this.rowCache.get(tableId);
    if (!m) {
      m = new Map(this.src.rows(tableId).map((r) => [r.id, r]));
      this.rowCache.set(tableId, m);
    }
    return m;
  }

  /// 按小写标题哈希查找目标表行 ID，消除导入/关联解析的 O(N*M) 线性扫描
  findByTitle(t: TableMeta, lowerTitle: string): string | null {
    let idx = this.titleIndex.get(t.id);
    if (!idx) {
      idx = new Map<string, string>();
      for (const r of this.rowsOf(t.id).values()) {
        const key = this.title(t, r).trim().toLowerCase();
        if (!idx.has(key)) idx.set(key, r.id);
      }
      this.titleIndex.set(t.id, idx);
    }
    return idx.get(lowerTitle) ?? null;
  }

  compile(t: TableMeta, c: Column): Compiled {
    const key = `${t.id}:${c.id}:${c.formula ?? ""}`;
    let r = this.compiled.get(key);
    if (!r) {
      try {
        r = { node: parseFormula(c.formula ?? "", this.resolver(t)) };
      } catch (e) {
        r = { missing:e instanceof MissingReference, error: e instanceof FormulaError ? e.message : String(e) };
      }
      this.compiled.set(key, r);
    }
    return r;
  }

  resolver(t: TableMeta) {
    return {
      column: (name: string) => findColumn(t, name),
      targetColumn: (rel: Column, name: string) => {
        const target = rel.target && "table" in rel.target ? this.src.table(rel.target.table) : null;
        return target ? findColumn(target, name) : null;
      },
    };
  }

  /// 行的名字：第一列显示成的文字
  title(t: TableMeta, row: TableRow): string {
    const first = t.columns[0];
    if (!first) return "";
    return this.display(t, first, this.value(t, row, first));
  }

  /// 关联列里各个 id 的名字
  links(t: TableMeta, col: Column, ids: string[]): LinkRef[] {
    if (!col.target || !ids.length) return [];
    if ("note" in col.target) {
      return ids.map((id) => {
        const n = this.src.note(id);
        return n ? { id, title: n.title || n.path.replace(/\.md$/i, "").split("/").pop()! } : { id, title: "", missing: true };
      });
    }
    const target = this.src.table(col.target.table);
    const rows = target ? this.rowsOf(target.id) : new Map<string, TableRow>();
    return ids.map((id) => {
      const r = rows.get(id);
      return r && target ? { id, title: this.title(target, r) } : { id, title: "", missing: true };
    });
  }

  /// 一格的值（公式/查找/汇总/系统时间算好；关联是名字的一组）
  value(t: TableMeta, row: TableRow, col: Column): Val {
    const raw = row.values[col.id];
    switch (col.type) {
      case "formula": return this.formula(t, row, col);
      case "created_time": return this.formatTs(row.created);
      case "updated_time": return this.formatTs(row.mtime);
      case "lookup": return this.evalLookup(t, row, col);
      case "rollup": return this.evalRollup(t, row, col);
      case "relation": {
        const ids = Array.isArray(raw) ? raw : [];
        return this.links(t, col, ids).filter((l) => !l.missing).map((l) => l.title);
      }
      case "multi":
      case "attachment":
        return Array.isArray(raw) ? raw : raw == null ? [] : [String(raw)];
      case "checkbox": return raw === true;
      case "number":
      case "rating":
      case "progress":
        return typeof raw === "number" ? raw : null;
      default: return raw == null ? null : Array.isArray(raw) ? raw.join(", ") : (raw as string | number | boolean);
    }
  }

  private formatTs(ms: number): string {
    return this.src.formatTime ? this.src.formatTime(ms) : formatEpochMinute(ms);
  }

  private evalLookup(t: TableMeta, row: TableRow, col: Column): Val {
    const cfg = col.lookup;
    if (!cfg?.relationCol || !cfg.targetCol) return { err: "#REF!" };
    const key = `${t.id}:${row.id}:${col.id}`;
    if (this.memo.has(key)) return this.memo.get(key)!;
    if (this.busy.has(key)) return { err: "#CYCLE!" };
    const rel = t.columns.find((c) => c.id === cfg.relationCol && c.type === "relation");
    if (!rel?.target || !("table" in rel.target)) return { err: "#REF!" };
    const target = this.src.table(rel.target.table);
    const tc = target?.columns.find((c) => c.id === cfg.targetCol);
    if (!target || !tc) return { err: "#REF!" };
    this.busy.add(key);
    try {
      const vals = this.lookup(t, row, rel.id, tc.id).filter((x) => !blank(x));
      const err = vals.find(isErr);
      const out: Val = err ? err : rel.single && vals.length <= 1 ? (vals[0] ?? null) : vals;
      this.memo.set(key, out);
      return out;
    } finally {
      this.busy.delete(key);
    }
  }

  private evalRollup(t: TableMeta, row: TableRow, col: Column): Val {
    const cfg = col.rollup;
    if (!cfg?.relationCol || !cfg.fn) return { err: "#REF!" };
    const key = `${t.id}:${row.id}:${col.id}`;
    if (this.memo.has(key)) return this.memo.get(key)!;
    if (this.busy.has(key)) return { err: "#CYCLE!" };
    const rel = t.columns.find((c) => c.id === cfg.relationCol && c.type === "relation");
    if (!rel?.target || !("table" in rel.target)) return { err: "#REF!" };
    const target = this.src.table(rel.target.table);
    if (!target) return { err: "#REF!" };
    if (cfg.fn === "count" && !cfg.targetCol) {
      const ids = Array.isArray(row.values[rel.id]) ? (row.values[rel.id] as string[]) : [];
      const rows = this.rowsOf(target.id);
      const n = ids.filter((id) => rows.has(id)).length;
      this.memo.set(key, n);
      return n;
    }
    const tc = cfg.targetCol ? target.columns.find((c) => c.id === cfg.targetCol) : target.columns[0];
    if (!tc) return { err: "#REF!" };
    this.busy.add(key);
    try {
      const vals = this.lookup(t, row, rel.id, tc.id);
      const err = vals.find(isErr);
      const out: Val = err ? err : aggregate(cfg.fn, vals);
      this.memo.set(key, out);
      return out;
    } finally {
      this.busy.delete(key);
    }
  }

  // One exact-match index per query. Rebuild on the next request so edits,
  // insertions and moves cannot leave stale key mappings.
  private indexes=new Map<string,Map<Val,TableRow>>();
  private sheetLookup(t:TableMeta,row:TableRow,n:Node):Val|undefined {
    if (n.k!=="call" || n.name!=="XLOOKUP" || n.args.length!==3) return;
    const [needle,key,result]=n.args;
    if (needle.k!=="col" || key.k!=="lookup" || result.k!=="lookup" || key.rel!==result.rel) return;
    const rel=t.columns.find(c=>c.id===key.rel && c.sheetRange);
    if (!rel?.target || !("table" in rel.target)) return;
    const target=this.src.table(rel.target.table);
    const a=t.columns.find(c=>c.id===needle.id), b=target?.columns.find(c=>c.id===key.target), c=target?.columns.find(c=>c.id===result.target);
    if (!target || !a || !b || !c) return {err:"#REF!"};
    if (!["text","select","number","date"].includes(b.type)) return;
    const normalize=(v:Val)=>typeof v==="string"?v.toLowerCase():v;
    const id=target.id+":"+key.target;
    let index=this.indexes.get(id);
    if (!index) {
      index=new Map();
      for (const r of this.rowsOf(target.id).values()) {
        const value=normalize(this.value(target,r,b));
        if (!index.has(value)) index.set(value,r);
      }
      this.indexes.set(id,index);
    }
    const value=this.value(t,row,a);
    if (isErr(value)) return value;
    if (Array.isArray(value)) return;
    const hit=index.get(normalize(value));
    return hit ? this.value(target,hit,c) : {err:"#N/A"};
  }

  private formula(t: TableMeta, row: TableRow, col: Column): Val {
    const raw=row.values[col.id];
    const op=col.sheetOps?.[row.id];
    if (!op && col.mixed && raw!==undefined) return raw;
    const key = `${t.id}:${row.id}:${col.id}`;
    if (this.memo.has(key)) return this.memo.get(key)!;
    if (this.busy.has(key)) return { err: "#CYCLE!" };
    const c = this.compile(t, col);
    if ("error" in c) return { err: c.missing?"#REF!":"#ERROR!" };
    this.busy.add(key);
    let v: Val;
    try {
      const origin=op?.source?this.src.table(op.source):t;
      if(!origin)return {err:"#REF!"};
      const match=op ? computeOp(op,this.rowsOf(origin.id).keys(),(rid,cid)=>{
        const source=this.rowsOf(origin.id).get(rid);
        const field=origin.columns.find(x=>x.id===cid);
        return source && field ? this.value(origin,source,field) : {err:"#REF!"};
      },raw??null) : this.sheetLookup(t,row,c.node);
      v = match!==undefined ? match : evaluate(c.node, {
        get: (id) => {
          const cc = t.columns.find((x) => x.id === id);
          return cc ? this.value(t, row, cc) : { err: "#REF!" };
        },
        lookup: (relId, targetId) => this.lookup(t, row, relId, targetId, true),
        today: this.src.today,
        now: this.src.now,
      });
    } catch (e) {
      v = { err: "#ERROR!" };
      if (e instanceof TableError) throw e;
      console.error("formula", e);
    } finally {
      this.busy.delete(key);
    }
    if (typeof v === "number" && !Number.isFinite(v)) v = { err: "#VALUE!" };
    const size = typeof v === "string" ? v.length : Array.isArray(v) ? toText(v).length : 0;
    if (size > this.remainingText) throw new TableError("表格计算结果过大，请缩小范围");
    this.remainingText -= size;
    this.memo.set(key, v);
    return v;
  }

  lookup(t: TableMeta, row: TableRow, relId: string, targetId: string, preserveRecords = false): Val[] {
    const rel = t.columns.find((c) => c.id === relId);
    if (!rel?.target || !("table" in rel.target)) return [];
    const target = this.src.table(rel.target.table);
    const tc = target?.columns.find((c) => c.id === targetId);
    if (!target || !tc) return [];
    if (rel.sheetRange) {
      const rk = `${target.id}:${tc.id}:${preserveRecords ? "r" : "f"}`;
      const cached = this.rangeCache.get(rk);
      if (cached) return cached;
      const rows = this.rowsOf(target.id);
      const out: Val[] = [];
      for (const r of rows.values()) {
        const v = this.value(target, r, tc);
        if (!preserveRecords && Array.isArray(v)) out.push(...v); else out.push(v);
      }
      this.rangeCache.set(rk, out);
      return out;
    }
    const rows = this.rowsOf(target.id);
    const ids = Array.isArray(row.values[relId]) ? row.values[relId] as string[] : [];
    if (!ids.length && formulaLink(t, rel)) return [{ err: "#REF!" }];
    const out: Val[] = [];
    for (const id of ids) {
      const r = rows.get(id);
      if (!r) continue;
      const v = this.value(target, r, tc);
      if (!preserveRecords && Array.isArray(v)) out.push(...v); else out.push(v);
    }
    return out;
  }

  /// 显示成文字（搜索、导出、给助理看）
  display(t: TableMeta, col: Column, v: Val): string {
    if (isErr(v)) return v.err;
    if (col.type === "attachment") {
      const arr = Array.isArray(v) ? v : v == null ? [] : [v];
      return arr.map((x) => parseAttachmentRef(toText(x)).name).filter(Boolean).join(", ");
    }
    if (Array.isArray(v)) return v.map((x) => this.display(t, { ...col, type: "text" }, x)).filter(Boolean).join(", ");
    if (v === null || v === undefined) return "";
    if (col.type === "checkbox") return v ? "✓" : "";
    if (col.type === "progress" && typeof v === "number") return `${formatPlain(v)}%`;
    if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
    if (typeof v === "number") return formatNumber(v, col.format);
    return String(v);
  }

  /// 输出一行：计算列放算好的值（错误另列），关联列带上名字
  out(t: TableMeta, row: TableRow): RowOut {
    const values: Record<string, CellValue> = { ...row.values };
    const links: Record<string, LinkRef[]> = {};
    let errors: Record<string, string> | undefined;
    for (const c of t.columns) {
      if (isComputed(c)) {
        const v = this.value(t, row, c);
        if (isErr(v)) { (errors ??= {})[c.id] = v.err; values[c.id] = null; }
        else if (Array.isArray(v)) {
          const e = v.find(isErr);
          if (e && isErr(e)) { (errors ??= {})[c.id] = e.err; values[c.id] = null; }
          else values[c.id] = v.map((x) => toText(x));
        }
        else values[c.id] = v;
      } else if (c.type === "relation") {
        const ids = Array.isArray(row.values[c.id]) ? row.values[c.id] as string[] : [];
        links[c.id] = this.links(t, c, ids);
      }
    }
    for (const k of Object.keys(values)) if (!t.columns.some((c) => c.id === k)) delete values[k];
    return { ...row, values, links, ...(errors ? { errors } : {}) };
  }

  // MARK: 筛选、排序

  matches(t: TableMeta, row: TableRow, f: ViewFilter): boolean {
    const col = findColumn(t, f.column);
    if (!col) return true;
    const v = this.value(t, row, col);
    return testFilter(col, v, f.op, resolveFilterValue(f.value, this.src.today));
  }

  /// 按视图的条件筛选、排序、搜索（支持平铺 filters + 二级嵌套 filterGroups）
  select(t: TableMeta, opt: { filters?: ViewFilter[]; filterGroups?: FilterGroup[]; match?: "all" | "any"; sorts?: ViewSort[]; search?: string; stable?: boolean }): TableRow[] {
    let rows = [...this.rowsOf(t.id).values()];
    if (opt.stable) rows.sort((a, b) => a.id.localeCompare(b.id));
    const fs = (opt.filters ?? []).filter((f) => findColumn(t, f.column));
    const gs = (opt.filterGroups ?? [])
      .map((g) => ({ match: g.match === "any" ? "any" as const : "all" as const, filters: (g.filters ?? []).filter((f) => findColumn(t, f.column)) }))
      .filter((g) => g.filters.length > 0);
    if (fs.length || gs.length) {
      rows = rows.filter((r) => {
        const clauses: boolean[] = [
          ...fs.map((f) => this.matches(t, r, f)),
          ...gs.map((g) => g.match === "any" ? g.filters.some((f) => this.matches(t, r, f)) : g.filters.every((f) => this.matches(t, r, f))),
        ];
        return opt.match === "any" ? clauses.some(Boolean) : clauses.every(Boolean);
      });
    }
    const q = opt.search?.trim().toLowerCase();
    if (q) {
      const words = q.split(/\s+/);
      rows = rows.filter((r) => {
        const text = t.columns.map((c) => this.display(t, c, this.value(t, r, c))).join(" ").toLowerCase();
        return words.every((w) => text.includes(w));
      });
    }
    const sorts = (opt.sorts ?? []).map((s) => ({ col: findColumn(t, s.column), desc: !!s.desc })).filter((s) => s.col) as { col: Column; desc: boolean }[];
    if (sorts.length) {
      const keyed = rows.map((r) => ({ r, k: sorts.map((s) => this.value(t, r, s.col)) }));
      keyed.sort((a, b) => {
        for (let i = 0; i < sorts.length; i++) {
          const x = a.k[i], y = b.k[i];
          const bx = blank(x), by = blank(y);
          if (bx || by) { if (bx && by) continue; return bx ? 1 : -1; } // 空的永远在最后
          const d = compareVals(x, y);
          if (d) return sorts[i].desc ? -d : d;
        }
        return 0;
      });
      rows = keyed.map((x) => x.r);
    }
    return rows;
  }
}

const blank = (v: Val) => v === null || v === "" || (Array.isArray(v) && v.length === 0) || isErr(v);

// Creating an ICU formatter per cell is costly when scrolling currency columns.
const numberFormats=new Map<string,Intl.NumberFormat>();
function localizedNumber(n:number,group:boolean,d?:number) {
  const key=String(group)+":"+d;
  let format=numberFormats.get(key);
  if (!format) {
    format=new Intl.NumberFormat("en-US",{useGrouping:group,minimumFractionDigits:d,maximumFractionDigits:d??10});
    if (d===undefined || Number.isInteger(d) && d>=0 && d<=10) numberFormats.set(key,format);
  }
  return format.format(n);
}
export function formatNumber(n: number, f?: NumberFormat): string {
  if (!Number.isFinite(n)) return "#VALUE!";
  const style = f?.style ?? "plain";
  const x = style === "percent" ? n * 100 : n;
  const group=f?.grouping ?? (style==="currency");
  const d = f?.decimals;
  let s: string;
  if (d !== null && d !== undefined && d >= 0) {
    s = localizedNumber(x,group,d);
  } else {
    s = group || style==="currency" ? localizedNumber(x,group) : formatPlain(x);
  }
  if (style === "percent") return `${s}%`;
  if (style === "currency") return `${f?.symbol || "¥"}${s}`;
  return s;
}

/// 筛选值里可以写相对日期：today、today-7、today+30
export function resolveFilterValue(v: unknown, today: string): unknown {
  if (Array.isArray(v)) return v.map((x) => resolveFilterValue(x, today));
  if (typeof v !== "string") return v;
  const m = /^\s*(today|今天)\s*(?:([+-])\s*(\d+))?\s*$/i.exec(v);
  if (!m) return v;
  if (!m[2]) return today;
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + (m[2] === "-" ? -1 : 1) * Number(m[3]));
  return d.toISOString().slice(0, 10);
}

function eqLoose(a: Val, b: unknown): boolean {
  if (typeof a === "boolean") return a === parseBool(b);
  if (typeof a === "number") {
    const n = parseNumber(b);
    return n !== null && Math.abs(a - n) < 1e-9;
  }
  if (isDate(a) && typeof b === "string" && isDate(b)) return a.slice(0, b.length) === b || a === b;
  return toText(a).trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
}

export function testFilter(col: Column, v: Val, op: FilterOp, value: unknown): boolean {
  const list = Array.isArray(v) ? v : null;
  if (op === "empty") return blank(v) || (col.type === "checkbox" && v === false);
  if (op === "not_empty") return !(blank(v) || (col.type === "checkbox" && v === false));
  if (isErr(v)) return false;
  const text = (x: Val) => toText(x).toLowerCase();
  const needle = String(value ?? "").toLowerCase();
  switch (op) {
    case "eq": return list ? list.some((x) => eqLoose(x, value)) : col.type === "checkbox" ? v === parseBool(value) : eqLoose(v, value);
    case "ne": return list ? !list.some((x) => eqLoose(x, value)) : col.type === "checkbox" ? v !== parseBool(value) : !eqLoose(v, value);
    case "contains": return list ? list.some((x) => text(x).includes(needle)) : text(v).includes(needle);
    case "not_contains": return list ? !list.some((x) => text(x).includes(needle)) : !text(v).includes(needle);
    case "in": {
      const vals = splitList(value);
      return list ? list.some((x) => vals.some((y) => eqLoose(x, y))) : vals.some((y) => eqLoose(v, y));
    }
    case "gt": case "gte": case "lt": case "lte": {
      if (blank(v)) return false;
      const target: Val = typeof v === "number" ? (parseNumber(value) ?? (value as Val)) : (value as Val);
      const d = compareVals(list ? (list[0] ?? null) : v, target);
      return op === "gt" ? d > 0 : op === "gte" ? d >= 0 : op === "lt" ? d < 0 : d <= 0;
    }
  }
  return true;
}

// MARK: 汇总

export type AggFn = "count" | "sum" | "avg" | "min" | "max" | "count_distinct" | "count_empty" | "count_filled";
export const AGG_FNS: AggFn[] = ["count", "sum", "avg", "min", "max", "count_distinct", "count_empty", "count_filled"];

export function aggregate(fn: AggFn, vals: Val[]): Val {
  const flatVals = vals.flatMap((v) => (Array.isArray(v) ? v : [v]));
  switch (fn) {
    case "count": return vals.length;
    case "count_empty": return vals.filter(blank).length;
    case "count_filled": return vals.filter((v) => !blank(v)).length;
    case "count_distinct": return new Set(flatVals.filter((v) => !blank(v)).map((v) => toText(v).toLowerCase())).size;
    case "sum": case "avg": {
      const ns = flatVals.map((v) => (typeof v === "number" ? v : parseNumber(isErr(v) ? null : v))).filter((n): n is number => n !== null);
      const s = ns.reduce((a, b) => a + b, 0);
      return fn === "sum" ? s : ns.length ? s / ns.length : null;
    }
    case "min": case "max": {
      const xs = flatVals.filter((v) => !blank(v));
      if (!xs.length) return null;
      return xs.reduce((a, b) => ((compareVals(a, b) < 0) === (fn === "min") ? a : b));
    }
  }
}
