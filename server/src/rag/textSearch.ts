// Substring-safe contentless FTS5 index for personal & enterprise UI search.
// Derived only: authoritative text stays in notes / space_versions. Every
// mutation marks *_fts_pending via SQLite triggers; callers verify exact
// substring matches on returned rowids and fall back cleanly when FTS5 is
// unavailable (e.g. browser sql.js) or backfill is incomplete.

export type TextSearchTarget = "notes" | "space_items";

const initialized = new WeakMap<SqlStorage, Map<TextSearchTarget, boolean>>();
const CJK_RUN = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g;
const CJK_TEST = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const WORD_RUN = /[\p{L}\p{N}]+/gu;
const MAX_QUERY_TOKENS = 24;
/// 单批拉取正文的最大估算字节数（按 UTF-16 双字节保守估算，留足分词与 V8 临时对象空间）
const BACKFILL_CHUNK_BYTES = 1 * 1024 * 1024;
const BACKFILL_CHUNK_ROWS = 32;
/// 单次前台回填默认最大累计估算字节数（避免一次前台搜索阻塞或超出 Workers 内存预算，余量留给后续请求/后台续跑）
const DEFAULT_BACKFILL_MAX_BYTES = 4 * 1024 * 1024;

function tableName(target: TextSearchTarget): string {
  return target === "notes" ? "notes_fts" : "space_search_fts";
}

function addNonCjkWordTokens(raw: string, out: Set<string>, queryOnly: boolean, max: number) {
  const segments = CJK_TEST.test(raw) ? raw.replace(CJK_RUN, " ").split(" ") : [raw];
  for (const seg of segments) {
    if (seg.length < 2) continue;
    const chars = Array.from(seg);
    if (chars.length < 2) continue;
    if (queryOnly) {
      if (chars.length === 2) {
        if (out.size < max) out.add("g" + chars[0] + chars[1]);
      } else {
        for (let i = 0; i < chars.length - 2 && out.size < max; i++) {
          out.add("t" + chars[i] + chars[i + 1] + chars[i + 2]);
        }
      }
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        out.add("g" + chars[i] + chars[i + 1]);
        if (i + 2 < chars.length) out.add("t" + chars[i] + chars[i + 1] + chars[i + 2]);
      }
    }
  }
}

function collectQueryTokens(word: string, max = MAX_QUERY_TOKENS): string[] {
  const s = word.toLowerCase();
  const out = new Set<string>();
  const add = (tok: string) => { if (out.size < max) out.add(tok); };

  for (const m of s.matchAll(CJK_RUN)) {
    const r = m[0];
    if (r.length === 1) {
      add("u" + r);
    } else {
      for (let i = 0; i < r.length - 1 && out.size < max; i++) add("b" + r[i] + r[i + 1]);
    }
  }
  for (const m of s.matchAll(WORD_RUN)) {
    addNonCjkWordTokens(m[0], out, true, max);
    if (out.size >= max) break;
  }
  return [...out];
}

/** Emits a superset token bag for exact case-insensitive substring queries. */
export function indexTokens(text: string): string {
  if (!text) return "";
  const s = text.toLowerCase();
  const out = new Set<string>();

  for (const m of s.matchAll(CJK_RUN)) {
    const r = m[0];
    for (let i = 0; i < r.length; i++) {
      out.add("u" + r[i]);
      if (i + 1 < r.length) out.add("b" + r[i] + r[i + 1]);
    }
  }
  // 仅在每个匹配的词元片段上剥离 CJK，避免对 900 KiB 含非文字填充的正文再做整串 replace 拷贝
  for (const m of s.matchAll(WORD_RUN)) {
    addNonCjkWordTokens(m[0], out, false, Number.MAX_SAFE_INTEGER);
  }
  return [...out].join(" ");
}

function quoteToken(tok: string): string {
  return '"' + tok + '"';
}

