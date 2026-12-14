import { sha256 } from "../oidc";
import { PAGE_SIZE, shardName, same, type Stamp } from "../rag/shardState";
import type { RetrievalShard } from "../rag/retrievalShard";
import { refine, type ShardHit } from "../rag/shardIndex";
import { automatic, eligible, indexGeneration, shardPage } from "./knowledgeIndex";
import { check } from "./spaceError";
import type { SemanticProvider } from "./knowledge";

type Query=Parameters<SemanticProvider>[0];
const stale="知识或权限已更新，请重新提问";

export class ShardCoordinator {
  private building=new Map<string,Promise<boolean>>();
  constructor(private db:SqlStorage,private ns:DurableObjectNamespace<RetrievalShard>,private owner:string) {}
  private current(generation:number) {
    check(generation>0 && generation===indexGeneration(this.db),stale,409);
  }
  private stub(room:string) {return this.ns.getByName(shardName(this.owner,room));}
  async advance(room:string,signature:string,generation:number) {
    const model=await sha256(signature);
    const key=JSON.stringify([room,model,generation]);
    const prior=this.building.get(key);
    if(prior)return prior;
    const work=this.page({owner:this.owner,room,model,generation},signature);
    this.building.set(key,work);
    try{return await work;}finally{this.building.delete(key);}
  }
  private async page(s:Stamp,signature:string) {
    this.current(s.generation);
    const stub=this.stub(s.room);
    const p=await stub.progress(s);
    this.current(s.generation);
    if(p.ready)return true;
    const page=shardPage(this.db,s.room,signature,p.after,PAGE_SIZE);
    if(page.missing || p.count+page.rows.length>50000)return false;
    const done=page.rows.length<PAGE_SIZE;
    this.current(s.generation);
    const ack=await stub.append(s,p.after,page.rows,done);
    this.current(s.generation);
    check(ack.count===p.count+page.rows.length && ack.ready===done,stale,409);
    return done;
  }
  private refineRoom(q:Query,room:string,hits:ShardHit[]) {
    if(!hits.length)return [];
    const rows=this.db.exec<{rowid:number;vector:ArrayBuffer}>(`SELECT p.rowid AS rowid,p.vector
      FROM json_each(?) r CROSS JOIN team_passages p ON p.rowid=r.value
      CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON s.id=i.space
      WHERE i.space=? AND s.archived=0 AND p.signature=? AND p.vector IS NOT NULL
      AND i.id NOT IN (SELECT value FROM json_each(?)) AND ${eligible} AND ${automatic}`,
      JSON.stringify(hits.map(h=>h.rowid)),room,q.signature,JSON.stringify(q.denied)).toArray();
    check(rows.length===hits.length,stale,409);
    return refine(q.query,rows.map(r=>({rowid:r.rowid,vector:new Float32Array(r.vector)})),()=>true);
  }
  provider(actor:string,validate:()=>void,shadow:boolean,
      observe?:(result:{hits:ShardHit[];exact:boolean})=>void):SemanticProvider {
    return async q=>{
      if(!actor || !this.owner || q.query.length!==1024 || q.rooms.length>16 ||
          !q.rooms.length || !q.generation || q.denied.length>50000)return null;
      const rooms=[...new Set(q.rooms)];
      const request=crypto.randomUUID(),expires=Date.now()+4000;
      const [model,subject]=await Promise.all([sha256(q.signature),sha256(JSON.stringify([actor,request,rooms,q.denied,"read"]))]);
      const guard=()=>{
        q.signal.throwIfAborted();
        check(Date.now()<expires,stale,409);
        this.current(q.generation);
        validate();
      };
      guard();
      const parts=await Promise.all(rooms.map(async room=>{
        const stamp={owner:this.owner,room,model,generation:q.generation};
        const res=await this.stub(room).search({...stamp,request,subject,expires,query:q.query,denied:q.denied});
        if(!res)return null;
        check(res.request===request && res.subject===subject && same(stamp,res.stamp) &&
          typeof res.exact==="boolean" && res.hits.length<=(res.exact?32:256),stale,409);
        return {room,exact:res.exact,hits:res.hits};
      }));
      guard();
      if(parts.some(p=>!p))return null;
      const seen=new Set<number>(),hits:ShardHit[]=[];
      let exact=true;
      for(const p of parts){
        if(!p)return null;
        for(const h of p.hits){
          check(Number.isSafeInteger(h.rowid) && h.rowid>0 && !seen.has(h.rowid) &&
            Number.isFinite(h.score) && Math.abs(h.score)<=1.00001,stale,409);
          seen.add(h.rowid);
        }
        exact &&= p.exact;
        hits.push(...(p.exact?p.hits:this.refineRoom(q,p.room,p.hits)));
      }
      guard();
      hits.sort((a,b)=>b.score-a.score||a.rowid-b.rowid);
      const result={hits:hits.slice(0,32),exact};
      observe?.(result);
      return shadow||!exact ? null : result;
    };
  }
}
