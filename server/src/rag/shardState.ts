import { ShardIndex } from "./shardIndex";

export type Stamp={owner:string;room:string;model:string;generation:number};
export type PageRow={rowid:number;id:string;vector:ArrayBuffer;until:number};
export type Ticket=Stamp & {request:string;subject:string;expires:number;denied:string[];query:Float32Array};
export const PAGE_SIZE=256;
// Up to 24 leading vector hits can already be lexical candidates. Preserve
// twelve independent semantic hits even when all 24 overlap in one room.
export const EXACT_LIMIT=24+12;
export function shardName(owner:string,room:string){return JSON.stringify(["mrag-v1",owner,room]);}
export function same(a:Stamp,b:Stamp){
  return a.generation===b.generation && a.owner===b.owner && a.room===b.room && a.model===b.model;
}
function ensure(ok:unknown):asserts ok {if(!ok)throw Error("invalid partition request");}

// Ephemeral, internal only. No source text or persisted replica. A cold
// object requires a full contiguous rebuild before it can return any hits.
export class ShardState {
  private latest?:Stamp;
  private used=new Map<string,number>();
  private snapshot?: {stamp:Stamp;index:ShardIndex;ids:Map<number,string>;after:number;ready:boolean;until:number};
  constructor(private name:string) {}
  private validate(s:Stamp) {
    ensure(s.owner && s.room && s.model && this.name===shardName(s.owner,s.room));
    ensure(Number.isSafeInteger(s.generation)&&s.generation>0);
  }
  progress(s:Stamp) {
    this.validate(s);
    const x=this.snapshot;
    if(this.latest && this.latest.generation>=s.generation)ensure(same(this.latest,s));
    this.latest={...s};
    if(x && !same(x.stamp,s))this.snapshot=undefined;
    return x && same(x.stamp,s)?{after:x.after,ready:x.ready,count:x.index.size}:{after:0,ready:false,count:0};
  }
  append(s:Stamp,after:number,rows:PageRow[],last:boolean) {
    const p=this.progress(s);
    ensure(!p.ready && after===p.after && rows.length<=PAGE_SIZE && (last || rows.length===PAGE_SIZE));
    if(!after)this.snapshot={stamp:{...s},index:new ShardIndex(1024),ids:new Map(),after:0,ready:false,until:Infinity};
    const x=this.snapshot!;
    try {
      for(const row of rows){
        ensure(row.rowid>x.after && row.id && Number.isSafeInteger(row.until) && row.until>=0);
        x.index.set(row.rowid,new Float32Array(row.vector));
        x.ids.set(row.rowid,row.id);
        x.after=row.rowid;
        if(row.until)x.until=Math.min(x.until,row.until);
      }
      x.ready=last;
    }catch(e){this.snapshot=undefined;throw e;}
    return this.progress(s);
  }
  search(t:Ticket) {
    this.validate(t);
    const now=Date.now();
    ensure(t.subject && t.request && t.expires>now && t.expires<=now+5000 && t.denied.length<=50000);
    const x=this.snapshot;
    if(!x?.ready || !same(t,x.stamp) || x.until<=now)return null;
    if(this.used.size>=512)for(const [id,until] of this.used)if(until<=now)this.used.delete(id);
    ensure(!this.used.has(t.request) && this.used.size<4096);
    this.used.set(t.request,t.expires);
    const denied=new Set(t.denied);
    const allowed=!denied.size?()=>true:(row:number)=>{const id=x.ids.get(row);return !!id && !denied.has(id);};
    const hits=x.index.candidates(t.query,allowed,x.index.exact?EXACT_LIMIT:256);
    ensure(t.expires>Date.now() && x.until>Date.now());
    return {request:t.request,subject:t.subject,stamp:x.stamp,exact:x.index.exact,hits};
  }
}
