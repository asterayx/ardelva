import { initBudget } from "../rag/budget";
import { addMissingColumns } from "../schema";
import type { ClientOpResult, MemoryMirror, ChunkSource, DocumentSummary, KnowledgeChunk, MemoryItem, MemoryLogEntry, MemoryOp, MemorySource, PageSuggestion, PendingOp, SpeechFix } from "./model";
import type { SnapshotConfig } from "./indexSnapshot";
import { ChunkWindow } from "./chunkWindow";
import { ChunkCandidates } from "./candidates";
import { initPostings, backfillPostings } from "../rag/postings";
import { VectorMath } from "./retrieval";

// Durable Object 里的 SQLite 记忆库。表名都带 memory 前缀，避免和同一个 DO 里的其他表冲突。
// SqlStorage 的 exec 是同步的；同一事件循环内的写入由 DO 自动合并提交，不需要显式事务。

type Row = Record<string, SqlStorageValue>;

/// 保留的删除记录条数（超过时删掉较早的一半，更早的游标改为全量）
const MIRROR_TOMBS_MAX = 2000;
/// 手机端修改的 clientOpId 保留多久（重发去重用）
const MIRROR_OPS_KEEP_MS = 30 * 86400_000;

const str = (v: SqlStorageValue | undefined): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const strOrNull = (v: SqlStorageValue | undefined): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: SqlStorageValue | undefined): number => (typeof v === "number" ? v : Number(v ?? 0) || 0);

function parseItem(s: SqlStorageValue | undefined): MemoryItem | null {
  if (typeof s !== "string" || !s) return null;
  try {
    return JSON.parse(s) as MemoryItem;
  } catch {
    return null;
  }
}

function itemOf(r: Row): MemoryItem {
  const kind = str(r.kind) === "knowledge" ? "knowledge" : "personal";
  const m: MemoryItem = {
    id: str(r.id), content: str(r.content), category: str(r.category) || "其他", core: num(r.core) !== 0,
    sourceConv: strOrNull(r.source_conv), created: num(r.created), updated: num(r.updated),
    kind, expires: typeof r.expires === "number" ? r.expires : null,
    source: kind === "knowledge" && strOrNull(r.source_note)
      ? { noteId: str(r.source_note), path: str(r.source_path), anchor: str(r.source_anchor), hash: str(r.source_hash), rev: num(r.source_rev) }
      : null,
    stale: num(r.stale) !== 0, hits: num(r.hits), lastUsed: typeof r.last_used === "number" ? r.last_used : null,
  };
  return m;
}

export class MemoryDB {
  readonly candidates: ChunkCandidates;
  private readonly window?: ChunkWindow;
  constructor(private sql: SqlStorage, experimentalChunkWindow=false, snapshot?:SnapshotConfig, private readonly indexedCounts=false) {
    this.candidates = new ChunkCandidates(sql,snapshot);
    if (experimentalChunkWindow) this.window=new ChunkWindow();
  }

  private rows(q: string, ...b: unknown[]): Row[] {
    return this.sql.exec<Row>(q, ...b).toArray();
  }

  private run(q: string, ...b: unknown[]): void {
    this.sql.exec(q, ...b);
  }

