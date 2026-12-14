// Derived candidates only. The owner binds this index to one model signature
// and epoch, owns ACLs and Float32 originals, and rechecks them on every use.
export type ShardHit = { rowid: number; score: number };
type Allowed = (rowid: number) => boolean;
const DENSE = 255;
const PAGE = 128;
const MAX_BYTES = 28 * 1024 * 1024;

function checkRow(rowid: number) {
  if (!Number.isSafeInteger(rowid) || rowid <= 0) throw new RangeError("invalid shard rowid");
}

function norm(v: Float32Array, dimensions: number) {
  if (v.length !== dimensions || !dimensions) throw new RangeError("invalid shard dimensions");
  let sum = 0;
  for (let i = 0; i < dimensions; i++) sum += v[i] * v[i];
  if (!(sum > 0) || !Number.isFinite(sum)) throw new RangeError("invalid shard vector");
  return Math.sqrt(sum);
}

function earlier(a: ShardHit, b: ShardHit) {
  return a.score > b.score || (a.score === b.score && a.rowid < b.rowid);
}

// The root is the worst retained match. Do not allocate an object per row.
class Best {
  heap: ShardHit[] = [];
  constructor(private limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50000) throw new RangeError("invalid shard limit");
  }
  add(rowid: number, score: number) {
    const heap = this.heap;
    if (heap.length < this.limit) {
      let i = heap.length;
      const next = {rowid, score};
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (!earlier(heap[parent], next)) break;
        heap[i] = heap[parent];
        i = parent;
      }
      heap[i] = next;
      return;
    }
    const root = heap[0];
    if (score < root.score || (score === root.score && rowid >= root.rowid)) return;
    root.rowid = rowid;
    root.score = score;
    let i = 0;
    for (;;) {
      let child = i * 2 + 1;
      if (child >= heap.length) break;
      if (child + 1 < heap.length && earlier(heap[child], heap[child+1])) child++;
      if (!earlier(root, heap[child])) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = root;
  }
  finish() {
    return this.heap.sort((a,b) => b.score - a.score || a.rowid - b.rowid);
  }
}

// Four bits per coordinate. A nonlinear grid gives finer resolution near
// zero without clipping rare high-magnitude coordinates. No corpus training.
const levels = [0,1,2,3,5,7,10,15,0,-1,-2,-3,-5,-7,-10,-15];
function code(v: number) {
  const a = Math.abs(v);
  return (v < 0 ? 8 : 0) + (a < 0.5 ? 0 : a < 1.5 ? 1 : a < 2.5 ? 2 :
    a < 4 ? 3 : a < 6 ? 4 : a < 8.5 ? 5 : a < 12.5 ? 6 : 7);
}

// Each byte scores two consecutive coordinates, with the original query
// (no query quantization). Padding is zero even for odd dimensions.
function lookup(query: Float32Array, stride: number, length: number) {
  const table = new Float32Array(stride * 256);
  for (let i = 0; i < query.length; i += 2) {
    const a = query[i]/length, b = (query[i+1] ?? 0)/length;
    for (let j = 0; j < 256; j++)
      table[i*128+j] = a * levels[j&15] + b * levels[j>>4];
  }
  return table;
}

function page(bytes: number) {
  const codes = new Uint8Array(bytes);
  return {codes, index: new Uint16Array(codes.buffer), value: new Float32Array(codes.buffer)};
}

export class ShardIndex {
  private slots = new Map<number,number>();
  private free: number[] = [];
  private used = 0;
  private dense = 0;
  private stride: number;
  private ids: Float64Array;
  private count: Uint8Array;
  private scale: Float64Array;
  private single: Uint16Array;
  private pages: ReturnType<typeof page>[] = [];

