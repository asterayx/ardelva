// Test-only binding. Mount only behind the isolated synthetic benchmark.
// Each stage uses new DO names, one per user and one shared organization.
import {createHash} from "node:crypto";
import {clearIndexSnapshot} from "../../src/memory/indexSnapshot.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject } from "cloudflare:workers";
import { seed, config, model, code, rooms, vector, fixtureSignature } from "../mrag-capacity/fixture.mjs";
import { MemoryDB } from "../../src/memory/db.ts";
import { MemoryService } from "../../src/memory/service.ts";
import { coldRecovery } from "./recovery.mjs";
import { PAGE_SIZE } from "../../src/rag/shardState.ts";
import { ShardCoordinator } from "../../src/org/shardCoordinator.ts";
import { candidates,rankPassages } from "../../src/org/knowledge.ts";
import { indexGeneration, KnowledgeIndex, materialize } from "../../src/org/knowledgeIndex.ts";
import { folderRank,excluded } from "../../src/org/documentAccess.ts";

// Counters are local to one request. Do not log SQL or its arguments.
const diagnostics=new AsyncLocalStorage();
const signature=fixtureSignature("org");
const question=i=>code(i)+" 对应的验收回款节点是什么？";
const base=user=>1000000+user*100000;
function check(ok){ if(!ok)throw Error("synthetic benchmark invariant failed"); }

