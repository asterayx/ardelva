import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tsImport } from "tsx/esm/api";
import { database, storage } from "../storage.mjs";
import { vectorSearch } from "../vector-search.mjs";

const {initKnowledge,indexGeneration,metadataStamp}=await tsImport("../../../src/org/knowledgeIndex.ts",import.meta.url);
function fixture(t,bytes=2**20) {
  const dir=mkdtempSync(join(tmpdir(),"org-vectors-"));
  const file=join(dir,"org.db");
  const db=database(file),{sql}=storage(db);
  const vectors=vectorSearch(bytes,3);
  t.after(async()=>{await vectors.close();db.close();rmSync(dir,{recursive:true,force:true});});
  db.exec(`CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER);
    CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,kind TEXT,rev INTEGER,title TEXT,deleted INTEGER,extra TEXT,modified INTEGER);
    CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT);
    CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);
    CREATE TABLE document_grants(item TEXT,subject TEXT);
    INSERT INTO spaces VALUES('a','A',0),('b','B',0)`);
  initKnowledge(sql);
  const add=db.prepare("INSERT INTO team_passages(id,part,rev,signature,vector,dense,text) VALUES(?,0,1,'sig',?,1,'body')");
  for(let i=1;i<=120;i++){
    db.prepare("INSERT INTO space_items VALUES(?,?,'note',1,'title',0,'{}',1)").run("d"+i,i===120?"b":"a");
    add.run("d"+i,Float32Array.of(i,1));
  }
  db.exec("INSERT INTO space_versions SELECT id,rev,text FROM team_passages; DELETE FROM team_text_missing");
  indexGeneration(sql);
  const source=`SELECT p.rowid,p.id,i.space,CASE WHEN p.signature=? THEN p.vector END vector
    FROM team_passages p JOIN space_items i USING(id) WHERE p.rowid % ? = ? ORDER BY p.rowid`;
  const run=(options={},pool=vectors)=>pool.search(file,{rooms:["a"],denied:[],query:Float32Array.of(1,0),
    signature:"sig",stamp:metadataStamp(sql),signal:new AbortController().signal,source,...options});
  return {db,run,sql,file,vectors};
}

test("Node exact partitions match brute force, isolate scopes and invalidate on writes",async t=>{
  const {db,run,sql}=fixture(t);
  const stamp=metadataStamp(sql);
  const [a,b,hidden]=await Promise.all([run(),run({rooms:["b"]}),run({denied:["d119"]})]);
  assert.equal(a.exact,true);
  assert.deepEqual(a.hits,Array.from({length:36},(_,i)=>({rowid:119-i,score:119-i})));
  assert.deepEqual(b.hits,[{rowid:120,score:120}]);
  assert.equal(hidden.hits[0].rowid,118);
  db.exec("DELETE FROM team_passages WHERE id='d119'");
  assert.notEqual(metadataStamp(sql),stamp);
  assert.equal((await run()).hits[0].rowid,118);
  assert.equal(await run({stamp}),null);
  assert.deepEqual(await run({signature:"other"}),{hits:[],exact:false});
  assert.equal((await run({query:Float32Array.of(1)})).exact,false);
  db.exec("UPDATE team_passages SET vector=NULL WHERE id='d118'");
  assert.equal((await run()).exact,false);
  assert.equal((await run({denied:["d118"]})).exact,true);
});

test("Batched SIMD matches scalar doubles for 8 full and 3 tail lanes, ties, ACL and maximum width",async t=>{
  const {db,run}=fixture(t,8*2**20);
  const update=db.prepare("UPDATE team_passages SET vector=? WHERE rowid=?");
  for(const width of [7,1024,8192]){
    const rows=Array.from({length:120},(_,i)=>{
      const v=Float32Array.from({length:width},(_,k)=>Math.sin((i%47+1)*(k+1)));
      update.run(v,i+1);
      return v;
    });
    const queries=Array.from({length:12},(_,n)=>Float32Array.from({length:width},(_,k)=>Math.cos((n+1)*(k+1))));
    // First dispatch runs immediately, leaving a complete batch and a short tail.
    const results=await Promise.all(queries.map(query=>run({query,denied:["d11"]})));
    for(const [i,q] of queries.entries()){
      const expected=rows.map((v,j)=>{
        let score=0;
        for(let k=0;k<width;k++)score+=v[k]*q[k];
        return {rowid:j+1,score};
      }).filter(r=>r.rowid!==120 && r.rowid!==11).sort((a,b)=>b.score-a.score || a.rowid-b.rowid).slice(0,36);
      assert.deepEqual(results[i],{exact:true,hits:expected});
    }
  }
});