  constructor(readonly dimensions: number, private maxRows = 50000) {
    if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 4096 ||
        !Number.isInteger(maxRows) || maxRows < 1 || maxRows > 50000)
      throw new RangeError("invalid shard shape");
    // One slot holds either sparse (index, float) pairs or dense nibble codes.
    this.stride = Math.max(8, Math.ceil(dimensions / 8) * 4);
    if (Math.ceil(maxRows/PAGE)*PAGE*this.stride + 19*maxRows > MAX_BYTES)
      throw new RangeError("reduce shard rows for this dimension");
    this.ids = new Float64Array(maxRows);
    this.count = new Uint8Array(maxRows);
    this.scale = new Float64Array(maxRows);
    this.single = new Uint16Array(maxRows);
  }

  get size() { return this.slots.size; }
  get exact() { return this.dense === 0; }
  /** Allocated typed-array backing stores. Map, JS heap and request scratch excluded. */
  get bytes() {
    return this.ids.byteLength + this.count.byteLength + this.scale.byteLength +
      this.single.byteLength + this.pages.reduce((n,p)=>n+p.codes.byteLength,0);
  }

  set(rowid: number, vector: Float32Array) {
    checkRow(rowid);
    const length = norm(vector,this.dimensions);
    let peak = 0, count = 0, last = 0;
    for (let i=0; i<vector.length; i++) {
      const x=vector[i];
      if (x !== 0) { count++; last=i; peak=Math.max(peak,Math.abs(x)); }
    }
    let slot = this.slots.get(rowid);
    if (slot === undefined) {
      if (this.size >= this.maxRows) throw new RangeError("shard is full");
      slot = this.free.pop() ?? this.used++;
      this.slots.set(rowid,slot);
      this.ids[slot] = rowid;
    }
    if (this.count[slot] === DENSE) this.dense--;
    if (this.count[slot] > 1 && count < DENSE && (count === 1 || count*6 <= this.stride)) {
      const begin = slot%PAGE*this.stride;
      this.pages[Math.floor(slot/PAGE)].codes.fill(0, begin, begin+this.stride);
    }
    if (count === 1) {
      this.single[slot] = last;
      this.scale[slot] = Math.sign(vector[last]);
      this.count[slot] = 1;
      return;
    }
    const p = this.pages[Math.floor(slot/PAGE)] ??= page(this.stride*PAGE);
    const start = slot%PAGE*this.stride;
    if (count < DENSE && count*6 <= this.stride) {
      // Split the slot into aligned Float32 weights and Uint16 indices.
      let j=0;
      for (let i=0; i<vector.length; i++) if (vector[i] !== 0) {
        p.index[start/2+count*2+j]=i;
        p.value[start/4+j++]=vector[i];
      }
      this.count[slot]=count;
      this.scale[slot]=1/length;
    } else {
      const gain=15/peak;
      let sum=0;
      for (let j=0; j<this.stride; j++) {
        const a=code((vector[2*j]??0)*gain);
        const b=code((vector[2*j+1]??0)*gain);
        p.codes[start+j]=a|(b<<4);
        sum+=levels[a]*levels[a]+levels[b]*levels[b];
      }
      this.count[slot]=DENSE;
      this.scale[slot]=1/Math.sqrt(sum);
      this.dense++;
    }
  }

  delete(rowid: number) {
    const slot=this.slots.get(rowid);
    if (slot === undefined) return false;
    this.slots.delete(rowid);
    if (this.count[slot] === DENSE) this.dense--;
    this.ids[slot]=this.count[slot]=this.single[slot]=this.scale[slot]=0;
    const start=slot%PAGE*this.stride;
    this.pages[Math.floor(slot/PAGE)]?.codes.fill(0,start,start+this.stride);
    this.free.push(slot);
    return true;
  }

  candidates(query: Float32Array, allowed: Allowed, limit = 256): ShardHit[] {
    const qnorm=norm(query,this.dimensions);
    const best=new Best(limit);
    const stride=this.stride;
    let table: Float32Array | undefined;
    for (let i=0; i<this.used; i++) {
      const rowid=this.ids[i];
      if (!rowid || !allowed(rowid)) continue;
      const count=this.count[i];
      if (count === 1) {
        best.add(rowid,query[this.single[i]]*this.scale[i]/qnorm);
        continue;
      }
      const p=this.pages[Math.floor(i/PAGE)];
      const offset=i%PAGE*stride;
      let dot=0;
      if (count === DENSE) {
        const t=table ??= lookup(query,stride,qnorm);
        const bytes=p.codes;
        for (let j=0; j<stride; j+=4) {
          const base=j*256, k=offset+j;
          dot+=t[base+bytes[k]] + t[base+256+bytes[k+1]] +
            t[base+512+bytes[k+2]] + t[base+768+bytes[k+3]];
        }
      } else {
        for (let j=0; j<count; j++)
          dot+=query[p.index[offset/2+count*2+j]]*p.value[offset/4+j];
        dot/=qnorm;
      }
      best.add(rowid,dot*this.scale[i]);
    }
    return best.finish();
  }
}

/** The owner supplies the current Float32 rows for selected candidates. */
export function refine(query: Float32Array, rows: Iterable<{rowid:number;vector:Float32Array}>,
    allowed: Allowed, limit = 32): ShardHit[] {
  const qnorm=norm(query,query.length);
  const best=new Best(limit);
  for (const row of rows) {
    checkRow(row.rowid);
    if (!allowed(row.rowid)) continue;
    const v=row.vector;
    const len=norm(v,query.length);
    let dot=0;
    for (let i=0; i<v.length; i++) dot+=query[i]*v[i];
    best.add(row.rowid,dot/len/qnorm);
  }
  return best.finish();
}
