// Optional, per-owner index. Scores used in fusion always come from the exact
// vector. The packed representation is only allowed to rule out non-winners.
import type { SearchScope } from "./model";
import { VectorMath } from "./retrieval";
import { readSnapshot, writeSnapshot, type SnapshotConfig, type SnapshotKey } from "./indexSnapshot";
import { personalSimd } from "./personalSimd";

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
  // The SQLite sequence may be reused after a rollback. Keep a random
  // witness for each retained prefix, including the position immediately
  // preceding the log. Old writers still append to the two-column log.
  sql.exec(`CREATE TABLE IF NOT EXISTS memory_vector_marks(seq INTEGER PRIMARY KEY, nonce TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS memory_vector_witness AFTER INSERT ON memory_vector_changes BEGIN
      INSERT OR REPLACE INTO memory_vector_marks VALUES(NEW.seq,hex(randomblob(16)));
      DELETE FROM memory_vector_marks WHERE seq=NEW.seq-${MAX_CHANGES+1};
    END;`);
  sql.exec(`INSERT OR IGNORE INTO memory_vector_marks
    SELECT coalesce(max(seq),0),hex(randomblob(16)) FROM memory_vector_changes`);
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
  readonly codes = new Uint8Array(PAGE * DIM / 2);
  readonly scales = new Uint8Array(PAGE * DIM / BLOCK);
  readonly error = new Float64Array(PAGE);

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

  projection(i: number, q: Float32Array) {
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
    return dot;
  }

  bounds(i:number, dot:number, upper:Float64Array, slot:number) {
    upper[slot] = dot + this.error[i];
    return dot - this.error[i];
  }
}

// One isolate can run many user objects. Account only allocated typed-array
// bytes, not the worst case of a dense 50k corpus per user. The LRU holds
// opaque eviction callbacks, never SqlStorage handles or a shared lookup key.
const MAX_BYTES = 32 * 1024**2;
const MAX_OWNERS = 64;
const leases = new Map<()=>void,number>();
let assigned = 0;

function release(drop: ()=>void) {
  assigned -= leases.get(drop) ?? 0;
  leases.delete(drop);
}

function reserve(drop: ()=>void, extra = 0) {
  const bytes = (leases.get(drop) ?? 0) + extra;
  release(drop);
  while (leases.size && (assigned + bytes > MAX_BYTES || leases.size >= MAX_OWNERS))
    leases.keys().next().value!();
  leases.set(drop,bytes);
  assigned += bytes;
}

class Index {
  private rows: Uint32Array;
  private conversations: Uint8Array;
  private coordinate: Int16Array;
  private value: Float32Array;
  private pages: PackedPage[] = [];
  private length = 0;
  private free = -1;
  constructor(public cursor: number, n: number, private readonly drop: ()=>void) {
    const capacity = Math.min(n + PAGE, MAX_ROWS);
    this.rows = new Uint32Array(capacity);
    this.conversations = new Uint8Array(capacity);
    this.coordinate = new Int16Array(capacity);
    this.value = new Float32Array(capacity);
    reserve(drop,this.rows.byteLength + this.conversations.byteLength +
      this.coordinate.byteLength + this.value.byteLength);
  }

  private packed(page:number) {
    if (!this.pages[page]) {
      reserve(this.drop, PAGE*(DIM/2 + DIM/BLOCK + 8));
      this.pages[page] = new PackedPage();
    }
    return this.pages[page];
  }

  // Preserve exact float bits, especially the Float64 error bound used
  // when deciding which dense rows require authoritative refinement.
  private parts(page:number,count:number,dense:boolean) {
    const start=page*PAGE,end=start+count;
    const parts:ArrayBufferView[]=[this.rows.subarray(start,end), this.conversations.subarray(start,end),
      this.coordinate.subarray(start,end), this.value.subarray(start,end)];
    if (dense) {
      const p=this.packed(page);
      parts.push(p.codes.subarray(0,count*DIM/2),p.scales.subarray(0,count*DIM/BLOCK),p.error.subarray(0,count));
    }
    return parts.map(v=>new Uint8Array(v.buffer,v.byteOffset,v.byteLength));
  }