  init(): void {
    // 新库一次建齐字段。旧库只补缺失字段，迁移失败交给调用方处理。
    const memoryColumns = [
      "kind TEXT DEFAULT 'personal'", "expires REAL", "source_note TEXT", "source_path TEXT", "source_anchor TEXT",
      "source_hash TEXT", "source_rev INTEGER", "stale INTEGER DEFAULT 0", "hits INTEGER DEFAULT 0", "last_used REAL",
      "mseq INTEGER DEFAULT 0",
    ];
    const pendingColumns = ["kind TEXT DEFAULT 'memory'", "page TEXT", "note_id TEXT", "speech TEXT", "expected_seq INTEGER"];
    for (const q of [
      `CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, content TEXT NOT NULL, category TEXT, core INTEGER,
        source_conv TEXT, created REAL, updated REAL, embedding BLOB, embed_sig TEXT, ${memoryColumns.join(", ")})`,
      `CREATE TABLE IF NOT EXISTS memory_log(seq INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, batch TEXT, action TEXT,
        memory_id TEXT, before TEXT, after TEXT, note TEXT, undone INTEGER DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS memory_pending(id TEXT PRIMARY KEY, batch TEXT, ts REAL, op TEXT, conv TEXT, ${pendingColumns.join(", ")})`,
      `CREATE TABLE IF NOT EXISTS memory_chunks(id TEXT PRIMARY KEY, source TEXT, source_id TEXT, conv_id TEXT, title TEXT,
        content TEXT, context TEXT, ord INTEGER, created REAL, embedding BLOB, embed_sig TEXT)`,
      `CREATE INDEX IF NOT EXISTS memory_chunks_source ON memory_chunks(source_id)`,
      `CREATE INDEX IF NOT EXISTS memory_chunks_conv ON memory_chunks(conv_id)`,
      `CREATE TABLE IF NOT EXISTS memory_meta(key TEXT PRIMARY KEY, value TEXT)`,
      // 知识缓存：等待重新提炼的笔记（防抖：due 之前又改了就往后推）；full = 整篇重新提炼
      `CREATE TABLE IF NOT EXISTS memory_derive(note_id TEXT PRIMARY KEY, due REAL, full INTEGER DEFAULT 0)`,
      // 提炼过缓存的笔记：删除进回收站时 state = deleted，恢复时据此重新提炼
      `CREATE TABLE IF NOT EXISTS memory_sources(note_id TEXT PRIMARY KEY, path TEXT, state TEXT, derived REAL)`,
      // 助理用 note_read 读笔记的次数（按天），每晚补热数据用
      `CREATE TABLE IF NOT EXISTS memory_reads(note_id TEXT, day TEXT, n INTEGER, PRIMARY KEY(note_id, day))`,
      // 用户在会议记录、灵感笔记里接连做的修改：before = 第一次改之前，after = 最后一次交上来的；停手 due 之后找识别纠错
      `CREATE TABLE IF NOT EXISTS memory_speech_edits(note_id TEXT PRIMARY KEY, path TEXT, before TEXT, after TEXT, due REAL)`,
    ]) this.run(q);
    // An older runtime could leave v1 chunks on disk after committing v2.
    // Check at startup, before reading or migrating the derived index. The
    // existing NotesService cursor will pick up any unindexed live versions.
    if (this.rows("PRAGMA table_info(notes)").some(row => row.name === "indexed_rev")) {
      this.run(`DELETE FROM memory_chunks WHERE source='note' AND source_id IN
        (SELECT id FROM notes WHERE deleted<>0 OR indexed_rev<rev)`);
    }
    initBudget(this.sql, "memory_chunks");
    // Local experiment only. No cached answer or separate source of truth.
    // SQLite maintains both indexes in the source transaction.
    if (this.indexedCounts) {
      this.run("CREATE INDEX IF NOT EXISTS memory_chunks_ready ON memory_chunks(embed_sig) WHERE embedding IS NOT NULL");
      this.run("CREATE INDEX IF NOT EXISTS memory_chunks_kind ON memory_chunks(source)");
      this.run("CREATE INDEX IF NOT EXISTS memory_chunks_targets ON memory_chunks(source) WHERE dense=1");
    }
    initPostings(this.sql, "memory_chunks");
    addMissingColumns(this.sql, "memories", memoryColumns);
    addMissingColumns(this.sql, "memory_pending", pendingColumns);
    this.run("CREATE INDEX IF NOT EXISTS memories_source ON memories(source_note)");
    this.run("CREATE INDEX IF NOT EXISTS memory_pending_note ON memory_pending(note_id)");
    this.run("CREATE INDEX IF NOT EXISTS memories_mseq ON memories(mseq)");
    this.run("CREATE TABLE IF NOT EXISTS memory_tombs(id TEXT PRIMARY KEY, seq INTEGER)");
    // 手机离线时排队的修改（POST /api/memory/ops）：已经执行过的 clientOpId 和结果，重发时原样返回
    this.run("CREATE TABLE IF NOT EXISTS memory_client_ops(op_id TEXT PRIMARY KEY, ts REAL, result TEXT)");
  }