export interface TextSearchQuery {
  /** Matches all indexable words across head + body. */
  all: string;
  /** Matches all indexable words, with at least one indexable word in head. */
  headBoost: string;
  /** True when every query word produced at least one FTS5 token (no unindexable 1-char ASCII words). */
  allWordsIndexable: boolean;
}

/**
 * Builds FTS5 MATCH expressions guaranteed to be a superset of JS
 * `words.every(w => hay.toLowerCase().includes(w))`. Returns null when no
 * word yields any FTS5 token (e.g. single ASCII character or punctuation only).
 */
export function buildTextQuery(words: readonly string[]): TextSearchQuery | null {
  const perWord: string[][] = [];
  const allTokens = new Set<string>();
  for (const w of words) {
    const toks = collectQueryTokens(w);
    if (!toks.length) continue;
    perWord.push(toks);
    for (const t of toks) {
      if (allTokens.size < MAX_QUERY_TOKENS) allTokens.add(t);
    }
  }
  if (!allTokens.size) return null;
  const all = [...allTokens].map(quoteToken).join(" AND ");
  const headBranches = perWord.map((toks) => {
    const inner = toks.slice(0, MAX_QUERY_TOKENS).map(quoteToken).join(" AND ");
    return toks.length > 1 ? `head : (${inner})` : `head : ${inner}`;
  });
  const headPart = headBranches.length > 1 ? `(${headBranches.join(" OR ")})` : headBranches[0];
  const headBoost = perWord.length === 1 ? headPart : `${headPart} AND (${all})`;
  return { all, headBoost, allWordsIndexable: perWord.length === words.length };
}

export interface SqlPrefilter {
  clause: string;
  args: string[];
}

/**
 * 若单个已小写化的查询词可用 SQLite `instr(lower(...))` 构成 JS `toLowerCase().includes()` 的严格超集，
 * 返回对应 SQL 谓词与绑定参数；否则返回 null（交由 JS 全量复核）。
 *
 * 穷举 Unicode 0x00..0x10FFFF 证明：
 * 1. 非 ASCII 码点中仅 U+0130（İ -> "i\u0307"）与 U+212A（K -> "k"）会小写产生 ASCII 字符；
 * 2. 非 ASCII 码点中仅 U+0307（来自 İ）满足自身 `ch.toUpperCase() === ch` 却可由其它码点小写产生；
 * 3. 其余任意 > 0x7F 且 `ch.toUpperCase() === ch` 的字符（含全部 CJK 汉字/假名/谚文、数字、符号、emoji）
 *    均无其它码点小写后包含它。
 */
export function sqlSubstringSuperset(cols: readonly string[], lowerWord: string): SqlPrefilter | null {
  if (!lowerWord || !cols.length) return null;
  for (const ch of lowerWord) {
    const cp = ch.codePointAt(0)!;
    if (cp > 0x7f && ch.toUpperCase() !== ch) return null;
  }
  const needsI = lowerWord.includes("i") || lowerWord.includes("\u0307");
  const needsK = lowerWord.includes("k");
  const parts: string[] = [];
  const args: string[] = [];
  for (const col of cols) {
    parts.push(`instr(lower(${col}), ?) > 0`);
    args.push(lowerWord);
    if (needsI) parts.push(`instr(${col}, char(304)) > 0`);
    if (needsK) parts.push(`instr(${col}, char(8490)) > 0`);
  }
  return { clause: `(${parts.join(" OR ")})`, args };
}

/** 多词 AND（`words.every`）的 SQL 超集预筛：任意 SQL 安全子集以 AND 连接均构成严格超集。 */
export function sqlAllWordsPrefilter(cols: readonly string[], lowerWords: readonly string[]): SqlPrefilter | null {
  const clauses: string[] = [];
  const args: string[] = [];
  for (const w of lowerWords) {
    const f = sqlSubstringSuperset(cols, w);
    if (!f) continue;
    clauses.push(f.clause);
    args.push(...f.args);
  }
  return clauses.length ? { clause: `(${clauses.join(" AND ")})`, args } : null;
}