  restore(sql:SqlStorage,key:SnapshotKey) {
    this.length=readSnapshot(sql,key,(page,count,data)=>{
      const dense=data.length===count*(11+DIM/2+DIM/BLOCK+8);
      if (!dense && data.length!==count*11) return false;
      let offset=0;
      for (const part of this.parts(page,count,dense)) {
        part.set(data.subarray(offset,offset+part.length));
        offset+=part.length;
      }
      let packed=false;
      for (let j=0;j<count;j++) {
        const i=page*PAGE+j,coord=this.coordinate[i],value=this.value[i];
        if (!this.rows[i] || (i && this.rows[i]<=this.rows[i-1]) ||
            this.conversations[i]>1 || coord < -1 || coord>=DIM) return false;
        if (coord===-1) {
          if (!dense || value!==0) return false;
          const error=this.pages[page].error[j];
          if (!Number.isFinite(error) || error<1e-9) return false;
          packed=true;
        } else if (!(value*value>=0.999 && value*value<=1.001)) return false;
      }
      return dense===packed;
    });
    return this.length>0;
  }

  // Called only immediately after a full, ordered source scan. A mutated
  // instance may contain deleted slots and must never become a snapshot.
  persist(sql:SqlStorage,key:SnapshotKey) {
    if (this.free!==-1) return;
    writeSnapshot(sql,key,this.length,(page,count)=>{
      const parts=this.parts(page,count,!!this.pages[page]);
      const data=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));
      let offset=0;
      for (const part of parts) {
        data.set(part,offset);
        offset+=part.length;
      }
      return data;
    });
  }

  add(r: VectorRow) {
    if (r.embedding.byteLength !== DIM*4) return false;
    const v = new Float32Array(r.embedding);
    if (!normalized(v) || !Number.isSafeInteger(r.row) || r.row <= 0 || r.row > 0xffffffff ||
        !["conversation","document","note"].includes(r.source)) return false;
    // Deleted slots form a free list in the now unused value cells. All
    // indices up to MAX_ROWS are exactly representable in Float32.
    const slot = this.free < 0 ? this.length++ : this.free;
    if (slot >= this.rows.length) return false;
    if (this.free >= 0) this.free = this.value[slot];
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
    else {
      this.packed(Math.floor(slot/PAGE)).set(slot%PAGE,v);
    }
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
      if (slot >= 0) {
        this.rows[slot] = 0;
        this.value[slot] = this.free;
        this.free = slot;
      }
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
    const simd=this.pages.length ? personalSimd() : undefined;
    const eligible = new Uint8Array(PAGE);
    try {
      simd?.prepare(q,STEPS);
      for (let start=0;start<this.length;start+=PAGE) {
        const end=Math.min(start+PAGE,this.length);
        let count=0;
        for (let i=start;i<end;i++) {
          const row = this.rows[i];
          if (!row || (scope === "documents" && this.conversations[i]) ||
              (scope === "conversations" && !this.conversations[i]) || (restrict && excluded.has(row))) continue;
          const coordinate = this.coordinate[i];
          if (coordinate < 0) {
            eligible[count++]=i-start;
            continue;
          }
          const score = q[coordinate]*this.value[i];
          if (score > MIN_SCORE) exact.push({row,score});
          if (lexical.size && lexical.has(row)) lexical.set(row,score);
          if (exact.length >= PAGE*2) reduce(exact);
        }
        if (!count) continue;
        const page=this.pages[start/PAGE];
        const dots=simd?.project(page.codes,page.scales,eligible,count);
        for (let j=0;j<count;j++) {
          const offset=eligible[j], i=start+offset, row=this.rows[i];
          const dot=dots ? dots[j] : page.projection(offset,q);
          if (!Number.isFinite(dot)) return null;
          const score = page.bounds(offset,dot,upper,i);
          if (lexical.size && lexical.has(row)) upper[i] = Infinity;
          if (score > MIN_SCORE) lower.push({row,score});
          if (lower.length >= PAGE*2) reduce(lower);
        }
      }
    } catch (error) {
      if (!simd) throw error;
      return null; // trap: discard the incomplete screen; run full precision
    } finally {
      simd?.clear();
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

export class QwenIndex {
  constructor(private readonly snapshot?:SnapshotConfig) {}
  private index?: Index;
  private signature?: string;
  private witness?: string;
  private owner?: WeakSet<SqlStorage>;
  readonly clear = () => {
    this.index = undefined;
    this.signature = undefined;
    this.witness = undefined;
    release(this.clear);
  };

  search(sql: SqlStorage, signature: string, q: Float32Array, scope: SearchScope,
         exclude: string | null, stream: () => Iterable<VectorRow>, lexical: Map<number,number>) {
    if (!normalized(q)) return null;
    const index=this.prepare(sql,signature,stream);
    return index ? index.search(sql,signature,q,scope,exclude,lexical) : null;
  }

  // No question is used. Discard the in-memory index so the next reader
  // must validate the checkpoint against its current authoritative source.
  stageSnapshot(sql:SqlStorage,signature:string,stream:()=>Iterable<VectorRow>) {
    if (!this.snapshot) return false;
    try { return this.prepare(sql,signature,stream)!==null; }
    finally { this.clear(); }
  }

  private prepare(sql:SqlStorage,signature:string,stream:()=>Iterable<VectorRow>) {
    if (this.signature !== signature) this.clear();
    if (!this.owner?.has(sql) || !sql.exec(
        "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memory_vector_witness'").toArray().length) {
      this.clear();
      watch(sql);
      this.owner = new WeakSet([sql]);
    }
    const {cursor,nonce,prior}=sql.exec<{cursor:number;nonce:string|null;prior:string|null}>(`
      SELECT cursor,(SELECT nonce FROM memory_vector_marks WHERE seq=cursor) nonce,
        (SELECT nonce FROM memory_vector_marks WHERE seq=?) prior
      FROM (SELECT coalesce(max(seq),0) cursor FROM memory_vector_changes)`,this.index?.cursor??-1).one();
    if (!nonce) { this.clear(); return null; }
    // Verify the previous prefix even if the new cursor advanced further.
    // A partially applied incremental update cannot survive a failed read.
    try {
      if (this.index && (this.witness!==prior || !this.index.update(sql,signature,cursor))) this.clear();
    } catch (error) {
      this.clear();
      throw error;
    }
    if (!this.index) {
      // Keep the cheap count and existing snapshot sizing for small stores.
      // Extra lexical-only rows must not disable the 50k vector index.
      let n = sql.exec<{n:number}>("SELECT count(*) n FROM memory_chunks").one().n;
      if (n > MAX_ROWS) n = sql.exec<{n:number}>(
        "SELECT count(*) n FROM memory_chunks WHERE embedding IS NOT NULL AND embed_sig=?",signature).one().n;
      if (n<=PAGE || n>MAX_ROWS) return null;
      try {
        const key=this.snapshot && {...this.snapshot,cursor,nonce,signature,rows:n};
        let index = new Index(cursor,n,this.clear);
        if (!key || !index.restore(sql,key)) {
          if (key) {
            // No partially read slots may survive a failed integrity check.
            release(this.clear);
            index=new Index(cursor,n,this.clear);
          }
          for (const row of stream()) if (!index.add(row)) return null;
          if (key) index.persist(sql,key);
        }
        this.index = index;
        this.signature = signature;
      } finally {
        if (!this.index) release(this.clear);
      }
    } else reserve(this.clear);
    this.witness=nonce;
    return this.index;
  }
}
