// Local synthetic SQL and deterministic vectors. No model calls leave the process.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeSql } from "./memory-helpers";
import { activeService, EmbeddingClient } from "../src/memory/retrieval";
import { defaultConfig } from "../src/defaults";
import { candidates, rankPassages, type SemanticProvider } from "../src/org/knowledge";
import { indexGeneration, metadataStamp, initKnowledge, materialize, shardPage, signatureFor } from "../src/org/knowledgeIndex";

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
  const futureStamp=metadataStamp(db);
  assert.ok(futureStamp);
  const page=()=>shardPage(db,"a",signature,0,16);
  assert.deepEqual(page(),{rows:[],missing:false});
  await sleep(from-Date.now()+15);
  assert.equal(metadataStamp(db),undefined);
  const active=indexGeneration(db);
  assert.notEqual(metadataStamp(db),futureStamp);
  assert.ok(active>before);
  assert.equal(active,indexGeneration(db));
  assert.deepEqual(page().rows.map(r=>r.until),[until,until]);
  await sleep(until-Date.now()+15);
  assert.equal(metadataStamp(db),undefined);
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

test("Four-column workers can downgrade, invalidate metadata and return without reusing rolled-back stamps",()=>{
  const {db,seed}=fixture();
  seed("x");
  const legacy=()=>db.exec(`INSERT OR IGNORE INTO team_generation VALUES(1,1,0,
    CASE WHEN EXISTS(SELECT 1 FROM team_passages) THEN 0 END)`);
  // Begin at the schema of an older instance.
  db.exec("DROP TRIGGER team_metadata_change");
  db.exec("DROP TABLE team_metadata_epoch");
  legacy();
  initKnowledge(db);
  legacy();
  indexGeneration(db);
  const oldStamp=metadataStamp(db);
  assert.ok(oldStamp);
  db.exec("UPDATE team_generation SET version=version+1,deadline=NULL WHERE singleton=1");
  assert.notEqual(metadataStamp(db),oldStamp);
  initKnowledge(db);
  legacy();
  indexGeneration(db);
  const first=metadataStamp(db);
  db.exec("BEGIN");
  db.exec("INSERT INTO document_grants VALUES('x','alice')");
  const aborted=metadataStamp(db);
  const version=indexGeneration(db);
  db.exec("ROLLBACK");
  assert.equal(metadataStamp(db),first);
  db.exec("INSERT INTO document_grants VALUES('x','bob')");
  assert.equal(indexGeneration(db),version);
  assert.ok(aborted && first && metadataStamp(db));
  assert.notEqual(metadataStamp(db),aborted);
  assert.notEqual(metadataStamp(db),first);
});

test("Recent posting metadata is keyed by store and exact scope, rechecked on mutations, with no read writes",t=>{
  const {db,seed}=fixture();
  const second=fixture();
  for(let i=0;i<75;i++){
    seed("a"+i);
    second.seed("b"+i);
  }
  indexGeneration(db);
  indexGeneration(second.db);
  const spy=t.mock.method(db,"exec");
  const probes=()=>spy.mock.calls.filter(c=>String(c.arguments[0]).includes("max(rowid)-1024")).length;
  const changes=()=>db.exec<{n:number}>("SELECT total_changes() n").one().n;
  const before=changes();
  const find=(denied:string[]=[])=>candidates(db,["a"],"蓝杉回款",denied).docs;
  const expected=find();
  assert.ok(expected.length>0);
  assert.deepEqual(find(),expected);
  assert.equal(probes(),1);
  assert.equal(changes(),before);
  assert.ok(candidates(second.db,["a"],"蓝杉回款").docs.every(d=>d.id.startsWith("b")));
  const excluded=expected[0].id;
  const narrowed=find([excluded]);
  assert.ok(narrowed.length && narrowed.every(d=>d.id!==excluded));
  assert.equal(probes(),2);
  db.exec("UPDATE space_items SET deleted=1 WHERE id=?",excluded);
  indexGeneration(db);
  assert.ok(find().every(d=>d.id!==excluded));
  assert.equal(probes(),3);
  seed("promoted");
  db.exec("UPDATE space_items SET modified=5 WHERE id='promoted'");
  indexGeneration(db);
  assert.equal(find()[0].id,"promoted");
  assert.equal(probes(),4);
  const later=Date.now()+16000;
  t.mock.method(Date,"now",()=>later);
  assert.equal(find()[0].id,"promoted");
  assert.equal(probes(),5);
});

