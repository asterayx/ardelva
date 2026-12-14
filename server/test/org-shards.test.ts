// Local synthetic SQL and deterministic vectors. No model calls leave the process.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeSql } from "./memory-helpers";
import { activeService, EmbeddingClient } from "../src/memory/retrieval";
import { defaultConfig } from "../src/defaults";
import { candidates, rankPassages, type SemanticProvider } from "../src/org/knowledge";
import { indexGeneration, initKnowledge, materialize, shardPage, signatureFor } from "../src/org/knowledgeIndex";

function fixture() {
  const db=fakeSql();
  db.exec(`CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER);
    CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,kind TEXT,rev INTEGER,title TEXT,deleted INTEGER,extra TEXT,modified INTEGER);
    CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT);
    CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);
    CREATE TABLE document_grants(item TEXT,subject TEXT);
    CREATE TABLE space_grants(space TEXT,subject TEXT);
    CREATE TABLE group_members(group_id TEXT,user_id TEXT);
    INSERT INTO spaces VALUES('a','A',0),('b','B',0)`);
  const cfg=defaultConfig(false,{baseURL:"https://example.invalid/v1"});
  const model=activeService(cfg,"embedding")!;
  cfg.services=[model];
  const signature=signatureFor(model);
  initKnowledge(db);
  function seed(id:string,room="a",body="蓝杉回款") {
    db.exec("INSERT INTO space_items VALUES(?,?,'note',1,'合同',0,'{}',1)",id,room);
    db.exec("INSERT INTO space_versions VALUES(?,1,?)",id,body);
    materialize(db,id,1,body);
    db.exec("UPDATE team_passages SET signature=?,vector=? WHERE id=?",signature,Float32Array.of(0,1).buffer,id);
    return db.exec<{n:number}>("SELECT rowid n FROM team_passages WHERE id=? AND part=0",id).one().n;
  }
  return {db,cfg,signature,seed};
}

test("Generation follows ACL, revision, archive, vector and rollback, including changes in one millisecond",()=>{
  const {db,seed}=fixture();
  seed("old");
  let epoch=indexGeneration(db);
  assert.ok(epoch>0);
  db.exec("BEGIN");
  db.exec("UPDATE space_items SET deleted=1");
  assert.ok(indexGeneration(db)>epoch);
  db.exec("ROLLBACK");
  assert.equal(indexGeneration(db),epoch);
  for(const change of [
    "INSERT INTO group_members VALUES('group','reader')",
    "INSERT INTO space_grants VALUES('a','reader')",
    "INSERT INTO document_access VALUES('old',0)",
    "INSERT INTO document_grants VALUES('old','reader')",
    "DELETE FROM document_grants",
    "UPDATE team_passages SET vector=NULL",
    "UPDATE space_items SET rev=2",
    "UPDATE spaces SET archived=1",
    "DELETE FROM space_items",
  ]){
    db.exec(change);
    const next=indexGeneration(db);
    assert.ok(next>epoch,change);
    assert.equal(indexGeneration(db),next);
    epoch=next;
  }
});

test("Generation expires on both SQL clock boundaries even without a write",async()=>{
  const {db,seed,signature}=fixture();
  seed("one");
  seed("two");
  const from=Date.now()+200,until=from+600;
  db.exec("UPDATE space_items SET kind='memory',extra=?",JSON.stringify({
    approved:true,approvedRev:1,effectiveFrom:from,effectiveUntil:until,
  }));
  const before=indexGeneration(db);
  const page=()=>shardPage(db,"a",signature,0,16);
  assert.deepEqual(page(),{rows:[],missing:false});
  await sleep(from-Date.now()+15);
  const active=indexGeneration(db);
  assert.ok(active>before);
  assert.equal(active,indexGeneration(db));
  assert.deepEqual(page().rows.map(r=>r.until),[until,until]);
  await sleep(until-Date.now()+15);
  const after=indexGeneration(db);
  assert.ok(after>active);
  assert.equal(after,indexGeneration(db));
  assert.deepEqual(page(),{rows:[],missing:false});
});

