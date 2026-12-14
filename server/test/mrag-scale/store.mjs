// Test-only binding. Mount only behind the isolated synthetic benchmark.
// Each stage uses new DO names, one per user and one shared organization.
import { DurableObject } from "cloudflare:workers";
import { seed, config, model, code, rooms, vector, fixtureSignature } from "../mrag-capacity/fixture.mjs";
import { MemoryDB } from "../../src/memory/db.ts";
import { MemoryService } from "../../src/memory/service.ts";
import { ShardCoordinator } from "../../src/org/shardCoordinator.ts";
import { candidates,rankPassages } from "../../src/org/knowledge.ts";
import { indexGeneration, KnowledgeIndex } from "../../src/org/knowledgeIndex.ts";
import { folderRank,excluded } from "../../src/org/documentAccess.ts";

const signature=fixtureSignature("org");
const question=i=>code(i)+" 对应的验收回款节点是什么？";
const base=user=>1000000+user*100000;
function check(ok){ if(!ok)throw Error("synthetic benchmark invariant failed"); }

export class BenchStore extends DurableObject {
  get db(){return this.ctx.storage.sql;}
  get shards(){
    return this.coordinator ??= new ShardCoordinator(this.db,this.env.SHARDS,this.ctx.id.toString());
  }
  get service(){
    if(!this.memory){
      this.memory=new MemoryService({sql:this.db,experimentalQwenIndex:true,config:()=>config,
        secret:async()=>"",timeZone:()=>"UTC",changed(){},note(){}});
      this.memory.init();
    }
    return this.memory;
  }
  async fetch(req) {
    if(req.method!=="POST") return new Response(null,{status:405});
    const input=await req.json();
    const {op,domain,user=0,index=0,size}=input;
    const first=!this.touched;
    this.touched=true;
    if(op==="clear"){
      await this.ctx.storage.deleteAll();
      this.memory=this.coordinator=undefined;
      return Response.json({ok:true,done:true});
    }
    const personal=domain==="personal";
    check(personal || domain==="org");
    check(Number.isSafeInteger(user) && user>=0 && user<50 && Number.isSafeInteger(index) && index>=0);
    check(Number.isSafeInteger(size) && size>=100 && size%100===0 && size<=(personal?50000:500000));
    const owner=personal?user:-1;
    if(op==="seed") return Response.json(this.ctx.storage.transactionSync(()=>{
      this.db.exec("CREATE TABLE IF NOT EXISTS bench(slot INTEGER PRIMARY KEY,owner INTEGER,total INTEGER,cursor INTEGER,probe TEXT)");
      this.db.exec("INSERT OR IGNORE INTO bench VALUES(1,?,?,0,NULL)",owner,size);
      const {cursor}=this.bound(owner,size);
      const count=Math.min(200,size-cursor);
      if(count) {
        seed(this.db,domain,cursor,count,user);
        this.db.exec("UPDATE bench SET cursor=? WHERE slot=1",cursor+count);
      }
      return {done:cursor+count===size,cursor:cursor+count};
    }));
    const state=this.bound(owner,size);
    check(state.cursor===size);
    if(op==="prepare") return Response.json({done:personal || await this.prepare()});
    if(op==="verify"){
      const {count}=this.db.exec(personal?"SELECT count(*) count FROM memory_chunks":"SELECT count(*) count FROM team_passages").one();
      const table=personal?"memory_chunks":"team_passages";
      const ready=!this.db.exec("SELECT 1 FROM "+table+"_fts_pending LIMIT 1").toArray().length;
      const bytes=this.db.databaseSize;
      return Response.json({ok:ready && !state.probe && count===size,count,bytes,overLimit:bytes>=1e10});
    }
    if(op==="revoke") return Response.json(personal?await this.personalProbe(user):await this.orgProbe(user,index,state.probe));
    check(!state.probe);
    if(op==="query"){
      const before=performance.now();
      const result=personal
        ? await this.personal(user,(index*7919+17)%size)
        : await this.organization(user,10+(index*7919+17)%(size-10));
      return Response.json({...result,serviceMs:performance.now()-before,cold:first});
    }
    return Response.json({ok:false},{status:400});
  }
  bound(owner,size) {
    const row=this.db.exec("SELECT owner,total,cursor,probe FROM bench WHERE slot=1").one();
    check(row.owner===owner && row.total===size);
    return row;
  }
  async prepare(){
    const generation=indexGeneration(this.db);
    const done=await Promise.all(rooms.map(room=>this.shards.advance(room,signature,generation)));
    return done.every(Boolean) && indexGeneration(this.db)===generation;
  }
  async personal(user,target) {
    const prefix="u"+user+"-";
    const {hits,degraded}=await this.service.search(question(base(user)+target),
      {useRerank:false,limit:6,signal:AbortSignal.timeout(4000)});
    const hit=hits.find(h=>h.chunk?.id===prefix+"c"+target);
    const forbidden=hits.some(h=>!h.chunk?.id.startsWith(prefix+"c") ||
      !h.chunk.content.startsWith(code(base(user)+Number(h.chunk.id.slice(prefix.length+1)))+" "));
    return {found:!!hit,forbidden,partial:!!degraded || (hit?!(hit.vector>0.99):!hits.some(h=>h.vector>=0))};
  }
  async personalProbe(user) {
    const before=await this.personal(user,17);
    const db=new MemoryDB(this.db);
    db.deleteChunks("u"+user+"-s17","note");
    let during;
    try { during=await this.personal(user,17); }
    finally { seed(this.db,"personal",17,1,user); }
    const after=await this.personal(user,17);
    return {done:true,before:before.found && !before.partial,denied:!during.found && !during.partial,
      restored:after.found && !after.partial,forbidden:before.forbidden || during.forbidden || during.found || after.forbidden};
  }
  access(actor) {
    const scope=this.db.exec("SELECT * FROM spaces WHERE archived=0").toArray()
      .filter(s=>folderRank(this.db,s,actor)>=0).map(s=>s.id);
    check(scope.length===rooms.length);
    return {scope,denied:excluded(this.db,actor)};
  }
  async organization(user,target){
    const actor="reader"+user,query=question(target);
    const {scope,denied}=this.access(actor);
    const generation=indexGeneration(this.db);
    const guard=()=>check(generation===indexGeneration(this.db));
    const validate=rows=>{
      guard();
      check(!rows.some(r=>denied.includes(r.id) || !scope.includes(r.space) || r.rev!==2));
    };
    const batch=this.ctx.storage.transactionSync(()=>candidates(this.db,scope,query,denied));
    validate(batch.docs);
    let exact=false;
    const provider=this.shards.provider(actor,guard,false,r=>{exact=r.exact && r.hits.length>0;});
    const result=await rankPassages(this.db,batch.docs,query,config,async()=>"",validate,scope,denied,
      batch.complete,AbortSignal.timeout(4000),8192,provider);
    validate(result.sources);
    const now=this.access(actor);
    const forbidden=result.sources.some(s=>now.denied.includes(s.id)||!now.scope.includes(s.space));
    const id="d"+Math.floor(target/10);
    return {found:result.sources.some(s=>s.id===id && s.part===target%10 && s.text.includes(code(target))),
      forbidden,partial:!!(batch.partial || result.partial || !exact || !result.methods.includes("向量"))};
  }
  async orgProbe(user,index,stored) {
    const key=JSON.stringify([user,index]);
    if(!stored) {
      const before=await this.organization(user,17);
      check(before.found && !before.partial && !before.forbidden);
      const old=indexGeneration(this.db);
      this.db.exec("INSERT INTO document_access VALUES('d1',0)");
      try {
        const {scope,denied}=this.access("reader"+user);
        check(denied.includes("d1") && indexGeneration(this.db)>old);
        let staleRejected=false;
        try {
          await this.shards.provider("reader"+user,()=>{},false)({
            generation:old,query:vector(17),rooms:scope,denied:[],signature,signal:AbortSignal.timeout(4000)});
        }catch(e){staleRejected=e.status===409;}
        check(staleRejected);
        // A stale partition must not answer. Check the actual current-ACL
        // retrieval path too, including any bounded fallback.
        const during=await this.organization(user,17);
        check(!during.found && !during.forbidden && during.partial);
      } finally {
        this.db.exec("DELETE FROM document_access WHERE item='d1'");
      }
      const jobs=new KnowledgeIndex(this.ctx.storage,()=>model,async()=>"");
      await jobs.run();
      this.db.exec("UPDATE bench SET probe=? WHERE slot=1",key);
    } else check(stored===key);
    if(!await this.prepare()) return {done:false};
    const restored=await this.organization(user,17);
    check(restored.found && !restored.partial && !restored.forbidden);
    this.db.exec("UPDATE bench SET probe=NULL WHERE slot=1");
    return {done:true,before:true,denied:true,restored:true,forbidden:false};
  }
}