test("Availability metadata never authorizes a query after a signature change or vector removal",async t=>{
  const {db,cfg,seed}=fixture();
  seed("allowed");
  seed("denied");
  const spy=t.mock.method(db,"exec");
  const embed=t.mock.method(EmbeddingClient.prototype,"embedOne",async()=>Float32Array.of(1,0));
  const run=async()=>{
    const docs=candidates(db,["a"],"蓝杉",["denied"]).docs;
    return rankPassages(db,docs,"蓝杉",cfg,async()=>"",()=>{},["a"],["denied"],false,
      new AbortController().signal,1,async()=>({hits:[],exact:true}));
  };
  await run();
  await run();
  assert.equal(embed.mock.callCount(),2);
  assert.equal(spy.mock.calls.filter(c=>String(c.arguments[0]).includes("max(ok) ready")).length,1);
  const original=cfg.services[0].model;
  cfg.services[0].model="alternate";
  assert.ok((await run()).partial);
  assert.equal(embed.mock.callCount(),2);
  cfg.services[0].model=original;
  db.exec("UPDATE team_passages SET vector=NULL WHERE id='allowed'");
  assert.ok((await run()).partial);
  assert.equal(embed.mock.callCount(),2);
});

test("Pre-release inline nonces are moved off the generation row on upgrade",()=>{
  const {db}=fixture();
  db.exec("ALTER TABLE team_generation ADD COLUMN nonce TEXT");
  db.exec("DROP TRIGGER team_epoch_document_grants_INSERT");
  db.exec(`CREATE TRIGGER team_epoch_document_grants_INSERT AFTER INSERT ON document_grants BEGIN
    UPDATE team_generation SET version=version+1,nonce=hex(randomblob(16)) WHERE singleton=1;
  END`);
  initKnowledge(db);
  db.exec("INSERT OR IGNORE INTO team_generation VALUES(1,1,0,NULL)");
  indexGeneration(db);
  const before=metadataStamp(db);
  db.exec("INSERT INTO document_grants VALUES('x','reader')");
  assert.notEqual(metadataStamp(db),before);
});

import {ShardCoordinator} from "../src/org/shardCoordinator";
import type {Ticket} from "../src/rag/shardState";

test("Only a bound cold indication permits one search with the original ticket",async()=>{
  for(const mode of ["empty","stale","mismatch","revoke","abort","incomplete"]){
    const {db,signature,seed}=fixture();
    const rowid=seed("one");
    const controller=new AbortController(),generation=indexGeneration(db);
    let repairs=0,searches=0,original:Ticket|undefined;
    const reply=(t:Ticket)=>{
      const {request,subject,owner,room,model,generation}=t;
      return {request,subject,stamp:{owner,room,model,generation}};
    };
    const stub={
      searchOrCold(t:Ticket){
        original=t;
        if(mode==="stale")return null;
        const value=reply(t);
        if(mode==="mismatch")value.subject="other";
        return {...value,cold:true};
      },
      search(t:Ticket){
        searches++;
        assert.deepEqual(t,original);
        return {...reply(t),hits:[{rowid,score:1}],exact:true};
      },
    };
    const ns={getByName:()=>stub} as unknown as ConstructorParameters<typeof ShardCoordinator>[1];
    const provider=new ShardCoordinator(db,ns,"org").provider("reader",()=>{},false,undefined,async(room,guard)=>{
      repairs++;
      assert.equal(room,"a");
      guard();
      if(mode==="revoke")db.exec("INSERT INTO document_access VALUES('one',0)");
      if(mode==="abort")controller.abort();
      return mode!=="incomplete";
    });
    const call=provider({query:new Float32Array(1024),signature,generation,rooms:["a"],denied:[],signal:controller.signal});
    if(mode==="empty")assert.deepEqual((await call)?.hits,[{rowid,score:1}]);
    else if(mode==="stale" || mode==="incomplete")assert.equal(await call,null);
    else await assert.rejects(call);
    assert.equal(repairs,mode==="stale"||mode==="mismatch"?0:1);
    assert.equal(searches,mode==="empty"?1:0);
  }
});
