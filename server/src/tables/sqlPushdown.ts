import { findColumn, parseBool, parseNumber, resolveFilterValue, splitList } from "./engine";
import { isDate } from "./formula";
import type { Column, FilterGroup, TableMeta, TableRow, ViewFilter, ViewSort } from "./types";

const SAFE_COL_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_DO_PARAMS = 100;
const FTS_BATCH_LIMIT = 2000;
// Match JS String.prototype.trim() for common ASCII + NBSP + CJK full-width space
const SQL_TRIM_CHARS = "' ' || char(9, 10, 13, 160, 12288)";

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

function hasNonAsciiCased(s: string): boolean {
  const na = s.replace(/[\x00-\x7f]+/g, "");
  return na.length > 0 && na.toLowerCase() !== na.toUpperCase();
}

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

/// 每次调用最多同步 1 批（2,000 行）脏队列到 tbl_rows_fts（优先按目标表同步）；若目标表仍有积压则返回 false，让本次检索回退到权威行扫描
export function syncTableFts(sql: SqlStorage, tableId?: string, batchLimit = FTS_BATCH_LIMIT): boolean {
  if (!initTableFts(sql)) return false;

  // 自愈检测：若 .dump/VACUUM 重排了 rowid 导致最大 rowid 倒退，清空索引并分批重建
  try {
    const storedMax = Number(sql.exec<{ v: string }>("SELECT v FROM tbl_meta WHERE k = 'fts_max_rowid'").toArray()[0]?.v ?? 0);
    const curMax = sql.exec<{ m: number | null }>("SELECT MAX(rowid) AS m FROM tbl_rows").toArray()[0]?.m ?? 0;
    if (storedMax > 0 && curMax > 0 && curMax < storedMax) {
      sql.exec("DELETE FROM tbl_rows_fts");
      sql.exec("DELETE FROM tbl_rows_fts_pending");
      sql.exec("INSERT INTO tbl_rows_fts_pending(id) SELECT rowid FROM tbl_rows WHERE deleted = 0 ON CONFLICT(id) DO NOTHING");
      sql.exec("INSERT OR REPLACE INTO tbl_meta(k, v) VALUES ('fts_max_rowid', '0')");
    }
  } catch {}

  const dirty = tableId
    ? sql.exec<{ rid: number; table_id: string; data: string; deleted: number }>(
        `SELECT p.id AS rid, r.table_id, r.data, r.deleted
         FROM tbl_rows_fts_pending p
         JOIN tbl_rows r ON r.rowid = p.id
         WHERE r.table_id = ?
         LIMIT ?`,
        tableId,
        batchLimit,
      ).toArray()
    : sql.exec<{ rid: number; table_id: string; data: string; deleted: number }>(
        `SELECT p.id AS rid, r.table_id, r.data, r.deleted
         FROM tbl_rows_fts_pending p
         LEFT JOIN tbl_rows r ON r.rowid = p.id
         LIMIT ?`,
        batchLimit,
      ).toArray();
  if (dirty.length) {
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
  }
  const rem = tableId
    ? sql.exec<{ n: number }>(
        `SELECT COUNT(*) AS n
         FROM tbl_rows_fts_pending p
         JOIN tbl_rows r ON r.rowid = p.id
         WHERE r.table_id = ?`,
        tableId,
      ).toArray()[0]?.n ?? 0
    : sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tbl_rows_fts_pending").toArray()[0]?.n ?? 0;
  if (rem > 0) return false;
  if (!tableId) {
    try {
      const curMax = sql.exec<{ m: number | null }>("SELECT MAX(rowid) AS m FROM tbl_rows").toArray()[0]?.m ?? 0;
      sql.exec("INSERT OR REPLACE INTO tbl_meta(k, v) VALUES ('fts_max_rowid', ?)", String(curMax));
    } catch {}
  }
  return true;
}

function colExpr(col: Column): string | null {
  if (!PUSHDOWN_TYPES.has(col.type) || !SAFE_COL_ID.test(col.id)) return null;
  return `json_extract(r.data, '$.${col.id}')`;
}