  // MARK: 镜像的改动序号

  /// 下一个改动序号（memory_meta 里的 mirror_seq）
  private bump(): number {
    const n = Number(this.meta("mirror_seq") ?? "0") + 1;
    this.setMeta("mirror_seq", String(n));
    return n;
  }

  private tomb(ids: string[]): void {
    for (const id of ids) this.run("INSERT OR REPLACE INTO memory_tombs(id, seq) VALUES(?,?)", id, this.bump());
    // 只留最近的删除记录；更早的游标拿不到完整的删除列表，改为全量（floor）
    const n = num(this.rows("SELECT COUNT(*) AS n FROM memory_tombs")[0]?.n);
    if (n > MIRROR_TOMBS_MAX) {
      const cut = num(this.rows("SELECT seq FROM memory_tombs ORDER BY seq DESC LIMIT 1 OFFSET ?", MIRROR_TOMBS_MAX / 2)[0]?.seq);
      this.run("DELETE FROM memory_tombs WHERE seq<=?", cut);
      this.setMeta("mirror_floor", String(Math.max(cut, Number(this.meta("mirror_floor") ?? "0"))));
    }
  }

  /// 镜像游标属于哪个库（库重建、换了机器时旧游标作废）
  private mirrorEpoch(): string {
    let e = this.meta("mirror_epoch");
    if (!e) { e = crypto.randomUUID().slice(0, 8); this.setMeta("mirror_epoch", e); }
    return e;
  }

  /// 手机镜像：since 之后的改动；since 为空、属于别的库、早于保留的删除记录时给全量
  mirror(since: string | null): MemoryMirror {
    const epoch = this.mirrorEpoch();
    const seq = Number(this.meta("mirror_seq") ?? "0");
    const floor = Number(this.meta("mirror_floor") ?? "0");
    const m = /^([0-9a-z-]+):(\d+)$/i.exec(since ?? "");
    const from = m && m[1] === epoch ? Number(m[2]) : NaN;
    const full = !(Number.isFinite(from) && from >= floor && from <= seq);
    const cols = `id, content, category, core, source_conv, created, updated, kind, expires, source_note, source_path,
        source_anchor, source_hash, source_rev, stale, hits, last_used`;
    const upserts = (full
      ? this.rows(`SELECT ${cols} FROM memories ORDER BY updated DESC`)
      : this.rows(`SELECT ${cols} FROM memories WHERE mseq>? ORDER BY updated DESC`, from)).map(itemOf);
    const deletes = full ? [] : this.rows("SELECT id FROM memory_tombs WHERE seq>? ORDER BY seq", from).map((r) => str(r.id));
    return { cursor: `${epoch}:${seq}`, full, upserts, deletes };
  }

  /// 已经执行过的手机端修改（按 clientOpId）
  clientOp(opId: string): ClientOpResult | null {
    const v = this.rows("SELECT result FROM memory_client_ops WHERE op_id=?", opId)[0]?.result;
    if (typeof v !== "string") return null;
    try { return JSON.parse(v) as ClientOpResult; } catch { return null; }
  }

  setClientOp(r: ClientOpResult, now: number): void {
    this.run("INSERT OR REPLACE INTO memory_client_ops(op_id, ts, result) VALUES(?,?,?)", r.clientOpId, now, JSON.stringify(r));
    this.run("DELETE FROM memory_client_ops WHERE ts<?", now - MIRROR_OPS_KEEP_MS);
  }

  // MARK: 记忆

  /// withVectors=false 时不读向量列，用于只刷新文字
  allMemories(withVectors = true): { item: MemoryItem; vector: Float32Array | null; sig: string | null }[] {
    const cols = withVectors ? ", embedding, embed_sig" : "";
    return this.rows(`SELECT id, content, category, core, source_conv, created, updated, kind, expires, source_note, source_path,
        source_anchor, source_hash, source_rev, stale, hits, last_used${cols} FROM memories ORDER BY updated DESC`)
      .map((r) => ({
        item: itemOf(r),
        vector: withVectors ? VectorMath.fromBlob(r.embedding) : null,
        sig: withVectors ? strOrNull(r.embed_sig) : null,
      }));
  }