test("Shard traversal uses room, watermark, eligibility, sealing and signature at read time",()=>{
  const {db,seed,signature}=fixture();
  const a=seed("a"), b=seed("b","b"), c=seed("c"), sealed=seed("sealed");
  db.exec("INSERT INTO document_access VALUES('sealed',0)");
  const page=(n=0)=>shardPage(db,"a",signature,n,2);
  const ids=(n=0)=>page(n).rows.map(r=>r.rowid);
  assert.deepEqual(ids(),[a,c]);
  assert.deepEqual(ids(a),[c]);
  assert.deepEqual(ids(c),[]);
  db.exec("INSERT INTO document_grants VALUES('sealed','reader')");
  assert.deepEqual(ids(c),[sealed]);
  db.exec("UPDATE space_items SET space='a' WHERE id='b'");
  assert.deepEqual(ids(),[a,b]);
  db.exec("UPDATE team_passages SET signature='old' WHERE id='a'");
  assert.equal(page().missing,true);
  assert.deepEqual(ids(),[b]);
  db.exec("UPDATE space_items SET rev=2 WHERE id='b'");
  assert.deepEqual(ids(),[c]);
  db.exec("UPDATE spaces SET archived=1 WHERE id='a'");
  assert.deepEqual(page(),{rows:[],missing:false});
});

test("Semantic references require current room, signature, ACL and generation before hydration",async t=>{
  const {db,seed,signature,cfg}=fixture();
  t.mock.method(EmbeddingClient.prototype,"embedOne",async()=>Float32Array.of(1,0));
  seed("lexical");
  const other=seed("other","b"), hidden=seed("hidden"), stale=seed("stale"), sealed=seed("sealed");
  db.exec("UPDATE team_passages SET signature='old' WHERE id='stale'");
  db.exec("INSERT INTO document_access VALUES('sealed',0)");
  const remote=seed("remote","a","签订协议");
  const docs=candidates(db,["a"],"回款",["hidden"]).docs.filter(d=>d.id==="lexical");
  assert.equal(docs.length,1);
  const run=(provider:SemanticProvider)=>rankPassages(db,[...docs],"回款",cfg,async()=>"",batch=>{
    assert.ok(batch.every(d=>d.space==="a" && d.id!=="hidden"));
  },["a"],["hidden"],false,new AbortController().signal,1,provider);
  const hit=(rowid:number,score=1)=>({rowid,score});
  for(const hits of [[hit(other)],[hit(remote),hit(hidden)],[hit(stale)],[hit(sealed)],
    [hit(remote),hit(remote)],[hit(remote,NaN)],[hit(9999)]]){
    await assert.rejects(run(async()=>({hits,exact:true})),/分区候选/);
  }
  await assert.rejects(run(async()=>{
    db.exec("INSERT INTO space_grants VALUES('a','reader')");
    return {hits:[hit(remote)],exact:true};
  }),/组织索引或权限/);
  db.exec("UPDATE team_passages SET signature=? WHERE id='stale'",signature);
  const exact=await run(async args=>{
    assert.deepEqual(args.rooms,["a"]);
    assert.deepEqual(args.denied,["hidden"]);
    assert.equal(args.signature,signature);
    assert.equal(args.generation,indexGeneration(db));
    return {hits:[hit(remote)],exact:true};
  });
  assert.ok(exact.sources.some(d=>d.id==="remote"));
  assert.equal(exact.partial,false);
  const approx=await run(async()=>({hits:[hit(remote)],exact:false}));
  assert.ok(approx.partial && approx.approximate);
  const fallback=await run(async()=>null);
  assert.ok(fallback.partial && !fallback.approximate && fallback.methods.includes("向量"));
});

test("Typical Chinese tokens and rare terms keep authorized hits across a sparse tail",()=>{
  const {db,seed}=fixture();
  seed("only","a","蓝杉回款 MRC1001 逾期");
  for(let i=0;i<50;i++){
    seed("match"+i);
    seed("deny"+i,"b","蓝杉回款 MRC1001 逾期");
  }
  assert.equal(candidates(db,["a"],"蓝杉回款逾期").docs[0].id,"only");
  assert.equal(candidates(db,["a"],"MRC1001").docs[0].id,"only");
  seed("also","a","蓝杉回款 MRC1001");
  const found=candidates(db,["a"],"MRC1001").docs.slice(0,2);
  assert.deepEqual(new Set(found.map(d=>d.id)),new Set(["only","also"]));
  assert.equal(candidates(db,["a"],"MRC1001",["also"]).docs[0].id,"only");
});
