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
  } catch (error) {
    if (!/no such module|unrecognized option|no such tokenizer/i.test(String(error))) throw error;
    flags.set(target, false);
    return false;
  }

  db.exec(`CREATE TABLE IF NOT EXISTS ${pending}(id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS ${state}(version INTEGER PRIMARY KEY);`);

  const hasState = !!db.exec(`SELECT 1 FROM ${state} WHERE version = 1`).toArray().length;
  if (target === "notes") {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${fts}_ins AFTER INSERT ON notes
      WHEN NEW.deleted = 0 AND NEW.kind != 'dir' BEGIN
        INSERT OR IGNORE INTO ${pending} VALUES(NEW.rowid);
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_upd_live AFTER UPDATE OF path, title, content, deleted, kind ON notes
      WHEN NEW.deleted = 0 AND NEW.kind != 'dir' BEGIN
        INSERT OR IGNORE INTO ${pending} VALUES(NEW.rowid);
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
    if (!existed || !hasState) {
      db.exec(`INSERT OR IGNORE INTO ${pending} SELECT rowid FROM notes WHERE deleted = 0 AND kind != 'dir'`);
      db.exec(`INSERT OR IGNORE INTO ${state} VALUES(1)`);
    }
  } else {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${fts}_ins AFTER INSERT ON space_items
      WHEN NEW.deleted = 0 BEGIN
        INSERT OR IGNORE INTO ${pending} VALUES(NEW.rowid);
      END;
      CREATE TRIGGER IF NOT EXISTS ${fts}_upd_live AFTER UPDATE OF title, rev, deleted ON space_items
      WHEN NEW.deleted = 0 BEGIN
        INSERT OR IGNORE INTO ${pending} VALUES(NEW.rowid);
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
        INSERT OR IGNORE INTO ${pending} SELECT rowid FROM space_items WHERE id = NEW.item AND deleted = 0;
      END;`);
    if (!existed || !hasState) {
      db.exec(`INSERT OR IGNORE INTO ${pending} SELECT rowid FROM space_items WHERE deleted = 0`);
      db.exec(`INSERT OR IGNORE INTO ${state} VALUES(1)`);
    }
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
      return;
    }
    indexTextRow(db, "notes", row.rowid, `${row.path}\n${row.title}`, row.content ?? "");
  } catch {
    // Authoritative row is already committed and trigger-queued in *_fts_pending;
    // search will fall back to exact scan until backfill succeeds.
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
      return;
    }
    indexTextRow(db, "space_items", row.rowid, row.title, row.text ?? "");
  } catch {
    // Authoritative row is already committed and trigger-queued in *_fts_pending;
    // search will fall back to exact scan until backfill succeeds.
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

export function backfillTextSearchStatus(
  db: SqlStorage,
  target: TextSearchTarget,
  limit = 256,
  maxBytes = DEFAULT_BACKFILL_MAX_BYTES,
): BackfillStatus {
  try {
    if (!initTextSearch(db, target)) return "unsupported";
    if (isReady(db, target)) return "ready";
    const fts = tableName(target);
    const pending = fts + "_pending";
    const ids = db.exec<{ id: number }>(`SELECT id FROM ${pending} ORDER BY id LIMIT ?`, limit).toArray().map((r) => r.id);
    if (!ids.length) return "ready";

    // 阶段 1：先只拉取 rowid / 删除标记 / SQLite 字符长度（不传任何正文给 JS），清理已删/不存在项并收集活跃项估算字节数
    const live: { rowid: number; estBytes: number }[] = [];
    const found = new Set<number>();
    for (let i = 0; i < ids.length; i += 80) {
      const part = ids.slice(i, i + 80);
      const ph = part.map(() => "?").join(",");
      if (target === "notes") {
        const metas = db
          .exec<{ rowid: number; deleted: number; kind: string; chars: number | null }>(
            `SELECT rowid, deleted, kind,
                    length(coalesce(path,'')) + length(coalesce(title,'')) + length(coalesce(content,'')) AS chars
             FROM notes WHERE rowid IN (${ph})`,
            ...part,
          )
          .toArray();
        for (const m of metas) {
          found.add(m.rowid);
          if (m.deleted || m.kind === "dir") {
            db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, m.rowid);
            db.exec(`DELETE FROM ${pending} WHERE id = ?`, m.rowid);
          } else {
            live.push({ rowid: m.rowid, estBytes: estimateTextBytes(m.chars) });
          }
        }
      } else {
        const metas = db
          .exec<{ rowid: number; deleted: number; chars: number | null }>(
            `SELECT i.rowid AS rowid, i.deleted AS deleted,
                    length(coalesce(i.title,'')) + length(coalesce(v.text,'')) AS chars
             FROM space_items i LEFT JOIN space_versions v ON v.item = i.id AND v.rev = i.rev
             WHERE i.rowid IN (${ph})`,
            ...part,
          )
          .toArray();
        for (const m of metas) {
          found.add(m.rowid);
          if (m.deleted) {
            db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, m.rowid);
            db.exec(`DELETE FROM ${pending} WHERE id = ?`, m.rowid);
          } else {
            live.push({ rowid: m.rowid, estBytes: estimateTextBytes(m.chars) });
          }
        }
      }
    }
    for (const id of ids) {
      if (!found.has(id)) {
        db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, id);
        db.exec(`DELETE FROM ${pending} WHERE id = ?`, id);
      }
    }

    // 阶段 2：按单批 <= 1 MiB 且 <= 32 条、单次调用总工作量 <= maxBytes 分批拉取正文并即时释放
    let totalProcessedBytes = 0;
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
      const ph = chunkIds.map(() => "?").join(",");
      if (target === "notes") {
        const rows = db
          .exec<{ rowid: number; path: string; title: string; content: string | null; deleted: number; kind: string }>(
            `SELECT rowid, path, title, content, deleted, kind FROM notes WHERE rowid IN (${ph})`,
            ...chunkIds,
          )
          .toArray();
        for (const r of rows) {
          if (r.deleted || r.kind === "dir") {
            db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, r.rowid);
            db.exec(`DELETE FROM ${pending} WHERE id = ?`, r.rowid);
          } else {
            indexTextRow(db, "notes", r.rowid, `${r.path}\n${r.title}`, r.content ?? "");
          }
        }
      } else {
        const rows = db
          .exec<{ rowid: number; title: string; text: string | null; deleted: number }>(
            `SELECT i.rowid AS rowid, i.title AS title, v.text AS text, i.deleted AS deleted
             FROM space_items i LEFT JOIN space_versions v ON v.item = i.id AND v.rev = i.rev
             WHERE i.rowid IN (${ph})`,
            ...chunkIds,
          )
          .toArray();
        for (const r of rows) {
          if (r.deleted) {
            db.exec(`DELETE FROM ${fts} WHERE rowid = ?`, r.rowid);
            db.exec(`DELETE FROM ${pending} WHERE id = ?`, r.rowid);
          } else {
            indexTextRow(db, "space_items", r.rowid, r.title, r.text ?? "");
          }
        }
      }
      totalProcessedBytes += chunkBytes;
    }
    return isReady(db, target) ? "ready" : "more";
  } catch (error) {
    if (/no such table/i.test(String(error))) initialized.get(db)?.delete(target);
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