test("membership profile updates preserve the index but a role change invalidates it",t=>{
  const {db,sql}=fixture(t);
  db.exec("CREATE TABLE members(user_id TEXT, role TEXT, email TEXT, name TEXT); INSERT INTO members VALUES('u','member','a','A')");
  db.exec("CREATE TRIGGER team_epoch_members_UPDATE AFTER UPDATE ON members BEGIN UPDATE team_generation SET version=version+1; END");
  initKnowledge(sql);
  const before=metadataStamp(sql);
  db.exec("UPDATE members SET email='b',name='B'");
  assert.equal(metadataStamp(sql),before);
  db.exec("UPDATE members SET role='admin'");
  assert.notEqual(metadataStamp(sql),before);
});

test("Identical requests cancel independently, small budgets and closed pools fall back",async t=>{
  const {run,vectors}=fixture(t);
  const controller=new AbortController();
  const aborted=run({signal:controller.signal}),other=run();
  controller.abort();
  await assert.rejects(aborted,{name:"AbortError"});
  assert.equal((await other).hits[0].rowid,119);
  await vectors.close();
  assert.equal(await run(),null);
  assert.equal(await fixture(t,32).run(),null);
});

test("Real Org ranker reauthorizes local results and rejects changes across the worker await",async t=>{
  const {register}=await import("tsx/esm/api");
  const unregister=register();
  t.after(unregister);
  const {rankPassages,candidates}=await import("../../../src/org/knowledge.ts");
  const {EmbeddingClient}=await import("../../../src/memory/retrieval.ts");
  const {initKnowledge,signatureFor}=await import("../../../src/org/knowledgeIndex.ts");
  const {sql,file,vectors,db}=fixture(t);
  initKnowledge(sql);
  const model={id:"test",model:"embed",kind:"openaiEmbedding",dimensions:2,baseURL:"https://example.invalid"};
  t.mock.method(EmbeddingClient.prototype,"embedOne",async()=>Float32Array.of(1,0));
  db.prepare("UPDATE team_passages SET signature=?").run(signatureFor(model));
  db.exec("INSERT INTO document_access VALUES('d118',0)");
  let calls=0,mutate=false;
  sql.localVectors=async args=>{
    calls++;
    const result=await vectors.search(file,args);
    assert.ok(result?.exact);
    if(mutate==="unrelated")db.exec("UPDATE space_items SET title='other' WHERE id='d120'");
    if(mutate==="index")db.exec("UPDATE team_passages SET vector=vector WHERE id='d1'");
    if(mutate===true)db.exec("UPDATE space_items SET deleted=1 WHERE id='d117'");
    return result;
  };
  const run=()=>{
    const batch=candidates(sql,["a"],"body",["d119"]);
    return rankPassages(sql,batch.docs,"body",{services:[model]},async()=>"",()=>{},
      ["a"],["d119"],false,new AbortController().signal,1);
  };
  const small=candidates(sql,["b"],"body");
  assert.ok(small.complete);
  const local=await rankPassages(sql,small.docs,"body",{services:[model]},async()=>"",()=>{},
    ["b"],[],small.complete,new AbortController().signal);
  assert.equal(local.sources[0].id,"d120");
  assert.equal(calls,0);
  const first=await run();
  assert.equal(calls,1);
  assert.equal(first.partial,false);
  assert.equal(first.sources[0].id,"d117");
  for(mutate of ["unrelated","index"]){
    const drift=await run();
    assert.equal(drift.partial,true);
    assert.ok(drift.sources.length);
  }
  mutate=true;
  await assert.rejects(run(),{status:409});
  mutate=false;
  assert.equal((await run()).sources[0].id,"d116");
  sql.localVectors=async()=>null;
  const exec=sql.exec;
  sql.exec=(query,...args)=>{
    assert.doesNotMatch(query,/p[.]rowid[<>].*ORDER BY p[.]rowid LIMIT/);
    return exec(query,...args);
  };
  const fallback=await run();
  assert.equal(fallback.partial,true);
  assert.ok(fallback.methods.includes("向量") && fallback.sources.length);
});

