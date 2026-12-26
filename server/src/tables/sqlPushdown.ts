import { parseBool, parseNumber, resolveFilterValue, splitList } from "./engine";
import { isDate } from "./formula";
import type { Column, FilterGroup, TableMeta, TableRow, ViewFilter, ViewSort } from "./types";

const SAFE_COL_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;

const PUSHDOWN_TYPES = new Set<Column["type"]>([
  "text",
  "number",
  "date",
  "select",
  "checkbox",
  "url",
  "email",
  "phone",
  "rating",
  "progress",
  "auto_number",
]);

const NUMERIC_TYPES = new Set<Column["type"]>(["number", "rating", "progress"]);

const ftsState = new WeakMap<SqlStorage, boolean>();

/// 尝试初始化表级 FTS5 trigram 索引（由 SQLite 触发器自动追踪 tbl_rows 变更，含同步副本写入）
export function initTableFts(sql: SqlStorage): boolean {
  const cached = ftsState.get(sql);
  if (cached !== undefined) return cached;
  try {
    sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS tbl_rows_fts USING fts5(
      body,
      tokenize='trigram',
      content='',
      contentless_delete=1
    )`);
  } catch (err) {
    if (!/no such module|unrecognized option|no such tokenizer/i.test(String(err))) throw err;
    ftsState.set(sql, false);
    return false;
  }
  sql.exec(`
    CREATE TABLE IF NOT EXISTS tbl_rows_fts_pending (id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS tbl_rows_fts_state (version INTEGER PRIMARY KEY);
    DROP TRIGGER IF EXISTS tbl_rows_fts_ai;
    DROP TRIGGER IF EXISTS tbl_rows_fts_au;
    CREATE TRIGGER tbl_rows_fts_ai AFTER INSERT ON tbl_rows BEGIN
      INSERT INTO tbl_rows_fts_pending(id) VALUES (NEW.rowid) ON CONFLICT(id) DO NOTHING;
    END;
    CREATE TRIGGER tbl_rows_fts_au AFTER UPDATE OF data, deleted ON tbl_rows BEGIN
      INSERT INTO tbl_rows_fts_pending(id) VALUES (NEW.rowid) ON CONFLICT(id) DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS tbl_rows_fts_ad AFTER DELETE ON tbl_rows BEGIN
      DELETE FROM tbl_rows_fts WHERE rowid = OLD.rowid;
      DELETE FROM tbl_rows_fts_pending WHERE id = OLD.rowid;
    END;
  `);
  if (!sql.exec("SELECT 1 FROM tbl_rows_fts_state WHERE version = 1").toArray().length) {
    sql.exec("INSERT INTO tbl_rows_fts_pending(id) SELECT rowid FROM tbl_rows WHERE deleted = 0 ON CONFLICT(id) DO NOTHING");
    sql.exec("INSERT INTO tbl_rows_fts_state VALUES (1)");
  }
  ftsState.set(sql, true);
  return true;
}

/// 将脏队列中的行批量同步到 tbl_rows_fts（仅索引单元格值，不索引 JSON 键名）
export function syncTableFts(sql: SqlStorage): boolean {
  if (!initTableFts(sql)) return false;
  const dirty = sql.exec<{ rid: number; table_id: string; data: string; deleted: number }>(
    `SELECT p.id AS rid, r.table_id, r.data, r.deleted
     FROM tbl_rows_fts_pending p
     LEFT JOIN tbl_rows r ON r.rowid = p.id
     LIMIT 2000`,
  ).toArray();
  if (!dirty.length) return true;
  for (const row of dirty) {
    sql.exec("DELETE FROM tbl_rows_fts WHERE rowid = ?", row.rid);
    if (row.table_id && row.deleted === 0) {
      let body = "";
      try {
        const obj = JSON.parse(row.data) as Record<string, unknown>;
        const parts: string[] = [];
        for (const v of Object.values(obj)) {
          if (v === null || v === undefined || v === "") continue;
          if (Array.isArray(v)) parts.push(v.map((x) => String(x)).join(" "));
          else if (typeof v === "boolean") parts.push(v ? "true" : "");
          else parts.push(String(v));
        }
        body = parts.join(" ");
      } catch {}
      if (body) {
        sql.exec("INSERT INTO tbl_rows_fts(rowid, body) VALUES (?, ?)", row.rid, body);
      }
    }
    sql.exec("DELETE FROM tbl_rows_fts_pending WHERE id = ?", row.rid);
  }
  // If more pending rows remain, flush recursively in batches
  const rem = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tbl_rows_fts_pending").toArray()[0]?.n ?? 0;
  if (rem > 0) return syncTableFts(sql);
  return true;
}

function colExpr(col: Column): string | null {
  if (!PUSHDOWN_TYPES.has(col.type) || !SAFE_COL_ID.test(col.id)) return null;
  return `json_extract(r.data, '$.${col.id}')`;
}

function compileFilter(t: TableMeta, f: ViewFilter, today: string, params: unknown[]): string | null {
  const col = t.columns.find((c) => c.id === f.column || c.name === f.column);
  if (!col) return "1=1";
  const expr = colExpr(col);
  if (!expr) return null;
  const val = resolveFilterValue(f.value, today);

  if (f.op === "empty") {
    return col.type === "checkbox"
      ? `(${expr} IS NULL OR ${expr} = 0 OR ${expr} = '')`
      : `(${expr} IS NULL OR ${expr} = '')`;
  }
  if (f.op === "not_empty") {
    return col.type === "checkbox"
      ? `(${expr} = 1)`
      : `(${expr} IS NOT NULL AND ${expr} != '')`;
  }

  if (col.type === "checkbox") {
    const b = parseBool(val);
    if (f.op === "eq") return b ? `(${expr} = 1)` : `(${expr} IS NULL OR ${expr} = 0)`;
    if (f.op === "ne") return b ? `(${expr} IS NULL OR ${expr} = 0)` : `(${expr} = 1)`;
    return null;
  }

  if (NUMERIC_TYPES.has(col.type)) {
    const numGuard = `(${expr} IS NOT NULL AND typeof(${expr}) IN ('integer','real'))`;
    if (f.op === "eq") {
      const n = parseNumber(val);
      if (n === null) return "0=1";
      params.push(n);
      return `(${numGuard} AND ABS(${expr} - ?) < 1e-9)`;
    }
    if (f.op === "ne") {
      const n = parseNumber(val);
      if (n === null) return "1=1";
      params.push(n);
      return `(NOT (${numGuard} AND ABS(${expr} - ?) < 1e-9))`;
    }
    if (f.op === "gt" || f.op === "gte" || f.op === "lt" || f.op === "lte") {
      const n = parseNumber(val);
      if (n === null) return null;
      const opSql = f.op === "gt" ? ">" : f.op === "gte" ? ">=" : f.op === "lt" ? "<" : "<=";
      params.push(n);
      return `(${numGuard} AND ${expr} ${opSql} ?)`;
    }
    if (f.op === "in") {
      const ns = splitList(val).map(parseNumber).filter((x): x is number => x !== null);
      if (!ns.length) return "0=1";
      const parts = ns.map((n) => { params.push(n); return `ABS(${expr} - ?) < 1e-9`; });
      return `(${numGuard} AND (${parts.join(" OR ")}))`;
    }
    return null;
  }

  if (col.type === "date") {
    const str = String(val ?? "").trim();
    if (f.op === "eq" || f.op === "ne") {
      if (!isDate(str as unknown)) {
        params.push(str.toLowerCase());
        return f.op === "eq"
          ? `(LOWER(TRIM(COALESCE(CAST(${expr} AS TEXT), ''))) = ?)`
          : `(LOWER(TRIM(COALESCE(CAST(${expr} AS TEXT), ''))) != ?)`;
      }
      params.push(str, str.length, str);
      const eq = `(${expr} IS NOT NULL AND (${expr} = ? OR substr(CAST(${expr} AS TEXT), 1, ?) = ?))`;
      return f.op === "eq" ? eq : `(NOT ${eq})`;
    }
    if (f.op === "gt" || f.op === "gte" || f.op === "lt" || f.op === "lte") {
      if (!str) return null;
      const opSql = f.op === "gt" ? ">" : f.op === "gte" ? ">=" : f.op === "lt" ? "<" : "<=";
      params.push(str);
      return `(${expr} IS NOT NULL AND ${expr} != '' AND CAST(${expr} AS TEXT) ${opSql} ?)`;
    }
    if (f.op === "contains" || f.op === "not_contains") {
      params.push(str.toLowerCase());
      return f.op === "contains"
        ? `(INSTR(LOWER(COALESCE(CAST(${expr} AS TEXT), '')), ?) > 0)`
        : `(INSTR(LOWER(COALESCE(CAST(${expr} AS TEXT), '')), ?) = 0)`;
    }
    return null;
  }

  // Scalar text-like columns (text, select, url, email, phone, auto_number)
  const txt = `LOWER(TRIM(COALESCE(CAST(${expr} AS TEXT), '')))`;
  const rawLower = `LOWER(COALESCE(CAST(${expr} AS TEXT), ''))`;
  if (f.op === "eq") {
    params.push(String(val ?? "").trim().toLowerCase());
    return `(${txt} = ?)`;
  }
  if (f.op === "ne") {
    params.push(String(val ?? "").trim().toLowerCase());
    return `(${txt} != ?)`;
  }
  if (f.op === "contains") {
    params.push(String(val ?? "").toLowerCase());
    return `(INSTR(${rawLower}, ?) > 0)`;
  }
  if (f.op === "not_contains") {
    params.push(String(val ?? "").toLowerCase());
    return `(INSTR(${rawLower}, ?) = 0)`;
  }
  if (f.op === "in") {
    const vals = splitList(val).map((x) => x.trim().toLowerCase());
    if (!vals.length) return "0=1";
    params.push(...vals);
    return `(${txt} IN (${vals.map(() => "?").join(",")}))`;
  }
  if (f.op === "gt" || f.op === "gte" || f.op === "lt" || f.op === "lte") {
    const target = String(val ?? "").toLowerCase();
    // Avoid diverging from Engine.compareVals when comparing numeric strings vs text
    if (target !== "" && !isNaN(Number(target))) return null;
    const opSql = f.op === "gt" ? ">" : f.op === "gte" ? ">=" : f.op === "lt" ? "<" : "<=";
    params.push(target);
    return `(${expr} IS NOT NULL AND ${expr} != '' AND ${rawLower} ${opSql} ?)`;
  }
  return null;
}

export interface SqlPushdownQuery {
  filters?: ViewFilter[];
  filterGroups?: FilterGroup[];
  match?: "all" | "any";
  sorts?: ViewSort[];
  search?: string;
  offset: number;
  limit: number;
  today: string;
}

export type RowDBLike = {
  id: string;
  table_id: string;
  ord: number;
  data: string;
  rev: number;
  seq: number;
  created: number;
  mtime: number;
};

/// 尝试把纯存储列的筛选/搜索/排序/分页下推到 SQLite 执行；若涉及公式、关联、汇总或特殊语义，返回 null 回退到 Engine.select
export function trySqlPushdown(
  sql: SqlStorage,
  t: TableMeta,
  q: SqlPushdownQuery,
  parseRow: (r: RowDBLike) => TableRow,
): { total: number; rows: TableRow[] } | null {
  const where: string[] = ["r.table_id = ?", "r.deleted = 0"];
  const params: unknown[] = [t.id];

  // 1. Filters & filterGroups
  const fs = (q.filters ?? []).filter((f) => t.columns.some((c) => c.id === f.column || c.name === f.column));
  const gs = (q.filterGroups ?? [])
    .map((g) => ({
      match: g.match === "any" ? ("any" as const) : ("all" as const),
      filters: (g.filters ?? []).filter((f) => t.columns.some((c) => c.id === f.column || c.name === f.column)),
    }))
    .filter((g) => g.filters.length > 0);

  if (fs.length || gs.length) {
    const topClauses: string[] = [];
    for (const f of fs) {
      const c = compileFilter(t, f, q.today, params);
      if (!c) return null;
      topClauses.push(c);
    }
    for (const g of gs) {
      const sub: string[] = [];
      for (const f of g.filters) {
        const c = compileFilter(t, f, q.today, params);
        if (!c) return null;
        sub.push(c);
      }
      topClauses.push(`(${sub.join(g.match === "any" ? " OR " : " AND ")})`);
    }
    where.push(`(${topClauses.join(q.match === "any" ? " OR " : " AND ")})`);
  }

  // 2. Search (only push down if every column in table is simple scalar text/number/date/select/url/email/phone/auto_number without custom formatting)
  const search = q.search?.trim().toLowerCase();
  if (search) {
    // Only push down search when all columns are simple stored scalar text/date/select/url/email/phone/auto_number
    // (formatted numbers, checkboxes, formulas, lookups, rollups, relations, attachments display differently so fall back to Engine.select)
    const searchCols = t.columns.filter((c) =>
      ["text", "date", "select", "url", "email", "phone", "auto_number"].includes(c.type) && SAFE_COL_ID.test(c.id),
    );
    if (searchCols.length !== t.columns.length) return null;
    const words = search.split(/\s+/).filter(Boolean);
    const ftsWords = words.filter((w) => [...w].length >= 3);
    if (ftsWords.length && syncTableFts(sql)) {
      const matchExpr = ftsWords.map((w) => `"${w.replace(/"/g, '""')}"`).join(" AND ");
      where.push("r.rowid IN (SELECT rowid FROM tbl_rows_fts WHERE tbl_rows_fts MATCH ?)");
      params.push(matchExpr);
    }
    if (searchCols.length) {
      const concatExpr = searchCols.map((c) => `COALESCE(CAST(json_extract(r.data, '$.${c.id}') AS TEXT), '')`).join(" || ' ' || ");
      for (const w of words) {
        where.push(`INSTR(LOWER(${concatExpr}), ?) > 0`);
        params.push(w);
      }
    } else {
      where.push("0=1");
    }
  }

  // 3. Sorts (blanks always last, matching Engine.select)
  const orderParts: string[] = [];
  for (const s of q.sorts ?? []) {
    const col = t.columns.find((c) => c.id === s.column || c.name === s.column);
    if (!col) continue;
    const expr = colExpr(col);
    if (!expr) return null;
    const dir = s.desc ? "DESC" : "ASC";
    orderParts.push(`CASE WHEN ${expr} IS NULL OR ${expr} = '' THEN 1 ELSE 0 END ASC`);
    if (NUMERIC_TYPES.has(col.type)) {
      orderParts.push(`CAST(${expr} AS REAL) ${dir}`);
    } else if (col.type === "checkbox") {
      orderParts.push(`CASE WHEN ${expr} = 1 THEN 1 ELSE 0 END ${dir}`);
    } else {
      orderParts.push(`LOWER(CAST(${expr} AS TEXT)) ${dir}`);
    }
  }
  orderParts.push("r.ord ASC", "r.created ASC");

  const whereSql = where.join(" AND ");
  const total = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tbl_rows r WHERE ${whereSql}`, ...params).toArray()[0]?.n ?? 0;
  const rows = total === 0
    ? []
    : sql.exec<RowDBLike>(
        `SELECT r.* FROM tbl_rows r WHERE ${whereSql} ORDER BY ${orderParts.join(", ")} LIMIT ? OFFSET ?`,
        ...params, q.limit, q.offset,
      ).toArray().map(parseRow);
  return { total, rows };
}