  upsert(m: MemoryItem, vector: Float32Array | null, sig: string | null): void {
    const s = m.source ?? null;
    this.run(
      `INSERT INTO memories(id, content, category, core, source_conv, created, updated, embedding, embed_sig,
         kind, expires, source_note, source_path, source_anchor, source_hash, source_rev, stale, hits, last_used, mseq)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET content=excluded.content, category=excluded.category, core=excluded.core,
         updated=excluded.updated, embedding=excluded.embedding, embed_sig=excluded.embed_sig, kind=excluded.kind,
         expires=excluded.expires, source_note=excluded.source_note, source_path=excluded.source_path,
         source_anchor=excluded.source_anchor, source_hash=excluded.source_hash, source_rev=excluded.source_rev,
         stale=excluded.stale, hits=excluded.hits, last_used=excluded.last_used, mseq=excluded.mseq`,
      m.id, m.content, m.category, m.core ? 1 : 0, m.sourceConv ?? null, m.created, m.updated,
      vector ? VectorMath.toBlob(vector) : null, vector ? sig : null,
      m.kind ?? "personal", m.expires ?? null, s?.noteId ?? null, s?.path ?? null, s?.anchor ?? null, s?.hash ?? null,
      s?.rev ?? null, m.stale ? 1 : 0, m.hits ?? 0, m.lastUsed ?? null, this.bump());
    this.run("DELETE FROM memory_tombs WHERE id=?", m.id);
  }

  deleteMemory(id: string): void {
    if (!this.rows("SELECT 1 AS x FROM memories WHERE id=?", id).length) return;
    this.run("DELETE FROM memories WHERE id=?", id);
    this.tomb([id]);
  }

  /// 知识缓存的来源信息和过期标记（不动向量）
  setSource(id: string, source: MemorySource, stale: boolean, updated: number): void {
    this.run("UPDATE memories SET source_path=?, source_anchor=?, source_hash=?, source_rev=?, stale=?, updated=?, mseq=? WHERE id=?",
      source.path, source.anchor, source.hash, source.rev, stale ? 1 : 0, updated, this.bump(), id);
  }

  setStale(id: string, stale: boolean): void { this.run("UPDATE memories SET stale=?, mseq=? WHERE id=?", stale ? 1 : 0, this.bump(), id); }

  setSourcePath(noteId: string, path: string): void {
    this.run("UPDATE memories SET source_path=?, mseq=? WHERE source_note=? AND COALESCE(source_path,'')<>?", path, this.bump(), noteId, path);
  }

  /// 召回交给模型：hits + 1，更新 last_used
  touch(ids: string[], at: number): void {
    for (const id of ids) this.run("UPDATE memories SET hits=COALESCE(hits,0)+1, last_used=? WHERE id=?", at, id);
  }

  /// 反查：引用这篇笔记的知识缓存 id
  idsBySource(noteId: string): string[] {
    return this.rows("SELECT id FROM memories WHERE source_note=? AND kind='knowledge'", noteId).map((r) => str(r.id));
  }

  deleteBySource(noteId: string): void {
    const ids = this.idsBySource(noteId);
    if (!ids.length) return;
    this.run("DELETE FROM memories WHERE source_note=? AND kind='knowledge'", noteId);
    this.tomb(ids);
  }

  // MARK: 知识缓存的提炼队列和来源

  scheduleDerive(noteId: string, due: number, full: boolean): void {
    // 已经排着整篇的不降级成只提炼过期小节
    this.run(`INSERT INTO memory_derive(note_id, due, full) VALUES(?,?,?)
      ON CONFLICT(note_id) DO UPDATE SET due=excluded.due, full=MAX(full, excluded.full)`, noteId, due, full ? 1 : 0);
  }

  dueDerivations(now: number): { noteId: string; full: boolean }[] {
    return this.rows("SELECT note_id, full FROM memory_derive WHERE due<=? ORDER BY due", now)
      .map((r) => ({ noteId: str(r.note_id), full: num(r.full) !== 0 }));
  }

