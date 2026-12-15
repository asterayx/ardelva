import { identifiers } from "../rag/lexical";
import { lookup } from "../rag/postings";
import { KeywordScorer, VectorMath } from "./retrieval";
import type { SnapshotConfig } from "./indexSnapshot";
import type { SearchScope } from "./model";
import { QwenIndex, PAGE, reduce, type Match, type VectorRow as Row } from "./qwenIndex";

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

export class ChunkCandidates {
  private readonly index: QwenIndex;
  constructor(private sql: SqlStorage, snapshot?:SnapshotConfig) { this.index=new QwenIndex(snapshot); }

  invalidate() { this.index.clear(); }

  stageSnapshot(signature:string) {
    return this.index.stageSnapshot(this.sql,signature,()=>this.stream(signature,"all",null));
  }

  lexical(query: string, scope: SearchScope, exclude?: string | null) {
    const filter = where(scope,exclude);
    const ids = new Set<number>();
    const exact = identifiers(query).slice(0,12);
    const words = [...new Set(KeywordScorer.tokens(query))].slice(0,12);
    for (const [mode, tokens] of [["exact",exact],["any",words]] as const) {
      if (!tokens.length) continue;
      const index = lookup(this.sql, "memory_chunks", query, mode);
      if (index) {
        const matching = (clause: typeof index, limit: number) => {
          if (filter.sql === "1") return this.sql.exec<{rowid:number}>(
            clause.sql + " ORDER BY rowid LIMIT ?", ...clause.bindings,limit).toArray().map(r => ({row:r.rowid}));
          return this.sql.exec<{row:number}>(`SELECT c.rowid AS row FROM (${clause.sql}) f
            CROSS JOIN memory_chunks c ON c.rowid=f.rowid WHERE ${filter.sql} LIMIT ?`,
            ...clause.bindings,...filter.bindings,limit).toArray();
        };
        const rows = matching(index,160);
        // Common words may exhaust the OR pool before the only matching
        // passage in a long document. Reserve slots, without growing the pool.
        const selected = new Set<number>();
        if (rows.length === 160 && mode === "any" && tokens.length > 1 && !ids.size) {
          const all = lookup(this.sql, "memory_chunks", query, "all");
          if (all) for (const r of matching(all,24)) selected.add(r.row);
        }
        for (const r of rows) {
          if (selected.size === 160) break;
          selected.add(r.row);
        }
        for (const row of selected) ids.add(row);
        continue;
      }
      // Older SQLite and partially migrated stores still search without loading
      // the corpus into JS. Exact identifiers keep their own quota and case.
      // Stream matching row IDs rather than building the entire postings union
      // before LIMIT. Apply the same eligible-source filter on both paths.
      const source = "memory_chunks c WHERE (" + tokens.map(() => mode === "exact" ? "instr(title||' '||context||' '||content,?)" :
          "instr(lower(title||' '||context||' '||content),?)").join(" OR ") + ") AND";
      const result = this.sql.exec<{row:number}>(`SELECT c.rowid AS row FROM ${source}
        ${filter.sql} LIMIT 160`, ...tokens, ...filter.bindings);
      for (const item of result) ids.add(item.row);
    }
    return ids;
  }

  vectors(q: Float32Array, signature: string, scope: SearchScope, exclude: string | null, experimental: boolean,
          lexical = new Map<number,number>()) {
    if (experimental) {
      const best = this.index.search(this.sql,signature,q,scope,exclude,
        () => this.stream(signature,"all",null), lexical);
      if (best !== null) return best;
    } else this.invalidate();
    const best: Match[] = [];
    for (const row of this.stream(signature,scope,exclude)) {
      const score = VectorMath.dot(q,new Float32Array(row.embedding));
      if (lexical.has(row.row)) lexical.set(row.row,score);
      if (score > 0.2) best.push({row:row.row,score});
      if (best.length >= PAGE * 2) reduce(best);
    }
    reduce(best);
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