function compileFilter(
  sql: SqlStorage,
  t: TableMeta,
  f: ViewFilter,
  today: string,
  params: unknown[],
  flags: { needCaseFoldCheck: boolean; needTrimCheck: boolean },
): string | null {
  const col = findColumn(t, f.column);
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
    const emptyVal = val === null || val === undefined || (typeof val === "string" && val.trim() === "");
    if (f.op === "eq") {
      if (emptyVal) return `(${expr} IS NULL OR ${expr} = '')`;
      const n = parseNumber(val);
      if (n === null) return "0=1";
      params.push(n);
      return `(${numGuard} AND ABS(${expr} - ?) < 1e-9)`;
    }
    if (f.op === "ne") {
      if (emptyVal) return `(${expr} IS NOT NULL AND ${expr} != '')`;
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
      const rawItems = splitList(val);
      if (!rawItems.length) return "0=1";
      const ns = rawItems.map(parseNumber);
      if (ns.some((x) => x === null)) return null;
      const nums = ns as number[];
      params.push(JSON.stringify(nums));
      return `(${numGuard} AND EXISTS (SELECT 1 FROM json_each(?) j WHERE ABS(${expr} - CAST(j.value AS REAL)) < 1e-9))`;
    }
    return null;
  }

  if (col.type === "date") {
    const str = String(val ?? "").trim();
    if (hasNonAsciiCased(str)) return null;
    if (f.op === "eq" || f.op === "ne") {
      if (!isDate(str as unknown)) {
        flags.needCaseFoldCheck = true;
        flags.needTrimCheck = true;
        params.push(str.toLowerCase());
        return f.op === "eq"
          ? `(LOWER(TRIM(COALESCE(CAST(${expr} AS TEXT), ''), ${SQL_TRIM_CHARS})) = ?)`
          : `(LOWER(TRIM(COALESCE(CAST(${expr} AS TEXT), ''), ${SQL_TRIM_CHARS})) != ?)`;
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
      flags.needCaseFoldCheck = true;
      params.push(str.toLowerCase());
      return f.op === "contains"
        ? `(INSTR(LOWER(COALESCE(CAST(${expr} AS TEXT), '')), ?) > 0)`
        : `(INSTR(LOWER(COALESCE(CAST(${expr} AS TEXT), '')), ?) = 0)`;
    }
    return null;
  }

  // Scalar text-like columns (text, select, url, email, phone, auto_number)
  const txt = `LOWER(TRIM(COALESCE(CAST(${expr} AS TEXT), ''), ${SQL_TRIM_CHARS}))`;
  const rawLower = `LOWER(COALESCE(CAST(${expr} AS TEXT), ''))`;
  if (f.op === "eq" || f.op === "ne") {
    const s = String(val ?? "").trim();
    // Unicode case folding or date-prefix matching in text columns falls back to Engine
    if (hasNonAsciiCased(s) || isDate(s as unknown)) return null;
    flags.needCaseFoldCheck = true;
    flags.needTrimCheck = true;
    params.push(s.toLowerCase());
    return f.op === "eq" ? `(${txt} = ?)` : `(${txt} != ?)`;
  }
  if (f.op === "contains" || f.op === "not_contains") {
    const s = String(val ?? "");
    if (hasNonAsciiCased(s)) return null;
    flags.needCaseFoldCheck = true;
    params.push(s.toLowerCase());
    return f.op === "contains"
      ? `(INSTR(${rawLower}, ?) > 0)`
      : `(INSTR(${rawLower}, ?) = 0)`;
  }
  if (f.op === "in") {
    const rawItems = splitList(val);
    if (!rawItems.length) return "0=1";
    const vals: string[] = [];
    for (const item of rawItems) {
      const s = item.trim();
      if (hasNonAsciiCased(s) || isDate(s as unknown)) return null;
      vals.push(s.toLowerCase());
    }
    flags.needCaseFoldCheck = true;
    flags.needTrimCheck = true;
    params.push(JSON.stringify(vals));
    return `(${txt} IN (SELECT value FROM json_each(?)))`;
  }
  if (f.op === "gt" || f.op === "gte" || f.op === "lt" || f.op === "lte") {
    const target = String(val ?? "");
    if (hasNonAsciiCased(target)) return null;
    const lower = target.toLowerCase();
    // Avoid diverging from Engine.compareVals when comparing numeric strings vs text
    if (lower !== "" && !isNaN(Number(lower))) return null;
    // Stored non-ASCII cased characters fold differently in SQLite LOWER() vs JS toLowerCase()
    const nonAscii = sql.exec<{ x: number }>(
      `SELECT 1 AS x FROM tbl_rows r WHERE r.table_id = ? AND r.deleted = 0 AND ${expr} IS NOT NULL AND LENGTH(CAST(${expr} AS BLOB)) != LENGTH(CAST(${expr} AS TEXT)) LIMIT 1`,
      t.id,
    ).toArray();
    if (nonAscii.length) return null;
    const opSql = f.op === "gt" ? ">" : f.op === "gte" ? ">=" : f.op === "lt" ? "<" : "<=";
    params.push(lower);
    return `(${expr} IS NOT NULL AND ${expr} != '' AND ${rawLower} ${opSql} ?)`;
  }
  return null;
}

