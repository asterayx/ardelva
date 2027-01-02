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
  const run=(options={})=>vectors.search(file,{rooms:["a"],denied:[],query:Float32Array.of(1,0),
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
    if(mutate)db.exec("UPDATE space_items SET deleted=1 WHERE id='d117'");
    return result;
  };
  const run=()=>{
    const batch=candidates(sql,["a"],"body",["d119"]);
    return rankPassages(sql,batch.docs,"body",{services:[model]},async()=>"",()=>{},
      ["a"],["d119"],false,new AbortController().signal,1);
  };
  const first=await run();
  assert.equal(calls,1);
  assert.equal(first.partial,false);
  assert.equal(first.sources[0].id,"d117");
  mutate=true;
  await assert.rejects(run(),{status:409});
  mutate=false;
  assert.equal((await run()).sources[0].id,"d116");
});
