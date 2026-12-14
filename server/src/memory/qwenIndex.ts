// Optional, per-owner index. Scores used in fusion always come from the exact
// vector. The packed representation is only allowed to rule out non-winners.
import type { SearchScope } from "./model";
import { VectorMath } from "./retrieval";

export type Match = { row: number; score: number };
export type VectorRow = { row: number; embedding: ArrayBuffer; source: string };
export const PAGE = 256;
const DIM = 1024;
const BLOCK = 16;
// A bounded non-uniform scale codebook keeps small coefficients precise.
// Residuals below are measured after encoding, including this scale error.
const STEPS = Float64Array.from({length:256},(_,i)=>i ? (i/255)**2 * (1.001/7) : 1);
const MAX_ROWS = 50_000;
const MAX_REFINE = 2048;
const MAX_CHANGES = 512;
const MIN_SCORE = 0.2;

export function reduce(scores: Match[]) {
  scores.sort((a,b) => b.score - a.score || a.row - b.row);
  if (scores.length > PAGE) scores.length = PAGE;
}

// Enabled on first experimental use only. Each mutation is tracked in the
// source transaction; an evicted or stale reader can always rebuild. Multiple
// readers never acknowledge or remove one another's changes.
function watch(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS memory_vector_changes(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, k INTEGER NOT NULL)`);
  for (const [op, ref] of [["INSERT","NEW"], ["DELETE","OLD"], ["UPDATE","NEW"]]) {
    sql.exec(`CREATE TRIGGER IF NOT EXISTS memory_vector_${op} AFTER ${op} ON memory_chunks BEGIN
      INSERT INTO memory_vector_changes(k) VALUES(${ref}.rowid);
      DELETE FROM memory_vector_changes WHERE seq=last_insert_rowid()-${MAX_CHANGES};
    END`);
  }
  sql.exec(`CREATE TRIGGER IF NOT EXISTS memory_vector_move AFTER UPDATE ON memory_chunks
    WHEN OLD.rowid<>NEW.rowid BEGIN
      INSERT INTO memory_vector_changes(k) VALUES(OLD.rowid);
      DELETE FROM memory_vector_changes WHERE seq=last_insert_rowid()-${MAX_CHANGES};
    END`);
}

function normalized(v: Float32Array) {
  if (v.length !== DIM) return false;
  const norm = VectorMath.dot(v,v);
  return norm >= 0.999 && norm <= 1.001;
}

// Each page encodes 256 rows. A sparse page with only single-coordinate
// vectors needs no residuals or packed values. No vectors are truncated.
class PackedPage {
  private codes = new Uint8Array(PAGE * DIM / 2);
  private scales = new Uint8Array(PAGE * DIM / BLOCK);
  private error = new Float64Array(PAGE);

  set(i: number, v: Float32Array) {
    let residual2 = 0;
    for (let k = 0; k < DIM; k += BLOCK) {
      let max = 0;
      for (let j = k; j < k+BLOCK; j++) max = Math.max(max,Math.abs(v[j]));
      const code = Math.min(255, Math.ceil(Math.sqrt(max) * 255));
      this.scales[(i*DIM+k)/BLOCK] = code;
      const step = STEPS[code];
      for (let j = k; j < k+BLOCK; j+=2) {
        const a = Math.round(v[j]/step), b = Math.round(v[j+1]/step);
        this.codes[(i*DIM+j)/2] = (a+7) | ((b+7)<<4);
        residual2 += (v[j]-a*step)**2 + (v[j+1]-b*step)**2;
      }
    }
    // Cauchy–Schwarz plus slack for double accumulation. The query norm
    // check below establishes ||q|| <= sqrt(1.001) < 1.001.
    this.error[i] = Math.sqrt(residual2)*1.001 + 1e-9;
  }

  bounds(i: number, q: Float32Array, upper: Float64Array, slot: number) {
    let dot = 0;
    const codes = this.codes, scales = this.scales;
    for (let k=0, c=i*(DIM/2), b=i*(DIM/BLOCK); k<DIM; k+=BLOCK,c+=8,b++) {
      const a0=codes[c], a1=codes[c+1], a2=codes[c+2], a3=codes[c+3];
      const a4=codes[c+4], a5=codes[c+5], a6=codes[c+6], a7=codes[c+7];
      const sum = ((a0&15)-7)*q[k]    + ((a0>>4)-7)*q[k+1] +
                  ((a1&15)-7)*q[k+2]  + ((a1>>4)-7)*q[k+3] +
                  ((a2&15)-7)*q[k+4]  + ((a2>>4)-7)*q[k+5] +
                  ((a3&15)-7)*q[k+6]  + ((a3>>4)-7)*q[k+7] +
                  ((a4&15)-7)*q[k+8]  + ((a4>>4)-7)*q[k+9] +
                  ((a5&15)-7)*q[k+10] + ((a5>>4)-7)*q[k+11] +
                  ((a6&15)-7)*q[k+12] + ((a6>>4)-7)*q[k+13] +
                  ((a7&15)-7)*q[k+14] + ((a7>>4)-7)*q[k+15];
      dot += sum * STEPS[scales[b]];
    }
    upper[slot] = dot + this.error[i];
    return dot - this.error[i];
  }
}

class Index {
  private rows = new Float64Array(MAX_ROWS);
  private conversations = new Uint8Array(MAX_ROWS);
  private coordinate = new Int16Array(MAX_ROWS);
  private value = new Float32Array(MAX_ROWS);
  private pages: PackedPage[] = [];
  private length = 0;
  private free: number[] = [];
  constructor(public cursor: number) {}

  add(r: VectorRow) {
    if (r.embedding.byteLength !== DIM*4) return false;
    const v = new Float32Array(r.embedding);
    if (!normalized(v) || !Number.isSafeInteger(r.row) || r.row <= 0 ||
        !["conversation","document","note"].includes(r.source)) return false;
    const slot = this.free.pop() ?? this.length++;
    if (slot >= MAX_ROWS) return false;
    this.rows[slot] = r.row;
    this.conversations[slot] = Number(r.source === "conversation");
    let coordinate = -1;
    for (let j=0; j<DIM; j++) {
      if (!v[j]) continue;
      if (coordinate !== -1) {
        coordinate = -1;
        break;
      }
      coordinate = j;
    }
    this.coordinate[slot] = coordinate;
    if (coordinate >= 0) this.value[slot] = v[coordinate];
    else (this.pages[slot>>8] ??= new PackedPage()).set(slot%PAGE,v);
    return true;
  }

  update(sql: SqlStorage, signature: string, cursor: number) {
    if (cursor === this.cursor) return true;
    const count = cursor-this.cursor;
    if (count<0 || count>MAX_CHANGES) return false;
    const changes = sql.exec<{k:number}>("SELECT k FROM memory_vector_changes WHERE seq>?",this.cursor).toArray();
    if (changes.length !== count) return false;
    const keys = new Set(changes.map(c=>c.k));
    for (const k of keys) {
      const slot = this.rows.indexOf(k);
      if (slot >= 0) { this.rows[slot] = 0; this.free.push(slot); }
    }
    for (const row of sql.exec<VectorRow>(`SELECT rowid AS row,embedding,source FROM memory_chunks
      WHERE rowid IN (SELECT value FROM json_each(?)) AND embed_sig=? AND embedding IS NOT NULL`,
      JSON.stringify([...keys]),signature)) if (!this.add(row)) return false;
    this.cursor = cursor;
    return true;
  }

  search(sql: SqlStorage, signature: string, q: Float32Array, scope: SearchScope, exclude: string | null,
         lexical: Map<number,number>) {
    const excluded = new Set<number>();
    if (exclude && scope !== "documents") for (const r of sql.exec<{row:number}>(
      "SELECT rowid AS row FROM memory_chunks WHERE conv_id=? AND source='conversation'",exclude)) excluded.add(r.row);
    const restrict = excluded.size > 0;
    const lower: Match[] = [], exact: Match[] = [];
    const upper = new Float64Array(this.pages.length ? this.length : 0);
    for (let i = 0; i < this.length; i++) {
      const row = this.rows[i];
      if (!row || (scope === "documents" && this.conversations[i]) ||
          (scope === "conversations" && !this.conversations[i]) || (restrict && excluded.has(row))) continue;
      const coordinate = this.coordinate[i];
      if (coordinate >= 0) {
        const score = q[coordinate]*this.value[i];
        if (score > MIN_SCORE) exact.push({row,score});
        if (lexical.size && lexical.has(row)) lexical.set(row,score);
        if (exact.length >= PAGE*2) reduce(exact);
      } else {
        const score = this.pages[i>>8].bounds(i%PAGE,q,upper,i);
        if (lexical.size && lexical.has(row)) upper[i] = Infinity;
        if (score > MIN_SCORE) lower.push({row,score});
        if (lower.length >= PAGE*2) reduce(lower);
      }
    }
    reduce(exact);
    if (!this.pages.length) return exact;
    lower.push(...exact);
    reduce(lower);
    // At least PAGE eligible rows score >= cutoff, or the normal minimum
    // applies. Refine every possible tie, including rows below the coarse K.
    const cutoff = lower[PAGE-1]?.score ?? MIN_SCORE;
    const ids: number[] = [];
    for (let i = 0; i < this.length; i++) {
      if (upper[i] < cutoff) continue;
      ids.push(this.rows[i]);
      if (ids.length > MAX_REFINE) return null;
    }
    for (let i=0; i<ids.length; i+=PAGE) {
      const batch = ids.slice(i,i+PAGE);
      let seen = 0;
      for (const r of sql.exec<{row:number;embedding:ArrayBuffer}>(`SELECT rowid AS row,embedding FROM memory_chunks
        WHERE rowid IN (SELECT value FROM json_each(?)) AND embed_sig=? AND embedding IS NOT NULL`,
        JSON.stringify(batch),signature)) {
        seen++;
        const score = VectorMath.dot(q,new Float32Array(r.embedding));
        if (lexical.has(r.row)) lexical.set(r.row,score);
        if (score > MIN_SCORE) exact.push({row:r.row,score});
      }
      if (seen !== batch.length) return null;
      reduce(exact);
    }
    return exact;
  }
}

// Limit the isolate to one ~28.7 MiB index. The eviction hook holds neither
// SqlStorage nor a profile. Access to index contents stays on the owning
// service. Dropping a lease cannot transfer an index to another owner.
let evict: (()=>void) | undefined;
export class QwenIndex {
  private index?: Index;
  private signature?: string;
  private owner?: WeakSet<SqlStorage>;
  readonly clear = () => {
    this.index = undefined;
    this.signature = undefined;
    if (evict === this.clear) evict = undefined;
  };

  search(sql: SqlStorage, signature: string, q: Float32Array, scope: SearchScope,
         exclude: string | null, stream: () => Iterable<VectorRow>, lexical: Map<number,number>) {
    if (!normalized(q)) return null;
    if (this.signature !== signature) this.clear();
    if (!this.owner?.has(sql)) {
      this.clear();
      watch(sql);
      this.owner = new WeakSet([sql]);
    }
    const cursor = sql.exec<{n:number}>("SELECT coalesce(max(seq),0) n FROM memory_vector_changes").one().n;
    if (this.index && !this.index.update(sql,signature,cursor)) this.clear();
    if (!this.index) {
      const n = sql.exec<{n:number}>("SELECT count(*) n FROM memory_chunks").one().n;
      if (n<=PAGE || n>MAX_ROWS) return null;
      evict?.();
      const index = new Index(cursor);
      for (const row of stream()) if (!index.add(row)) return null;
      this.index = index;
      this.signature = signature;
      evict = this.clear;
    }
    return this.index.search(sql,signature,q,scope,exclude,lexical);
  }
}