/** 多词 OR（`words.some`）的 SQL 超集预筛：仅当全部词均为 SQL 安全词时以 OR 连接。 */
export function sqlAnyWordPrefilter(cols: readonly string[], lowerWords: readonly string[]): SqlPrefilter | null {
  if (!lowerWords.length) return null;
  const clauses: string[] = [];
  const args: string[] = [];
  for (const w of lowerWords) {
    const f = sqlSubstringSuperset(cols, w);
    if (!f) return null;
    clauses.push(f.clause);
    args.push(...f.args);
  }
  return { clause: `(${clauses.join(" OR ")})`, args };
}

export interface TextSearchDiagnostics {
  syncErrors: number;
  backfillErrors: number;
  failedRows: number;
}

type DiagState = {
  syncErrors: number;
  backfillErrors: number;
  failedRows: Map<string, number>;
};

const diagnostics = new WeakMap<SqlStorage, DiagState>();
function getDiag(db: SqlStorage): DiagState {
  let d = diagnostics.get(db);
  if (!d) diagnostics.set(db, d = { syncErrors: 0, backfillErrors: 0, failedRows: new Map() });
  return d;
}

export function textSearchDiagnostics(db: SqlStorage): TextSearchDiagnostics {
  const d = getDiag(db);
  return { syncErrors: d.syncErrors, backfillErrors: d.backfillErrors, failedRows: d.failedRows.size };
}

function dropTextSearchTriggers(db: SqlStorage, target: TextSearchTarget): void {
  const fts = tableName(target);
  const names = target === "notes"
    ? [`${fts}_ins`, `${fts}_upd_live`, `${fts}_upd_gone`, `${fts}_del`]
    : [`${fts}_ins`, `${fts}_upd_live`, `${fts}_upd_gone`, `${fts}_del`, `${fts}_ver_ins`];
  for (const name of names) {
    try { db.exec(`DROP TRIGGER IF EXISTS ${name}`); } catch { /* 忽略清理错误 */ }
  }
}

