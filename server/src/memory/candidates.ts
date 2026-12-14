import { identifiers } from "../rag/lexical";
import { lookup } from "../rag/postings";
import { KeywordScorer, VectorMath } from "./retrieval";
import type { SearchScope } from "./model";

type Match = { row: number; score: number };
type Row = { row: number; embedding: ArrayBuffer; source: string };

// At most one page plus the retained winners. No text or source IDs stay resident.
const PAGE = 256;
const DIM = 512;
const MAX = 50_000;
function reduce(scores: Match[], n: number) {
  scores.sort((a,b) => b.score - a.score || a.row - b.row);
  if (scores.length > n) scores.length = n;
}

function where(scope: SearchScope, exclude?: string | null) {
  const clauses = ["1"];
  const bindings: string[] = [];
  if (scope === "documents") clauses.push("source IN ('document','note')");
  if (scope === "conversations") clauses.push("source='conversation'");
  if (exclude) {
    clauses.push("(source!='conversation' OR conv_id IS NOT ?)");
    bindings.push(exclude);
  }
  return { sql:clauses.join(" AND "), bindings };
}

// A byte-capped, optional candidate generator only for the tested Qwen model.
// Source text and exact vectors are hydrated from the current SQLite rows.
class PrefixIndex {
  private codes: Int8Array;
  private inverse: Float32Array;
  private keys: Float64Array;
  private conversations: Uint8Array;
  private size = 0;

  constructor(n: number, readonly signature: string) {
    this.codes = new Int8Array(n * DIM);
    this.inverse = new Float32Array(n);
    this.keys = new Float64Array(n);
    this.conversations = new Uint8Array(n);
  }

  add(r: Row, vector: Float32Array) {
    if (this.size >= this.keys.length || vector.length !== 1024) return false;
    let max = 0;
    for (let j = 0; j < DIM; j++) max = Math.max(max, Math.abs(vector[j]));
    const i = this.size++;
    const scale = max / 127 || 1;
    let norm = 0;
    for (let j = 0; j < DIM; j++) {
      const x = Math.round(vector[j] / scale);
      norm += x*x;
      this.codes[i*DIM+j] = x;
    }
    this.keys[i] = r.row;
    this.conversations[i] = Number(r.source === "conversation");
    this.inverse[i] = norm ? 1 / Math.sqrt(norm) : 0;
    return true;
  }

  candidates(q: Float32Array, scope: SearchScope, excluded: Set<number>) {
    const best: Match[] = [];
    for (let i = 0; i < this.size; i++) {
      if ((scope === "documents" && this.conversations[i]) ||
          (scope === "conversations" && !this.conversations[i]) || excluded.has(this.keys[i])) continue;
      let dot = 0;
      for (let j = 0; j < DIM; j++) dot += q[j] * this.codes[i*DIM+j];
      const score = dot * this.inverse[i];
      best.push({row:this.keys[i],score});
      if (best.length >= PAGE * 2) reduce(best, PAGE);
    }
    reduce(best,PAGE);
    return best;
  }
}

export class ChunkCandidates {
  private cache?: PrefixIndex;
  constructor(private sql: SqlStorage) {}

  invalidate() { this.cache = undefined; }

  lexical(query: string, scope: SearchScope, exclude?: string | null) {
    const filter = where(scope,exclude);
    const ids = new Set<number>();
    const exact = identifiers(query).slice(0,12);
    const words = [...new Set(KeywordScorer.tokens(query))].slice(0,12);
    for (const [mode, tokens] of [["exact",exact],["any",words]] as const) {
      if (!tokens.length) continue;
      const index = lookup(this.sql, "memory_chunks", query, mode);
      // Older SQLite and partially migrated stores still search without loading
      // the corpus into JS. Exact identifiers keep their own quota and case.
      const condition = index ? "rowid IN (" + index.sql + ")" :
        "(" + tokens.map(() => mode === "exact" ? "instr(title||' '||context||' '||content,?)" :
          "instr(lower(title||' '||context||' '||content),?)").join(" OR ") + ")";
      const result = this.sql.exec<{row:number}>(`SELECT rowid AS row FROM memory_chunks WHERE ${condition}
        AND ${filter.sql} LIMIT 160`, ...(index?.bindings ?? tokens), ...filter.bindings);
      for (const item of result) ids.add(item.row);
    }
    return ids;
  }

  vectors(q: Float32Array, signature: string, scope: SearchScope, exclude: string | null, experimental: boolean) {
    const usePrefix = experimental && q.length === 1024;
    if (this.cache?.signature !== signature) this.invalidate();
    if (!this.cache && usePrefix) {
      const n = this.sql.exec<{n:number}>("SELECT count(*) n FROM memory_chunks").one().n;
      if (n > PAGE && n <= MAX) {
        let cache: PrefixIndex | undefined = new PrefixIndex(n,signature);
        for (const row of this.stream(signature, "all", null)) {
          if (!cache.add(row,new Float32Array(row.embedding))) { cache = undefined; break; }
        }
        this.cache = cache;
      }
    }
    if (this.cache && usePrefix) {
      const excluded = new Set<number>();
      if (exclude) for (const r of this.sql.exec<{row:number}>(
        "SELECT rowid AS row FROM memory_chunks WHERE conv_id=? AND source='conversation'", exclude)) excluded.add(r.row);
      return this.cache.candidates(q,scope,excluded);
    }
    const best: Match[] = [];
    for (const row of this.stream(signature,scope,exclude)) {
      const score = VectorMath.dot(q,new Float32Array(row.embedding));
      if (score > 0.2) best.push({row:row.row,score});
      if (best.length >= PAGE * 2) reduce(best,PAGE);
    }
    reduce(best,PAGE);
    return best;
  }

  private *stream(sig:string,scope:SearchScope,exclude:string|null) {
    const filter = where(scope,exclude);
    let cursor = 0;
    for (;;) {
      const rows: Row[] = this.sql.exec<Row>(`SELECT rowid AS row,embedding,source FROM memory_chunks
        WHERE rowid>? AND embed_sig=? AND embedding IS NOT NULL AND ${filter.sql} ORDER BY rowid LIMIT ?`,
        cursor,sig,...filter.bindings,PAGE).toArray();
      yield* rows;
      if (rows.length < PAGE) break;
      cursor = rows[rows.length-1].row;
    }
  }
}
