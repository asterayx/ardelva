import type { KnowledgeChunk } from "./model";

type Row = { key:number; chunk:KnowledgeChunk; vector:Float32Array|null; sig:string|null };
const MAX_ROWS=256, MAX_BYTES=512*1024;

// Opt-in, one owner per instance. No result, query or vector caching.
// The caller supplies the committed log witness, never an untrusted value.
export class ChunkWindow {
  private readonly hot=new Map<number,{chunk:KnowledgeChunk;bytes:number}>();
  private bytes=0;
  private witness?:string;
  private until=0;

  read(ids:Set<number>, stamp:()=>string|undefined, load:(keys:Set<number>)=>Row[]) {
    const token=stamp(), now=Date.now();
    if (!token || token!==this.witness || now>=this.until) {
      this.hot.clear();
      this.bytes=0;
      this.witness=token;
      this.until=now+15000;
    }
    if (!token) return load(ids);
    const rows:Row[]=[], missing=new Set<number>();
    for(const key of ids){
      const entry=this.hot.get(key);
      if(!entry){ missing.add(key); continue; }
      this.hot.delete(key);
      this.hot.set(key,entry);
      rows.push({key,chunk:{...entry.chunk},vector:null,sig:null});
    }
    const fresh=missing.size ? load(missing) : [];
    if(stamp()!==token) {
      this.hot.clear();
      this.bytes=0;
      this.witness=undefined;
      return load(ids);
    }
    for(const {key,chunk:c} of fresh) {
      // Upper bound on UTF-16 payload plus a fixed metadata allowance.
      const bytes=256+2*(c.id.length+c.sourceID.length+c.source.length+
        (c.convID?.length??0)+c.title.length+c.content.length+c.context.length);
      if(bytes>MAX_BYTES) continue;
      while(this.hot.size>=MAX_ROWS || this.bytes+bytes>MAX_BYTES){
        const oldest=this.hot.keys().next().value!;
        this.bytes-=this.hot.get(oldest)!.bytes;
        this.hot.delete(oldest);
      }
      this.hot.set(key,{chunk:{...c},bytes});
      this.bytes+=bytes;
    }
    // Match SQL ORDER BY rowid, including tie order during fusion.
    return rows.concat(fresh).sort((a,b)=>a.key-b.key);
  }
}