export function initTextSearch(db: SqlStorage, target: TextSearchTarget): boolean {
  let flags = initialized.get(db);
  if (!flags) initialized.set(db, flags = new Map());
  if (flags.has(target)) return flags.get(target)!;

  const fts = tableName(target);
  const pending = fts + "_pending";
  const state = fts + "_state";
  const existed = !!db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", fts).toArray().length;
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${fts} USING fts5(
      head, body, tokenize='ascii', content='', contentless_delete=1, detail=column)`);
    // 探测 FTS5 模块在当前运行时是否真正可用：库文件若从带 FTS5 环境迁至无 FTS5 环境（如 sql.js），
    // CREATE IF NOT EXISTS 为空操作，但后续查询/触发器删除会报 no such module: fts5。
    db.exec(`SELECT 1 FROM ${fts} LIMIT 0`).toArray();
  } catch (error) {
    if (!/no such module|unrecognized option|no such tokenizer/i.test(String(error))) throw error;
    // 清理引用 FTS5 虚表的触发器，避免无 FTS5 环境下更新/删除权威记录失败
    dropTextSearchTriggers(db, target);
    // 触发器清掉后，这段时间的新建、修改不再进 pending。清掉状态行，
    // 库回到有 FTS5 的环境时按首次启用处理：重建触发器并把全部现存行重新排队。
    try { db.exec(`DELETE FROM ${state}`); } catch { /* 状态表还没建过 */ }
    flags.set(target, false);
    return false;
  }

  db.exec(`CREATE TABLE IF NOT EXISTS ${pending}(id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS ${state}(version INTEGER PRIMARY KEY);`);

  const hasStateV1 = !!db.exec(`SELECT 1 FROM ${state} WHERE version = 1`).toArray().length;
  const hasTriggerV2 = !!db.exec(`SELECT 1 FROM ${state} WHERE version = 2`).toArray().length;
  if (!hasTriggerV2) {
    // SQLite UPSERT (INSERT ... ON CONFLICT DO UPDATE) 会覆盖触发器内的 INSERT OR IGNORE，
    // 当该行仍在 *_fts_pending 中时再次保存会触发 UNIQUE constraint failed。
    // 升级触发器为 WHERE NOT EXISTS 写法（仅重建触发器，不触发已有索引重建）。
    dropTextSearchTriggers(db, target);
  }
  if (target === "notes") {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${fts}_ins AFTER INSERT ON notes
      WHEN NEW.deleted = 0 AND NEW.kind != 'dir' BEGIN
        INSERT INTO ${pending}(id) SELECT NEW.rowid WHERE NOT EXISTS (SELECT 1 FROM ${pending} WHERE id = NEW.rowid);
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_upd_live AFTER UPDATE OF path, title, content, deleted, kind ON notes
      WHEN NEW.deleted = 0 AND NEW.kind != 'dir' BEGIN
        INSERT INTO ${pending}(id) SELECT NEW.rowid WHERE NOT EXISTS (SELECT 1 FROM ${pending} WHERE id = NEW.rowid);
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_upd_gone AFTER UPDATE OF deleted, kind ON notes
      WHEN NEW.deleted != 0 OR NEW.kind = 'dir' BEGIN
        DELETE FROM ${fts} WHERE rowid = OLD.rowid;
        DELETE FROM ${pending} WHERE id = OLD.rowid;
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_del AFTER DELETE ON notes BEGIN
        DELETE FROM ${fts} WHERE rowid = OLD.rowid;
        DELETE FROM ${pending} WHERE id = OLD.rowid;
      END;`);
    if (!existed || !hasStateV1) {
      db.exec(`INSERT OR IGNORE INTO ${pending} SELECT rowid FROM notes WHERE deleted = 0 AND kind != 'dir'`);
      db.exec(`INSERT OR IGNORE INTO ${state} VALUES(1)`);
    }
  } else {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${fts}_ins AFTER INSERT ON space_items
      WHEN NEW.deleted = 0 BEGIN
        INSERT INTO ${pending}(id) SELECT NEW.rowid WHERE NOT EXISTS (SELECT 1 FROM ${pending} WHERE id = NEW.rowid);
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_upd_live AFTER UPDATE OF title, rev, deleted ON space_items
      WHEN NEW.deleted = 0 BEGIN
        INSERT INTO ${pending}(id) SELECT NEW.rowid WHERE NOT EXISTS (SELECT 1 FROM ${pending} WHERE id = NEW.rowid);
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_upd_gone AFTER UPDATE OF deleted ON space_items
      WHEN NEW.deleted != 0 BEGIN
        DELETE FROM ${fts} WHERE rowid = OLD.rowid;
        DELETE FROM ${pending} WHERE id = OLD.rowid;
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_del AFTER DELETE ON space_items BEGIN
        DELETE FROM ${fts} WHERE rowid = OLD.rowid;
        DELETE FROM ${pending} WHERE id = OLD.rowid;
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_ver_ins AFTER INSERT ON space_versions BEGIN
        INSERT INTO ${pending}(id) SELECT rowid FROM space_items
        WHERE id = NEW.item AND deleted = 0 AND NOT EXISTS (SELECT 1 FROM ${pending} WHERE id = space_items.rowid);
      END;`);
    if (!existed || !hasStateV1) {
      db.exec(`INSERT OR IGNORE INTO ${pending} SELECT rowid FROM space_items WHERE deleted = 0`);
      db.exec(`INSERT OR IGNORE INTO ${state} VALUES(1)`);
    }
  }
  if (!hasTriggerV2) {
    db.exec(`INSERT OR IGNORE INTO ${state} VALUES(2)`);
  }

  flags.set(target, true);
  return true;
}

export function indexTextRow(db: SqlStorage, target: TextSearchTarget, rowid: number, head: string, body: string): void {
  if (!initTextSearch(db, target)) return;
  const fts = tableName(target);
  const headToks = indexTokens(head);
  const bodyToks = indexTokens(body);
  if (headToks || bodyToks) {
    db.exec(`INSERT OR REPLACE INTO ${fts}(rowid, head, body) VALUES(?, ?, ?)`, rowid, headToks, bodyToks);
  } else {
    db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, rowid);
  }
  db.exec(`DELETE FROM ${fts}_pending WHERE id = ?`, rowid);
  getDiag(db).failedRows.delete(`${target}:${rowid}`);
}

export function syncNoteTextSearch(db: SqlStorage, noteId: string): void {
  try {
    if (!initTextSearch(db, "notes")) return;
    const row = db.exec<{ rowid: number; path: string; title: string; content: string | null; deleted: number; kind: string }>(
      "SELECT rowid, path, title, content, deleted, kind FROM notes WHERE id = ?",
      noteId,
    ).toArray()[0];
    if (!row) return;
    if (row.deleted || row.kind === "dir") {
      const fts = tableName("notes");
      db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, row.rowid);
      db.exec(`DELETE FROM ${fts}_pending WHERE id = ?`, row.rowid);
      getDiag(db).failedRows.delete(`notes:${row.rowid}`);
      return;
    }
    indexTextRow(db, "notes", row.rowid, `${row.path}\n${row.title}`, row.content ?? "");
  } catch (error) {
    getDiag(db).syncErrors++;
    console.error("[textSearch] syncNoteTextSearch failed", noteId, error);
    // 权威行已提交且由触发器记入 notes_fts_pending，搜索在回填成功前自动走精确回退。
  }
}

export function syncSpaceItemTextSearch(db: SqlStorage, itemId: string): void {
  try {
    if (!initTextSearch(db, "space_items")) return;
    const row = db.exec<{ rowid: number; title: string; text: string | null; deleted: number }>(
      `SELECT i.rowid AS rowid, i.title AS title, v.text AS text, i.deleted AS deleted
       FROM space_items i LEFT JOIN space_versions v ON v.item = i.id AND v.rev = i.rev
       WHERE i.id = ?`,
      itemId,
    ).toArray()[0];
    if (!row) return;
    if (row.deleted) {
      const fts = tableName("space_items");
      db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, row.rowid);
      db.exec(`DELETE FROM ${fts}_pending WHERE id = ?`, row.rowid);
      getDiag(db).failedRows.delete(`space_items:${row.rowid}`);
      return;
    }
    indexTextRow(db, "space_items", row.rowid, row.title, row.text ?? "");
  } catch (error) {
    getDiag(db).syncErrors++;
    console.error("[textSearch] syncSpaceItemTextSearch failed", itemId, error);
    // 权威行已提交且由触发器记入 space_search_fts_pending，搜索在回填成功前自动走精确回退。
  }
}

function isReady(db: SqlStorage, target: TextSearchTarget): boolean {
  const fts = tableName(target);
  return !db.exec(`SELECT 1 FROM ${fts}_pending LIMIT 1`).toArray().length;
}

/// 按保守 UTF-16 展开系数估算字符串内存；缺失或非法长度时按单批上限处理以强制逐篇拉取
function estimateTextBytes(chars: unknown): number {
  if (typeof chars !== "number" || !Number.isFinite(chars) || chars < 0) return BACKFILL_CHUNK_BYTES;
  // 混合中文/非 BMP 字符在 JS UTF-16 中按 2–4 字节展开；乘以 2 并保留基础开销，确保 900 KiB 笔记严格逐篇拉取
  return Math.max(256, Math.ceil(chars) * 2);
}

export type BackfillStatus = "ready" | "more" | "unsupported" | "error";

export function hasPendingTextSearch(db: SqlStorage, target: TextSearchTarget): boolean {
  try {
    if (!initTextSearch(db, target)) return false;
    return !isReady(db, target);
  } catch {
    return false;
  }
}

function fetchBackfillMeta(
  db: SqlStorage,
  target: TextSearchTarget,
  part: number[],
): { rowid: number; gone: boolean; chars: number | null }[] {
  const ph = part.map(() => "?").join(",");
  if (target === "notes") {
    return db
      .exec<{ rowid: number; deleted: number; kind: string; chars: number | null }>(
        `SELECT rowid, deleted, kind,
                length(coalesce(path,'')) + length(coalesce(title,'')) + length(coalesce(content,'')) AS chars
         FROM notes WHERE rowid IN (${ph})`,
        ...part,
      )
      .toArray()
      .map((m) => ({ rowid: m.rowid, gone: Boolean(m.deleted || m.kind === "dir"), chars: m.chars }));
  }
  return db
    .exec<{ rowid: number; deleted: number; chars: number | null }>(
      `SELECT i.rowid AS rowid, i.deleted AS deleted,
              length(coalesce(i.title,'')) + length(coalesce(v.text,'')) AS chars
       FROM space_items i LEFT JOIN space_versions v ON v.item = i.id AND v.rev = i.rev
       WHERE i.rowid IN (${ph})`,
      ...part,
    )
    .toArray()
    .map((m) => ({ rowid: m.rowid, gone: Boolean(m.deleted), chars: m.chars }));
}

function fetchBackfillRows(
  db: SqlStorage,
  target: TextSearchTarget,
  chunkIds: number[],
): { rowid: number; gone: boolean; head: string; body: string }[] {
  const ph = chunkIds.map(() => "?").join(",");
  if (target === "notes") {
    return db
      .exec<{ rowid: number; path: string; title: string; content: string | null; deleted: number; kind: string }>(
        `SELECT rowid, path, title, content, deleted, kind FROM notes WHERE rowid IN (${ph})`,
        ...chunkIds,
      )
      .toArray()
      .map((r) => ({
        rowid: r.rowid,
        gone: Boolean(r.deleted || r.kind === "dir"),
        head: `${r.path}\n${r.title}`,
        body: r.content ?? "",
      }));
  }
  return db
    .exec<{ rowid: number; title: string; text: string | null; deleted: number }>(
      `SELECT i.rowid AS rowid, i.title AS title, v.text AS text, i.deleted AS deleted
       FROM space_items i LEFT JOIN space_versions v ON v.item = i.id AND v.rev = i.rev
       WHERE i.rowid IN (${ph})`,
      ...chunkIds,
    )
    .toArray()
    .map((r) => ({
      rowid: r.rowid,
      gone: Boolean(r.deleted),
      head: r.title,
      body: r.text ?? "",
    }));
}

export function backfillTextSearchStatus(
  db: SqlStorage,
  target: TextSearchTarget,
  limit = 256,
  maxBytes = DEFAULT_BACKFILL_MAX_BYTES,
): BackfillStatus {
  const diag = getDiag(db);
  try {
    if (!initTextSearch(db, target)) return "unsupported";
    if (isReady(db, target)) return "ready";
    const fts = tableName(target);
    const pending = fts + "_pending";
    const knownFailed = [...diag.failedRows.keys()].filter((k) => k.startsWith(`${target}:`)).length;
    const fetchLimit = Math.min(limit + knownFailed, 1024);
    const rawIds = db.exec<{ id: number }>(`SELECT id FROM ${pending} ORDER BY id LIMIT ?`, fetchLimit).toArray().map((r) => r.id);
    if (!rawIds.length) return "ready";
    // 优先处理尚未失败过的健康行，防止单条坏行永远排在队首阻塞后续行
    const ids = knownFailed
      ? rawIds
          .sort((a, b) => (diag.failedRows.get(`${target}:${a}`) ?? 0) - (diag.failedRows.get(`${target}:${b}`) ?? 0) || a - b)
          .slice(0, limit)
      : rawIds.slice(0, limit);

    // 阶段 1：先只拉取 rowid / 删除标记 / SQLite 字符长度（不传任何正文给 JS），清理已删/不存在项并收集活跃项估算字节数
    const live: { rowid: number; estBytes: number }[] = [];
    const found = new Set<number>();
    let cleaned = 0;
    for (let i = 0; i < ids.length; i += 80) {
      const part = ids.slice(i, i + 80);
      for (const m of fetchBackfillMeta(db, target, part)) {
        found.add(m.rowid);
        if (m.gone) {
          db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, m.rowid);
          db.exec(`DELETE FROM ${pending} WHERE id = ?`, m.rowid);
          diag.failedRows.delete(`${target}:${m.rowid}`);
          cleaned++;
        } else {
          live.push({ rowid: m.rowid, estBytes: estimateTextBytes(m.chars) });
        }
      }
    }
    for (const id of ids) {
      if (!found.has(id)) {
        db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, id);
        db.exec(`DELETE FROM ${pending} WHERE id = ?`, id);
        diag.failedRows.delete(`${target}:${id}`);
        cleaned++;
      }
    }

    // 阶段 2：按单批 <= 1 MiB 且 <= 32 条、单次调用总工作量 <= maxBytes 分批拉取正文并逐行故障隔离
    let totalProcessedBytes = 0;
    let succeeded = cleaned;
    let failedInCall = 0;
    let loggedInCall = false;
    let idx = 0;
    while (idx < live.length) {
      if (totalProcessedBytes > 0 && totalProcessedBytes + live[idx].estBytes > maxBytes) break;
      const chunkIds: number[] = [];
      let chunkBytes = 0;
      while (idx < live.length && chunkIds.length < BACKFILL_CHUNK_ROWS) {
        const item = live[idx];
        if (chunkIds.length > 0 && chunkBytes + item.estBytes > BACKFILL_CHUNK_BYTES) break;
        if (totalProcessedBytes + chunkBytes > 0 && totalProcessedBytes + chunkBytes + item.estBytes > maxBytes) break;
        chunkIds.push(item.rowid);
        chunkBytes += item.estBytes;
        idx++;
      }
      if (!chunkIds.length) break;
      const rows = fetchBackfillRows(db, target, chunkIds);
      let consecutiveErrors = 0;
      for (const r of rows) {
        try {
          if (r.gone) {
            db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, r.rowid);
            db.exec(`DELETE FROM ${pending} WHERE id = ?`, r.rowid);
            diag.failedRows.delete(`${target}:${r.rowid}`);
          } else {
            indexTextRow(db, target, r.rowid, r.head, r.body);
          }
          succeeded++;
          consecutiveErrors = 0;
        } catch (error) {
          if (/no such table/i.test(String(error))) {
            initialized.get(db)?.delete(target);
            diag.backfillErrors++;
            console.error("[textSearch] backfill table missing", target, error);
            return "error";
          }
          failedInCall++;
          consecutiveErrors++;
          diag.backfillErrors++;
          const key = `${target}:${r.rowid}`;
          diag.failedRows.set(key, (diag.failedRows.get(key) ?? 0) + 1);
          if (!loggedInCall) {
            loggedInCall = true;
            console.error("[textSearch] backfill row failed", target, r.rowid, error);
          }
          // 连续多条失败且本轮零成功时多半是全局写入故障，提前停止本批交由外层退避重试
          if (succeeded === 0 && consecutiveErrors >= 3) return "error";
        }
      }
      totalProcessedBytes += chunkBytes;
    }
    if (isReady(db, target)) return "ready";
    return failedInCall > 0 && succeeded === 0 ? "error" : "more";
  } catch (error) {
    diag.backfillErrors++;
    if (/no such table/i.test(String(error))) initialized.get(db)?.delete(target);
    console.error("[textSearch] backfillTextSearchStatus failed", target, error);
    return "error";
  }
}

export function backfillTextSearch(
  db: SqlStorage,
  target: TextSearchTarget,
  limit = 256,
  maxBytes = DEFAULT_BACKFILL_MAX_BYTES,
): boolean {
  return backfillTextSearchStatus(db, target, limit, maxBytes) === "ready";
}

export function textSearchTable(target: TextSearchTarget): string {
  return tableName(target);
}