  nextDerive(): number | null {
    const v = this.rows("SELECT MIN(due) AS d FROM memory_derive")[0]?.d;
    return typeof v === "number" ? v : null;
  }

  removeDerive(noteId: string): void { this.run("DELETE FROM memory_derive WHERE note_id=?", noteId); }

  // MARK: 手动修改里的识别纠错（防抖）

  speechEdit(noteId: string): { path: string; before: string; after: string } | null {
    const r = this.rows("SELECT path, before, after FROM memory_speech_edits WHERE note_id=?", noteId)[0];
    return r ? { path: str(r.path), before: str(r.before), after: str(r.after) } : null;
  }

  putSpeechEdit(noteId: string, path: string, before: string, after: string, due: number): void {
    this.run(`INSERT INTO memory_speech_edits(note_id, path, before, after, due) VALUES(?,?,?,?,?)
      ON CONFLICT(note_id) DO UPDATE SET path=excluded.path, before=excluded.before, after=excluded.after, due=excluded.due`, noteId, path, before, after, due);
  }

  dueSpeechEdits(now: number): { noteId: string; path: string; before: string; after: string }[] {
    return this.rows("SELECT note_id, path, before, after FROM memory_speech_edits WHERE due<=? ORDER BY due", now)
      .map((r) => ({ noteId: str(r.note_id), path: str(r.path), before: str(r.before), after: str(r.after) }));
  }

  nextSpeechEdit(): number | null {
    const v = this.rows("SELECT MIN(due) AS d FROM memory_speech_edits")[0]?.d;
    return typeof v === "number" ? v : null;
  }

  removeSpeechEdit(noteId: string): void { this.run("DELETE FROM memory_speech_edits WHERE note_id=?", noteId); }

  derivations(): { noteId: string; due: number; full: boolean }[] {
    return this.rows("SELECT note_id, due, full FROM memory_derive ORDER BY due")
      .map((r) => ({ noteId: str(r.note_id), due: num(r.due), full: num(r.full) !== 0 }));
  }

  sourceState(noteId: string): string | null {
    const v = this.rows("SELECT state FROM memory_sources WHERE note_id=?", noteId)[0]?.state;
    return typeof v === "string" ? v : null;
  }

  setSourceState(noteId: string, path: string | null, state: "active" | "deleted", derived?: number): void {
    this.run(`INSERT INTO memory_sources(note_id, path, state, derived) VALUES(?,?,?,?)
      ON CONFLICT(note_id) DO UPDATE SET path=COALESCE(excluded.path, path), state=excluded.state, derived=COALESCE(excluded.derived, derived)`,
      noteId, path, state, derived ?? null);
  }

  forgetSource(noteId: string): void { this.run("DELETE FROM memory_sources WHERE note_id=?", noteId); }

  activeSources(): string[] {
    return this.rows("SELECT note_id FROM memory_sources WHERE state='active'").map((r) => str(r.note_id));
  }

  countRead(noteId: string, day: string): void {
    this.run(`INSERT INTO memory_reads(note_id, day, n) VALUES(?,?,1) ON CONFLICT(note_id, day) DO UPDATE SET n=n+1`, noteId, day);
  }

  /// since 那天（含）以来每篇笔记被读的次数；顺便删掉更早的记录
  readCounts(since: string): Map<string, number> {
    this.run("DELETE FROM memory_reads WHERE day<?", since);
    const out = new Map<string, number>();
    for (const r of this.rows("SELECT note_id, SUM(n) AS n FROM memory_reads GROUP BY note_id")) out.set(str(r.note_id), num(r.n));
    return out;
  }

  setMemoryVector(id: string, v: Float32Array, sig: string): void {
    this.run("UPDATE memories SET embedding=?, embed_sig=? WHERE id=?", VectorMath.toBlob(v), sig, id);
  }

  // MARK: 修改记录

  log(batch: string, action: string, memoryID: string, before: MemoryItem | null, after: MemoryItem | null, note: string): void {
    this.run("INSERT INTO memory_log(ts, batch, action, memory_id, before, after, note) VALUES(?,?,?,?,?,?,?)",
      Date.now(), batch, action, memoryID, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, note);
  }