test("Queue overflow returns null, duplicates share capacity and cancel frees it immediately",async t=>{
  const {run}=fixture(t);
  const controller=new AbortController();
  const first=run({signal:controller.signal});
  const rest=Array.from({length:255},(_,i)=>run({query:Float32Array.of(i+2,0)}));
  const extra=run({query:Float32Array.of(300,0)});
  const duplicate=run({query:Float32Array.of(2,0)});
  controller.abort();
  const retry=run(); // Same key, before the cancelled worker replies.
  await assert.rejects(first,{name:"AbortError"});
  assert.equal(await extra,null);
  assert.equal((await retry).exact,true);
  assert.equal((await duplicate).hits[0].score,238);
  assert.ok((await Promise.all(rest)).every(r=>r.exact));
});

test("Expiring a single scan does not stop the partitions or cancel another queued scope",async t=>{
  const {run}=fixture(t);
  const timers=[];
  const schedule=globalThis.setTimeout;
  t.mock.method(globalThis,"setTimeout",(fn,ms,...args)=>{
    if(ms===12000)timers.push(fn);
    return schedule(fn,ms,...args);
  });
  const expired=run(), other=run({rooms:["b"]});
  timers[0]();
  assert.equal(await expired,null);
  assert.deepEqual((await other).hits,[{rowid:120,score:120}]);
  assert.equal((await run()).exact,true);
});

test("Two orgs reuse distinct entries and evict the least recently used index under budget",async t=>{
  // One 256-row block per shard per org at two dimensions.
  const a=fixture(t,3*2*256*(8+192)), b=fixture(t), c=fixture(t);
  b.db.exec("DELETE FROM team_passages WHERE id='d119'");
  const pool=a.vectors;
  // Invalid SQL is only reached on cache miss. A warm lookup never reads it.
  const cached={source:"SELECT FROM invalid"};
  assert.equal((await a.run()).hits[0].rowid,119);
  assert.equal((await b.run({},pool)).hits[0].rowid,118);
  assert.equal((await a.run(cached)).hits[0].rowid,119);
  assert.equal((await c.run({},pool)).exact,true);
  assert.equal(await b.run(cached,pool),null);
  assert.equal((await a.run(cached)).hits[0].rowid,119);
});

test("One oversized partition discards sibling indices and suppresses repeated rebuilds",async t=>{
  const {db,run}=fixture(t,3*40*(8+192));
  // Exactly 40 per shard originally. Only shard 1 exceeds its allowance.
  db.exec("INSERT INTO team_passages(id,part,rev,signature,vector,dense,text) VALUES('d1',1,1,'sig',zeroblob(8),1,'x')");
  const {Worker}=await import("node:worker_threads");
  const send=Worker.prototype.postMessage;
  let drops=0,requests=0;
  t.mock.method(Worker.prototype,"postMessage",function(msg,...args){
    if(msg.drop)drops++;
    if(msg.index)requests++;
    return send.call(this,msg,...args);
  });
  assert.equal(await run(),null);
  assert.equal(drops,3);
  assert.equal(await run({rooms:["b"]}),null);
  assert.equal(requests,3);
  db.exec("DELETE FROM team_passages WHERE part=1");
  assert.equal((await run()).exact,true);
  assert.equal(requests,6);
});

test("Last listener abort followed by an immediate identical retry starts a fresh scan",async t=>{
  const {run}=fixture(t);
  const a=new AbortController(),b=new AbortController();
  const first=run({signal:a.signal}),second=run({signal:b.signal});
  a.abort();
  b.abort();
  const retry=run();
  await Promise.all([assert.rejects(first,{name:"AbortError"}),assert.rejects(second,{name:"AbortError"})]);
  assert.equal((await retry).exact,true);
});

test("A replacement pool waits for termination of failed workers",async t=>{
  const {Worker}=await import("node:worker_threads");
  const {run}=fixture(t);
  const send=Worker.prototype.postMessage,terminate=Worker.prototype.terminate;
  const gate=Promise.withResolvers();
  let first,posts=0;
  t.mock.method(Worker.prototype,"postMessage",function(msg,...args){
    if(msg.index){first??=this;posts++;}
    return send.call(this,msg,...args);
  });
  t.mock.method(Worker.prototype,"terminate",async function(){
    await terminate.call(this);
    await gate.promise;
  });
  const original=run();
  const waiting=Array.from({length:255},(_,i)=>run({query:Float32Array.of(i+2,1)}));
  first.emit("error",Error("test failure"));
  const retry=run();
  await Promise.resolve();
  const before=posts;
  gate.resolve();
  assert.equal(before,3);
  assert.equal(await original,null);
  assert.ok((await Promise.all(waiting)).every(r=>r===null));
  assert.equal((await retry).exact,true);
});