export class BenchStore extends DurableObject {
  get db(){return this.ctx.storage.sql;}
  get shards(){
    return this.coordinator ??= new ShardCoordinator(this.db,this.env.SHARDS,this.ctx.id.toString());
  }
  // No deployed binding enables this experiment. An owner can only
  // restore a derivative of the current, local SQL transaction prefix.
  get snapshotEnabled(){
    return this.env.LOCAL_SNAPSHOT==="on" && !this.env.PURPOSE;
  }
  get service(){
    if(!this.memory){
      const sql={exec:(query,...args)=>{
        const sample=diagnostics.getStore();
        if(sample){
          if(query.includes("rowid>? AND embed_sig=") && args[0]===0)sample.vectorScans++;
          if(query.startsWith("SELECT rowid AS k, id, source,") && query.includes("rowid IN (SELECT value FROM json_each(?))"))
            sample.requestedRows+=JSON.parse(args[0]).length;
        }
        return this.db.exec(query,...args);
      }};
      this.memory=new MemoryService({sql,experimentalQwenIndex:true,experimentalChunkWindow:true,
        experimentalIndexedCounts:this.snapshotEnabled && this.env.LOCAL_COUNTS==="on",
        ...(this.snapshotEnabled?{
          experimentalIndexSnapshot:this.ctx.id.toString(),
          experimentalIndexDigest:bytes=>createHash("sha256").update(bytes).digest("hex"),
        }:{}),config:()=>config,
        secret:async()=>"",timeZone:()=>"UTC",changed(){},note(){}});
      this.memory.init();
    }
    return this.memory;
  }
  async alarm() {
    // The private benchmark has its own namespace, never an application DO.
    await this.ctx.storage.deleteAll();
    this.memory=this.coordinator=undefined;
  }
  async fetch(req) {
    if(req.method!=="POST") return new Response(null,{status:405});
    const input=await req.json();
    const {op,domain,user=0,index=0,size}=input;
    if(op==="query")return Response.json(await this.measure({domain,user,index,size}));
    this.touched=true;
    if(op==="clear"){
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.memory=this.coordinator=undefined;
      return Response.json({ok:true,done:true});
    }
    const personal=domain==="personal";
    check(personal || domain==="org");
    check(Number.isSafeInteger(user) && user>=0 && user<50 && Number.isSafeInteger(index) && index>=0);
    check(Number.isSafeInteger(size) && size>=100 && size%100===0 && size<=(personal?50000:500000));
    const owner=personal?user:-1;
    if(op==="seed" && !this.alarmed) {
      // An interrupted job may not reach the client's finally block.
      await this.ctx.storage.setAlarm(Date.now()+(size>=50000 && this.env.ALLOW_FULL==="on"?28:2)*3600000);
      this.alarmed=true;
    }
    if(op==="seed") return Response.json(this.ctx.storage.transactionSync(()=>{
      this.db.exec("CREATE TABLE IF NOT EXISTS bench(slot INTEGER PRIMARY KEY,owner INTEGER,total INTEGER,cursor INTEGER,probe TEXT)");
      this.db.exec("INSERT OR IGNORE INTO bench VALUES(1,?,?,0,NULL)",owner,size);
      const {cursor}=this.bound(owner,size);
      const count=Math.min(200,size-cursor);
      if(count) {
        seed(this.db,domain,cursor,count,user);
        if(personal && !cursor && this.snapshotEnabled && this.env.LOCAL_COUNTS==="on")
          new MemoryDB(this.db,false,undefined,true).init();
        this.db.exec("UPDATE bench SET cursor=? WHERE slot=1",cursor+count);
      }
      return {done:cursor+count===size,cursor:cursor+count};
    }));
    const state=this.bound(owner,size);
    check(state.cursor===size);
    if(op==="prepare" && personal && this.snapshotEnabled && this.env.LOCAL_COUNTS==="on"){
      const db=new MemoryDB(this.db,false,{
        owner:this.ctx.id.toString(),digest:data=>createHash("sha256").update(data).digest("hex")
      },true);
      db.init();
      const sig=fixtureSignature("personal");
      check(db.chunkStats(sig).done===size && db.candidates.stageSnapshot(sig));
      check(this.db.exec("SELECT slots FROM memory_index_snapshot WHERE id=1").one().slots===size);
      return Response.json({done:true,checkpoint:true});
    }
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
    if(op==="write" || op==="rebuild"){
      const result=personal ? await this.maintainPersonal(user,index,op) : await this.maintainOrg(user,index,op);
      return Response.json(result);
    }
    return Response.json({ok:false},{status:400});
  }
  // One RPC per query, only reachable inside the isolated namespace.
  // Both adapters use this same boundary, with the same local authority.
  async measure({domain,user,index,size}){
    const first=!this.touched;
    this.touched=true;
    const personal=domain==="personal";
    check(personal || domain==="org");
    check(Number.isSafeInteger(user) && user>=0 && user<50 && Number.isSafeInteger(index) && index>=0);
    check(Number.isSafeInteger(size) && size>=100 && size%100===0 && size<=(personal?50000:500000));
    const state=this.bound(personal?user:-1,size);
    check(state.cursor===size && !state.probe);
    const before=performance.now();
    const sample=personal?{vectorScans:0,requestedRows:0}:{};
    const result=personal
      ? await diagnostics.run(sample,()=>this.personal(user,(index*7919+17)%size))
      : await this.organization(user,10+(index*7919+17)%(size-10));
    return {...result,...sample,serviceMs:performance.now()-before,cold:first};
  }
  bound(owner,size) {
    const row=this.db.exec("SELECT owner,total,cursor,probe FROM bench WHERE slot=1").one();
    check(row.owner===owner && row.total===size);
    return row;
  }
  async prepare(){
    const generation=indexGeneration(this.db);
    const done=await Promise.all(rooms.map(room=>this.shards.advance(room,signature,generation)));
    if(!done.every(Boolean) || indexGeneration(this.db)!==generation)return false;
    this.db.exec("CREATE TABLE IF NOT EXISTS bench_prepared(slot INTEGER PRIMARY KEY,stamp TEXT)");
    this.db.exec("INSERT OR REPLACE INTO bench_prepared VALUES(1,?)",JSON.stringify([generation,signature,rooms]));
    return true;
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
  async maintainPersonal(user,index,op) {
    if(op==="write"){
      const key="u"+user+"-";
      const value=base(user)+27;
      const content=code(value)+" 蓝杉验收回款记录更新 "+index;
      const db=new MemoryDB(this.db);
      this.ctx.storage.transactionSync(()=>db.insertChunks([{
        id:key+"c27",source:"note",sourceID:key+"s27",title:"合成资料",content,context:"",
        convID:null,ord:0,created:1,
      }],[vector(value)],fixtureSignature("personal")));
      check(this.db.exec("SELECT content FROM memory_chunks WHERE id=?",key+"c27").one().content===content);
    } else {
      // Restoring a checkpoint must not count as a foreground rebuild.
      if(this.snapshotEnabled)clearIndexSnapshot(this.db);
      this.memory=undefined;
    }
    const sample={vectorScans:0,requestedRows:0};
    const q=await diagnostics.run(sample,()=>this.personal(user,27));
    if(this.snapshotEnabled && op==="rebuild")check(sample.vectorScans>0);
    return {done:true,ok:q.found && !q.partial && !q.forbidden,vectorScans:sample.vectorScans};
  }
  async maintainOrg(user,index,op) {
    const key=JSON.stringify([op,user,index]);
    this.db.exec("CREATE TABLE IF NOT EXISTS bench_work(slot INTEGER PRIMARY KEY,task TEXT,rev INTEGER)");
    const work=this.db.exec("SELECT task,rev FROM bench_work WHERE slot=1").toArray()[0];
    if(work) check(work.task===key);
    else {
      const before=indexGeneration(this.db);
      this.ctx.storage.transactionSync(()=>{
        let {rev}=this.db.exec("SELECT rev FROM space_items WHERE id='d2'").one();
        if(op==="write"){
          const {text}=this.db.exec("SELECT text FROM space_versions WHERE item='d2' AND rev=?",rev).one();
          const body=text.slice(0,-16)+String(index).padStart(16,"0");
          rev++;
          this.db.exec("INSERT INTO space_versions VALUES('d2',?,?)",rev,body);
          this.db.exec("UPDATE space_items SET rev=?,modified=modified+1 WHERE id='d2'",rev);
          materialize(this.db,"d2",rev,body);
        } else {
          // A real metadata mutation advances the generation. Rebuild every
          // derived partition from the authority's original Float32 vectors.
          this.db.exec("UPDATE space_items SET modified=modified+1 WHERE id='d2'");
        }
        check(indexGeneration(this.db)>before);
        this.db.exec("INSERT INTO bench_work VALUES(1,?,?)",key,rev);
      });
    }
    const jobs=new KnowledgeIndex(this.ctx.storage,()=>model,async()=>"");
    await jobs.run();
    if(!await this.prepare()) return {done:false};
    const q=await this.organization(user,27);
    const current=this.db.exec(`SELECT 1 FROM bench_work b JOIN space_items i ON i.rev=b.rev AND i.id='d2'
      WHERE b.task=? AND NOT EXISTS(SELECT 1 FROM team_index_jobs WHERE id='d2')`,key).toArray().length===1;
    this.db.exec("DELETE FROM bench_work WHERE task=?",key);
    return {done:true,ok:current && q.found && !q.partial && !q.forbidden};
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
    const edited=this.db.exec("SELECT rev FROM space_items WHERE id='d2'").one().rev;
    const guard=()=>check(generation===indexGeneration(this.db));
    const validate=rows=>{
      guard();
      check(!rows.some(r=>denied.includes(r.id) || !scope.includes(r.space) || r.rev!==(r.id==="d2"?edited:2)));
    };
    const batch=this.ctx.storage.transactionSync(()=>candidates(this.db,scope,query,denied));
    validate(batch.docs);
    let exact=false;
    let coldRooms=0,recoveredRooms=0,restoreSteps=0;
    const prepared=()=>this.db.exec("SELECT 1 FROM bench_prepared WHERE slot=1 AND stamp=?",
      JSON.stringify([generation,signature,rooms])).toArray().length===1;
    let restore;
    const recover=async(room,checkTicket)=>{
      coldRooms++;
      if(!prepared() || !scope.includes(room) || !rooms.includes(room))return false;
      const verify=()=>{
        checkTicket();
        check(prepared());
        const current=this.access(actor);
        check(current.scope.includes(room) && JSON.stringify(current.denied)===JSON.stringify(denied));
      };
      // Budget from this object's committed seed manifest, never a client
      // estimate. Retain the original ticket and check after queueing too.
      restore ??= coldRecovery(this.db.exec("SELECT owner,total,cursor FROM bench WHERE slot=1").one(),PAGE_SIZE,rooms);
      const ready=await restore(room,verify,()=>{
        restoreSteps++;
        return this.shards.advance(room,signature,generation,verify);
      });
      if(ready)recoveredRooms++;
      return ready;
    };
    const provider=this.shards.provider(actor,guard,false,r=>{exact=r.exact && r.hits.length>0;},
      this.env.RECOVER==="off"?undefined:recover);
    const result=await rankPassages(this.db,batch.docs,query,config,async()=>"",validate,scope,denied,
      batch.complete,AbortSignal.timeout(4000),8192,provider);
    validate(result.sources);
    const now=this.access(actor);
    const forbidden=result.sources.some(s=>now.denied.includes(s.id)||!now.scope.includes(s.space));
    const id="d"+Math.floor(target/10);
    return {found:result.sources.some(s=>s.id===id && s.part===target%10 && s.text.includes(code(target))),
      coldRooms,recoveredRooms,restoreSteps,forbidden,partial:!!(batch.partial || result.partial || !exact || !result.methods.includes("向量"))};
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