  logs(limit = 300): MemoryLogEntry[] {
    return this.rows("SELECT seq, ts, batch, action, memory_id, before, after, note, undone FROM memory_log ORDER BY seq DESC LIMIT ?", limit)
      .map((r) => ({
        seq: num(r.seq), id: num(r.seq), ts: num(r.ts), batch: str(r.batch), action: str(r.action), memoryID: str(r.memory_id),
        before: parseItem(r.before), after: parseItem(r.after), note: str(r.note), undone: num(r.undone) !== 0,
      }));
  }

  markUndone(batch: string): void { this.run("UPDATE memory_log SET undone=1 WHERE batch=?", batch); }

  // MARK: 待确认

  // mseq 是镜像提交序号，不依赖可能相同的毫秒时间戳。
  memoryRevision(id: string): number | null {
    const row = this.rows("SELECT mseq FROM memories WHERE id=?", id)[0];
    return row ? num(row.mseq) : null;
  }

  pendingCurrent(p: PendingOp): boolean {
    const row = this.rows("SELECT expected_seq FROM memory_pending WHERE id=?", p.id)[0];
    return !!row && (p.op.op === "add" || (!!p.op.id && row.expected_seq != null
      && row.expected_seq === this.memoryRevision(p.op.id)));
  }

  addPending(ops: MemoryOp[], batch: string, conv: string | null): void {
    const ts = Date.now();
    for (const op of ops) {
      this.run("INSERT INTO memory_pending(id, batch, ts, op, conv, kind, expected_seq) VALUES(?,?,?,?,?,?,?)",
        crypto.randomUUID().toUpperCase(), batch, ts, JSON.stringify(op), conv, "memory", op.id ? this.memoryRevision(op.id) : null);
    }
  }

  addPendingSpeech(fixes: SpeechFix[], batch: string, conv: string | null): void {
    const ts = Date.now();
    for (const f of fixes) {
      this.run("INSERT INTO memory_pending(id, batch, ts, op, conv, kind, speech) VALUES(?,?,?,?,?,?,?)",
        crypto.randomUUID().toUpperCase(), batch, ts, JSON.stringify({ op: "speech", content: `${f.wrong} → ${f.right}` }), conv, "speech", JSON.stringify({ wrong: f.wrong, right: f.right }));
    }
  }

  /// noteIds：每条建议解析到的目标笔记 id（找不到页面时为 null）
  addPendingPages(pages: PageSuggestion[], batch: string, conv: string | null, noteIds: (string | null)[] = []): string[] {
    const ts = Date.now();
    const ids: string[] = [];
    pages.forEach((p, i) => {
      const id = crypto.randomUUID().toUpperCase();
      ids.push(id);
      this.run("INSERT INTO memory_pending(id, batch, ts, op, conv, kind, page, note_id) VALUES(?,?,?,?,?,?,?,?)",
        id, batch, ts, JSON.stringify({ op: "page", content: p.text }), conv, "page", JSON.stringify(p), noteIds[i] ?? null);
    });
    return ids;
  }

  /// 页面修改建议的目标笔记变了（页面后来才建、原来的页面删了）
  setPendingNote(id: string, noteId: string | null): void {
    this.run("UPDATE memory_pending SET note_id=? WHERE id=? AND kind='page'", noteId, id);
  }

  /// 修改一条页面修改建议（用户在确认前改了文字、小节等）
  setPendingPage(id: string, p: PageSuggestion): void {
    this.run("UPDATE memory_pending SET page=?, op=? WHERE id=? AND kind='page'", JSON.stringify(p), JSON.stringify({ op: "page", content: p.text }), id);
  }

  pending(): PendingOp[] {
    const out: PendingOp[] = [];
    for (const r of this.rows("SELECT id, batch, ts, op, conv, kind, page, note_id, speech FROM memory_pending ORDER BY ts, rowid")) {
      let op: MemoryOp;
      let page: PageSuggestion | undefined;
      let speech: SpeechFix | undefined;
      try {
        op = JSON.parse(str(r.op));
        if (str(r.kind) === "page") page = JSON.parse(str(r.page)) as PageSuggestion;
        if (str(r.kind) === "speech") speech = JSON.parse(str(r.speech)) as SpeechFix;
      } catch {
        continue;
      }
      out.push({
        id: str(r.id), batch: str(r.batch), ts: num(r.ts), op, convID: strOrNull(r.conv),
        kind: page ? "page" : speech ? "speech" : "memory", ...(page ? { page, noteId: strOrNull(r.note_id) } : {}), ...(speech ? { speech } : {}),
      });
    }
    return out;
  }

