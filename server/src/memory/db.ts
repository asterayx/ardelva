import type { ChunkSource, DocumentSummary, KnowledgeChunk, MemoryItem, MemoryLogEntry, MemoryOp, PendingOp } from "./model";
import { VectorMath } from "./retrieval";

// Durable Object 里的 SQLite 记忆库。表名都带 memory 前缀，避免和同一个 DO 里的其他表冲突。
// SqlStorage 的 exec 是同步的；同一事件循环内的写入由 DO 自动合并提交，不需要显式事务。

type Row = Record<string, SqlStorageValue>;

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

export class MemoryDB {
  constructor(private sql: SqlStorage) {}

  private rows(q: string, ...b: unknown[]): Row[] {
    return this.sql.exec<Row>(q, ...b).toArray();
  }

  private run(q: string, ...b: unknown[]): void {
    this.sql.exec(q, ...b);
  }

  init(): void {
    for (const q of [
      `CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, content TEXT NOT NULL, category TEXT, core INTEGER,
        source_conv TEXT, created REAL, updated REAL, embedding BLOB, embed_sig TEXT)`,
      `CREATE TABLE IF NOT EXISTS memory_log(seq INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, batch TEXT, action TEXT,
        memory_id TEXT, before TEXT, after TEXT, note TEXT, undone INTEGER DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS memory_pending(id TEXT PRIMARY KEY, batch TEXT, ts REAL, op TEXT, conv TEXT)`,
      `CREATE TABLE IF NOT EXISTS memory_chunks(id TEXT PRIMARY KEY, source TEXT, source_id TEXT, conv_id TEXT, title TEXT,
        content TEXT, context TEXT, ord INTEGER, created REAL, embedding BLOB, embed_sig TEXT)`,
      `CREATE INDEX IF NOT EXISTS memory_chunks_source ON memory_chunks(source_id)`,
      `CREATE INDEX IF NOT EXISTS memory_chunks_conv ON memory_chunks(conv_id)`,
      `CREATE TABLE IF NOT EXISTS memory_meta(key TEXT PRIMARY KEY, value TEXT)`,
    ]) this.run(q);
  }

  // MARK: 记忆

  /// withVectors=false 时不读向量列，用于只刷新文字
  allMemories(withVectors = true): { item: MemoryItem; vector: Float32Array | null; sig: string | null }[] {
    const cols = withVectors ? ", embedding, embed_sig" : "";
    return this.rows(`SELECT id, content, category, core, source_conv, created, updated${cols} FROM memories ORDER BY updated DESC`)
      .map((r) => ({
        item: {
          id: str(r.id), content: str(r.content), category: str(r.category) || "其他", core: num(r.core) !== 0,
          sourceConv: strOrNull(r.source_conv), created: num(r.created), updated: num(r.updated),
        },
        vector: withVectors ? VectorMath.fromBlob(r.embedding) : null,
        sig: withVectors ? strOrNull(r.embed_sig) : null,
      }));
  }

  upsert(m: MemoryItem, vector: Float32Array | null, sig: string | null): void {
    this.run(
      `INSERT INTO memories(id, content, category, core, source_conv, created, updated, embedding, embed_sig)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET content=excluded.content, category=excluded.category, core=excluded.core,
         updated=excluded.updated, embedding=excluded.embedding, embed_sig=excluded.embed_sig`,
      m.id, m.content, m.category, m.core ? 1 : 0, m.sourceConv ?? null, m.created, m.updated,
      vector ? VectorMath.toBlob(vector) : null, vector ? sig : null);
  }

  deleteMemory(id: string): void { this.run("DELETE FROM memories WHERE id=?", id); }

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

  addPending(ops: MemoryOp[], batch: string, conv: string | null): void {
    const ts = Date.now();
    for (const op of ops) {
      this.run("INSERT INTO memory_pending(id, batch, ts, op, conv) VALUES(?,?,?,?,?)",
        crypto.randomUUID().toUpperCase(), batch, ts, JSON.stringify(op), conv);
    }
  }

  pending(): PendingOp[] {
    const out: PendingOp[] = [];
    for (const r of this.rows("SELECT id, batch, ts, op, conv FROM memory_pending ORDER BY ts, rowid")) {
      let op: MemoryOp;
      try {
        op = JSON.parse(str(r.op));
      } catch {
        continue;
      }
      out.push({ id: str(r.id), batch: str(r.batch), ts: num(r.ts), op, convID: strOrNull(r.conv) });
    }
    return out;
  }

  removePending(id: string): void { this.run("DELETE FROM memory_pending WHERE id=?", id); }

  // MARK: 知识库片段

  insertChunks(chunks: KnowledgeChunk[], vectors: (Float32Array | null)[], sig: string | null): void {
    chunks.forEach((c, i) => {
      const v = vectors[i] ?? null;
      this.run(
        `INSERT OR REPLACE INTO memory_chunks(id, source, source_id, conv_id, title, content, context, ord, created, embedding, embed_sig)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        c.id, c.source, c.sourceID, c.convID, c.title, c.content, c.context, c.ord, c.created,
        v ? VectorMath.toBlob(v) : null, v ? sig : null);
    });
  }

  allChunks(withVectors = true): { chunk: KnowledgeChunk; vector: Float32Array | null; sig: string | null }[] {
    const cols = withVectors ? ", embedding, embed_sig" : "";
    return this.rows(`SELECT id, source, source_id, conv_id, title, content, context, ord, created${cols} FROM memory_chunks`)
      .map((r) => ({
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
    this.run("UPDATE memory_chunks SET embedding=?, embed_sig=? WHERE id=?", VectorMath.toBlob(v), sig, id);
  }

  hasChunks(sourceID: string): boolean {
    return num(this.rows("SELECT COUNT(*) AS n FROM memory_chunks WHERE source_id=?", sourceID)[0]?.n) > 0;
  }

  deleteChunks(sourceID: string): void { this.run("DELETE FROM memory_chunks WHERE source_id=?", sourceID); }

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
    }
    if (knowledge) this.run("DELETE FROM memory_chunks");
  }
}