/// 检查表内是否存在会被 JS toLowerCase() 折叠到 ASCII 的 Unicode 字符（U+212A K→k、U+0130 İ→i̇），或特殊 Unicode 空白符
function hasStoredUnicodeDivergence(sql: SqlStorage, tableId: string, checkTrim: boolean): boolean {
  const cond = checkTrim
    ? "(INSTR(data, char(8490)) > 0 OR INSTR(data, char(304)) > 0 OR data GLOB '*[' || char(8192) || '-' || char(8202) || char(8232) || char(8233) || char(8239) || char(8287) || char(65279) || ']*')"
    : "(INSTR(data, char(8490)) > 0 OR INSTR(data, char(304)) > 0)";
  return sql.exec<{ x: number }>(
    `SELECT 1 AS x FROM tbl_rows WHERE table_id = ? AND deleted = 0 AND ${cond} LIMIT 1`,
    tableId,
  ).toArray().length > 0;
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

/// 尝试把纯存储列的筛选/搜索/排序/分页下推到 SQLite 执行；若涉及公式、关联、汇总、超参数预算或 Unicode 大小写差异，返回 null 回退到 Engine.select
export function trySqlPushdown(
  sql: SqlStorage,
  t: TableMeta,
  q: SqlPushdownQuery,
  parseRow: (r: RowDBLike) => TableRow,
): { total: number; rows: TableRow[] } | null {
  const where: string[] = ["r.table_id = ?", "r.deleted = 0"];
  const params: unknown[] = [t.id];
  const flags = { needCaseFoldCheck: false, needTrimCheck: false };

  // 1. Filters & filterGroups (use findColumn for case-insensitive / trimmed name lookup matching Engine.select)
  const fs = (q.filters ?? []).filter((f) => !!findColumn(t, f.column));
  const gs = (q.filterGroups ?? [])
    .map((g) => ({
      match: g.match === "any" ? ("any" as const) : ("all" as const),
      filters: (g.filters ?? []).filter((f) => !!findColumn(t, f.column)),
    }))
    .filter((g) => g.filters.length > 0);

  if (fs.length || gs.length) {
    const topClauses: string[] = [];
    for (const f of fs) {
      const c = compileFilter(sql, t, f, q.today, params, flags);
      if (!c) return null;
      topClauses.push(c);
    }
    for (const g of gs) {
      const sub: string[] = [];
      for (const f of g.filters) {
        const c = compileFilter(sql, t, f, q.today, params, flags);
        if (!c) return null;
        sub.push(c);
      }
      topClauses.push(`(${sub.join(g.match === "any" ? " OR " : " AND ")})`);
    }
    where.push(`(${topClauses.join(q.match === "any" ? " OR " : " AND ")})`);
  }

  // 2. Search (only push down if every column in table is simple scalar text/date/select/url/email/phone/auto_number)
  const searchRaw = q.search?.trim() ?? "";
  if (searchRaw) {
    if (hasNonAsciiCased(searchRaw)) return null;
    flags.needCaseFoldCheck = true;
    const search = searchRaw.toLowerCase();
    const searchCols = t.columns.filter((c) =>
      ["text", "date", "select", "url", "email", "phone", "auto_number"].includes(c.type) && SAFE_COL_ID.test(c.id),
    );
    if (searchCols.length !== t.columns.length) return null;
    const words = search.split(/\s+/).filter(Boolean);
    const ftsWords = words.filter((w) => [...w].length >= 3);
    if (ftsWords.length) {
      // If FTS has backlog > 1 batch for this table, sync 1 batch and fall back to Engine for this request
      if (!syncTableFts(sql, t.id)) return null;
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

  if (flags.needCaseFoldCheck && hasStoredUnicodeDivergence(sql, t.id, flags.needTrimCheck)) {
    return null;
  }

  // 3. Sorts (blanks always last for non-checkbox; checkbox never blank, false < true matching Engine.select)
  const orderParts: string[] = [];
  for (const s of q.sorts ?? []) {
    const col = findColumn(t, s.column);
    if (!col) continue;
    const expr = colExpr(col);
    if (!expr) return null;
    const dir = s.desc ? "DESC" : "ASC";
    if (col.type === "checkbox") {
      orderParts.push(`CASE WHEN ${expr} = 1 THEN 1 ELSE 0 END ${dir}`);
    } else if (NUMERIC_TYPES.has(col.type)) {
      orderParts.push(`CASE WHEN ${expr} IS NULL OR ${expr} = '' THEN 1 ELSE 0 END ASC`);
      orderParts.push(`CAST(${expr} AS REAL) ${dir}`);
    } else if (col.type === "date") {
      orderParts.push(`CASE WHEN ${expr} IS NULL OR ${expr} = '' THEN 1 ELSE 0 END ASC`);
      orderParts.push(`CAST(${expr} AS TEXT) ${dir}`);
    } else {
      // If sort column contains any non-ASCII UTF-8 bytes, SQLite LOWER() diverges from JS compareVals on cased Unicode
      const nonAscii = sql.exec<{ x: number }>(
        `SELECT 1 AS x FROM tbl_rows r WHERE r.table_id = ? AND r.deleted = 0 AND ${expr} IS NOT NULL AND LENGTH(CAST(${expr} AS BLOB)) != LENGTH(CAST(${expr} AS TEXT)) LIMIT 1`,
        t.id,
      ).toArray();
      if (nonAscii.length) return null;
      orderParts.push(`CASE WHEN ${expr} IS NULL OR ${expr} = '' THEN 1 ELSE 0 END ASC`);
      orderParts.push(`LOWER(CAST(${expr} AS TEXT)) ${dir}`);
    }
  }
  orderParts.push("r.ord ASC", "r.created ASC");

  // 4. Budget check including LIMIT and OFFSET bound parameters (Cloudflare DO SQLite limit = 100)
  if (params.length + 2 > MAX_DO_PARAMS) return null;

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