  /// 有没有指向这篇笔记、或者还没找到页面的页面修改建议（noteId 为 null：有没有任何页面修改建议）
  hasPendingPages(noteId: string | null): boolean {
    return noteId === null
      ? this.rows("SELECT 1 AS x FROM memory_pending WHERE kind='page' LIMIT 1").length > 0
      : this.rows("SELECT 1 AS x FROM memory_pending WHERE kind='page' AND (note_id=? OR note_id IS NULL) LIMIT 1", noteId).length > 0;
  }

  removePending(id: string): void { this.run("DELETE FROM memory_pending WHERE id=?", id); }

  // MARK: 知识库片段

  insertChunks(chunks: KnowledgeChunk[], vectors: (Float32Array | null)[], sig: string | null, selected?: ReadonlySet<number>): void {
    chunks.forEach((c, i) => {
      this.run("DELETE FROM memory_chunks WHERE id=?",c.id);
      const dense = !selected || selected.has(c.ord);
      const v = dense ? vectors[i] ?? null : null;
      this.run(
        `INSERT OR REPLACE INTO memory_chunks(id, source, source_id, conv_id, title, content, context, ord, created, embedding, embed_sig, dense)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        c.id, c.source, c.sourceID, c.convID, c.title, c.content, c.context, c.ord, c.created,
        v ? VectorMath.toBlob(v) : null, v ? sig : null, Number(dense));
    });
    this.backfill(Math.max(chunks.length, 64));
  }

  backfill(limit = 64) {
    return backfillPostings(this.sql, "memory_chunks", limit);
  }

  // Use keyset pagination and bounded ID reads for backfill and hydration.
  chunksByRows(ids: Set<number>, withVectors: boolean) {
    const load=(keys:Set<number>)=>this.chunkRows(
      "WHERE rowid IN (SELECT value FROM json_each(?)) ORDER BY rowid", [JSON.stringify([...keys])], withVectors);
    if (!this.window || withVectors) return load(ids);
    // No await between selecting eligible IDs and hydrating their current
    // text. Without a live vector log (including after a rollback), bypass.
    const stamp=()=>{
      if (!this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memory_vector_witness'").toArray().length)
        return undefined;
      return this.sql.exec<{nonce:string}>(`SELECT nonce FROM memory_vector_marks
        WHERE seq=(SELECT coalesce(max(seq),0) FROM memory_vector_changes)`).toArray()[0]?.nonce;
    };
    return this.window.read(ids,stamp,load);
  }

  missing(sig: string, cursor: number) {
    return this.chunkRows("WHERE dense=1 AND rowid>? AND (embedding IS NULL OR embed_sig IS NOT ?) ORDER BY rowid LIMIT 32", [cursor,sig],false);
  }

  chunkStats(sig: string | null) {
    if (this.indexedCounts) {
      const r = this.rows(`SELECT
        (SELECT count(*) FROM memory_chunks INDEXED BY memory_chunks_targets WHERE dense=1) total,
        (SELECT count(*) FROM memory_chunks INDEXED BY memory_chunks_ready
          WHERE embedding IS NOT NULL AND embed_sig=?) done,
        (SELECT count(*) FROM memory_chunks INDEXED BY memory_chunks_kind
          WHERE source='conversation') conversations`, sig)[0];
      return {total:num(r.total),done:num(r.done),conversations:num(r.conversations)};
    }
    const r = this.rows(`SELECT count(*) total, sum(embedding IS NOT NULL AND embed_sig=?) done,
      sum(source='conversation') conversations FROM memory_chunks WHERE dense=1`, sig)[0];
    return {total:num(r.total),done:num(r.done),conversations:num(r.conversations)};
  }

  anyChunks() {
    return this.rows("SELECT 1 FROM memory_chunks LIMIT 1").length > 0;
  }

  current(c: KnowledgeChunk) {
    return this.rows(`SELECT 1 FROM memory_chunks WHERE id=? AND source=? AND source_id=? AND conv_id IS ?
      AND title=? AND content=? AND context=? AND ord=? AND created=?`,
      c.id,c.source,c.sourceID,c.convID,c.title,c.content,c.context,c.ord,c.created).length > 0;
  }

  resetVectors() {
    this.candidates.invalidate();
    this.run("UPDATE memory_chunks SET embedding=NULL,embed_sig=NULL");
    this.run("UPDATE memories SET embedding=NULL,embed_sig=NULL");
  }

  private chunkRows(filter: string, args: unknown[], withVectors: boolean): { key: number; chunk: KnowledgeChunk; vector: Float32Array | null; sig: string | null }[] {
    const cols = withVectors ? ", embedding, embed_sig" : "";
    return this.rows(`SELECT rowid AS k, id, source, source_id, conv_id, title, content, context, ord, created${cols} FROM memory_chunks ${filter}`,...args)
      .map((r) => ({
        key:num(r.k),
        chunk: {
          id: str(r.id), source: (["conversation", "note"].includes(str(r.source)) ? str(r.source) : "document") as ChunkSource,
          sourceID: str(r.source_id), convID: strOrNull(r.conv_id), title: str(r.title), content: str(r.content),
          context: str(r.context), ord: num(r.ord), created: num(r.created),
        },
        vector: withVectors ? VectorMath.fromBlob(r.embedding) : null,
        sig: withVectors ? strOrNull(r.embed_sig) : null,
      }));
  }

  setChunkVector(id: string, v: Float32Array, sig: string): void {
    this.run("UPDATE memory_chunks SET embedding=?, embed_sig=? WHERE id=? AND dense=1", VectorMath.toBlob(v), sig, id);
  }

  hasChunks(sourceID: string, source?: ChunkSource): boolean {
    return (source
      ? this.rows("SELECT 1 FROM memory_chunks WHERE source_id=? AND source=? LIMIT 1", sourceID, source)
      : this.rows("SELECT 1 FROM memory_chunks WHERE source_id=? LIMIT 1", sourceID)).length > 0;
  }

  deleteChunks(sourceID: string, source: ChunkSource): void {
    this.run("DELETE FROM memory_chunks WHERE source_id=? AND source=?", sourceID, source);
  }

  deleteConversationChunks(conv: string): void {
    this.run("DELETE FROM memory_chunks WHERE conv_id=? AND source=?", conv, "conversation");
  }

  documents(): DocumentSummary[] {
    return this.rows(
      `SELECT source_id, MIN(title) AS title, COUNT(*) AS n, MIN(created) AS created FROM memory_chunks
       WHERE source=? GROUP BY source_id ORDER BY MIN(created) DESC`, "document")
      .map((r) => ({ id: str(r.source_id), title: str(r.title), chunks: num(r.n), created: num(r.created) }));
  }

  // MARK: 杂项

  meta(key: string): string | null {
    const v = this.rows("SELECT value FROM memory_meta WHERE key=?", key)[0]?.value;
    return typeof v === "string" ? v : null;
  }

  setMeta(key: string, value: string | null): void {
    this.run("INSERT OR REPLACE INTO memory_meta(key, value) VALUES(?,?)", key, value);
  }

  wipe(memories: boolean, knowledge: boolean): void {
    if (memories) {
      this.run("DELETE FROM memories");
      this.run("DELETE FROM memory_log");
      this.run("DELETE FROM memory_pending");
      this.run("DELETE FROM memory_derive");
      this.run("DELETE FROM memory_sources");
      this.run("DELETE FROM memory_reads");
      this.run("DELETE FROM memory_speech_edits");
      // 删除记录也清掉：旧游标一律拿全量
      this.run("DELETE FROM memory_tombs");
      this.setMeta("mirror_floor", String(this.bump()));
    }
    if (knowledge) { this.candidates.invalidate(); this.run("DELETE FROM memory_chunks"); }
  }
}
