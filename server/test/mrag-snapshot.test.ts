import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { MemoryDB } from "../src/memory/db";
import { clearIndexSnapshot } from "../src/memory/indexSnapshot";
import { VectorMath } from "../src/memory/retrieval";
import type { KnowledgeChunk, SearchScope } from "../src/memory/model";
import { fakeSql } from "./memory-helpers";

const sig="qwen-synthetic";
const owner="synthetic-object-A";
const digest=(data:Uint8Array)=>createHash("sha256").update(data).digest("hex");

function basis(i:number) {
  const v=new Float32Array(1024);
  v[i]=1;
  return v;
}
function dense(i:number) {
  const v=Float32Array.from({length:1024},(_,j)=>Math.sin(i+j)/100);
  v[940+i%7]=1;
  return VectorMath.normalized(v);
}

function fixture(mode:"sparse"|"dense"|"mixed"="mixed") {
  const sql=fakeSql();
  const db=new MemoryDB(sql);
  db.init();
  const rows=Array.from({length:603},(_,i):KnowledgeChunk=>({
    id:"c"+i,sourceID:"s"+i,source:i%3?"conversation":"note",convID:i%3?i%2?"A":"B":null,
    title:"PRIVATE-TITLE",content:"PRIVATE-CONTENT",context:"PRIVATE-CONTEXT",ord:0,created:i,
  }));
  db.insertChunks(rows,rows.map((_,i)=>i>=575?null:
    mode==="dense" || (mode==="mixed" && i>=256 && i%2===1)?dense(i):basis(940+i%7)),sig);
  db.setChunkVector("c100",basis(949),"other");
  let scans=0;
  const exec=sql.exec;
  sql.exec=((q:string,...args:SqlStorageValue[])=>{
    if (q.includes("rowid>? AND embed_sig=") && args[0]===0) scans++;
    return exec(q,...args);
  }) as typeof sql.exec;
  const reader=(id=owner)=>new MemoryDB(sql,false,{owner:id,digest});
  function compare(expectedScans:number, current=reader(), scope:SearchScope="all",
                   exclude:string|null=null, signature=sig, q=basis(940)) {
    const scores=new Map([[1,-1],[2,-1],[257,-1],[258,-1],[574,-1]]);
    const reference=new Map(scores);
    scans=0;
    const hits=current.candidates.vectors(q,signature,scope,exclude,true,scores);
    assert.equal(scans,expectedScans);
    assert.deepEqual(hits,db.candidates.vectors(q,signature,scope,exclude,false,reference));
    assert.deepEqual(scores,reference);
    return hits;
  }
  const empty=()=>{
    for (const name of ["memory_index_snapshot","memory_index_pages"])
      assert.equal(sql.exec("SELECT count(*) n FROM "+name).one().n,0);
  };
  return {sql,db,reader,compare,empty};
}

for (const mode of ["sparse","dense","mixed"] as const) test(mode+" snapshot restores only actual model rows and exact authorized scores",()=>{
  const {sql,db,compare}=fixture(mode);
  clearIndexSnapshot(sql);
  compare(1,db);
  assert.equal(sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'memory_index_%'").toArray().length,0);
  compare(1);
  const head=sql.exec("SELECT * FROM memory_index_snapshot").one();
  assert.equal(head.slots,574);
  assert.ok(!JSON.stringify(head).includes(owner) && !JSON.stringify(head).includes(sig));
  const pages=sql.exec<{data:ArrayBuffer}>("SELECT data FROM memory_index_pages ORDER BY page").toArray();
  assert.equal(pages.length,3);
  for (const {data} of pages) {
    assert.ok(data.byteLength<=152320);
    assert.equal(Buffer.from(data).includes("PRIVATE-"),false);
  }
  for (const scope of ["all","documents","conversations"] as const)
    for (const q of [basis(940),dense(103)]) compare(0,undefined,scope,"A",sig,q);
});

test("owner, signature, witness or expiry mismatch always sends a cold reader to the authority",()=>{
  const {sql,compare,reader}=fixture();
  compare(1);
  compare(1,reader("synthetic-object-B"));
  compare(1);
  compare(1,undefined,"all",null,"other",basis(949));
  assert.equal(sql.exec("SELECT slots FROM memory_index_snapshot").one().slots,1);
  compare(0,undefined,"all",null,"other",basis(949));
  compare(1);
  sql.exec("UPDATE memory_vector_marks SET nonce=hex(randomblob(16)) WHERE seq=0");
  compare(1);
  const now=Date.now;
  try {
    Date.now=()=>now()+3600000;
    compare(1);
  } finally {Date.now=now;}
  compare(1); // Future timestamp.
  compare(0);
});

test("missing, truncated, altered and out-of-bounds data are never published to a reader",()=>{
  const {sql,compare,empty}=fixture();
  compare(1);
  const mutations=[
    "DELETE FROM memory_index_pages WHERE page=2",
    "UPDATE memory_index_pages SET data=substr(data,1,10) WHERE page=1",
    "UPDATE memory_index_pages SET data=zeroblob(163841) WHERE page=0",
    "UPDATE memory_index_snapshot SET slots=50001",
    "UPDATE memory_index_snapshot SET digest=hex(zeroblob(32))",
    "INSERT INTO memory_index_pages VALUES(500,x'AA')",
  ];
  for (const mutation of mutations) {
    sql.exec(mutation);
    compare(1);
    compare(0);
  }
  // Flip a packed code, a scale and an error-bound bit independently.
  for (const offset of [256*11+512,256*(11+512)+64,256*(11+512+64)+8]) {
    const {data}=sql.exec<{data:ArrayBuffer}>("SELECT data FROM memory_index_pages WHERE page=1").one();
    new Uint8Array(data)[offset]^=1;
    sql.exec("UPDATE memory_index_pages SET data=? WHERE page=1",data);
    compare(1);
  }
  clearIndexSnapshot(sql);
  empty();
  compare(1);
});

test("source mutations invalidate derived pages transactionally, incremental readers never write holes",()=>{
  const {sql,compare,db,reader,empty}=fixture();
  const hot=reader();
  compare(1,hot);
  sql.exec("BEGIN");
  sql.exec("UPDATE memory_chunks SET source='note' WHERE rowid=2");
  empty();
  compare(1,undefined,"documents");
  sql.exec("ROLLBACK");
  compare(0,undefined,"documents");
  db.deleteChunks("s0","note");
  empty();
  compare(0,hot);
  empty();
  compare(1);
  sql.exec("UPDATE memory_chunks SET rowid=888 WHERE rowid=3");
  empty();
  compare(1);
  db.resetVectors();
  empty();
  assert.equal(compare(1).length,0);
  empty();
});

test("rollback followed by sequence reuse cannot resurrect a deleted scope or its stale page",()=>{
  const {sql,db,compare,empty}=fixture();
  compare(1);
  sql.exec("BEGIN");
  db.setChunkVector("c0",basis(984),sig);
  assert.equal(compare(1,undefined,"documents",null,sig,basis(984)).length,1);
  const head=sql.exec("SELECT * FROM memory_index_snapshot").one();
  const pages=sql.exec("SELECT * FROM memory_index_pages").toArray();
  sql.exec("ROLLBACK");
  db.setChunkVector("c1",basis(984),sig);
  empty();
  sql.exec("INSERT INTO memory_index_snapshot VALUES(1,?,?,?)",head.slots,head.created,head.digest);
  for (const page of pages) sql.exec("INSERT INTO memory_index_pages VALUES (?,?)",page.page,page.data);
  assert.equal(compare(1,undefined,"documents",null,sig,basis(984)).length,0);
  assert.equal(compare(0,undefined,"conversations",null,sig,basis(984)).length,1);
  assert.equal(compare(0,undefined,"conversations","A",sig,basis(984)).length,0);
});

test("partial snapshot persistence failures cannot fail a good query or create a valid manifest",()=>{
  const {sql,compare,empty}=fixture();
  const exec=sql.exec;
  sql.exec=((q:string,...args:SqlStorageValue[])=>{
    if(q.startsWith("INSERT INTO memory_index_pages") && args[0]===1)throw Error("injected storage fault");
    return exec(q,...args);
  }) as typeof sql.exec;
  compare(1);
  empty();
  sql.exec=exec;
  compare(1);
  compare(0);
});

test("failed digest, absent schema and a transaction rolling back the first install leave no usable snapshot",()=>{
  const {sql,compare,empty}=fixture();
  const exec=sql.exec;
  sql.exec=((q:string,...args:SqlStorageValue[])=>{
    if (q.startsWith("CREATE TABLE IF NOT EXISTS memory_index_snapshot")) throw Error("unavailable");
    return exec(q,...args);
  }) as typeof sql.exec;
  compare(1);
  sql.exec=exec;
  const absent=()=>assert.equal(sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'memory_index_%'").toArray().length,0);
  absent();
  sql.exec("BEGIN");
  compare(1);
  compare(0);
  sql.exec("ROLLBACK");
  absent();
  compare(1);
  for (const invalid of [()=>"invalid",()=>{throw Error("no digest");}]) {
    compare(1,new MemoryDB(sql,false,{owner,digest:invalid}));
    empty();
    compare(1);
    compare(0);
  }
});

test("changing an existing row's model or moving a row between scopes does not reuse a stale snapshot",()=>{
  const {sql,db,compare,empty}=fixture();
  const q=basis(990);
  compare(1);
  db.setChunkVector("c3",q,sig);
  empty();
  assert.deepEqual(compare(1,undefined,"documents",null,sig,q).map(h=>h.row),[4]);
  sql.exec("UPDATE memory_chunks SET source='conversation',conv_id='A' WHERE id='c3'");
  empty();
  assert.equal(compare(1,undefined,"documents",null,sig,q).length,0);
  assert.equal(compare(0,undefined,"conversations","A",sig,q).length,0);
  assert.deepEqual(compare(0,undefined,"conversations","B",sig,q).map(h=>h.row),[4]);
  db.setChunkVector("c3",q,"next");
  empty();
  assert.equal(compare(1,undefined,"all",null,sig,q).length,0);
  assert.equal(compare(0,undefined,"all",null,sig,q).length,0);
  assert.equal(compare(1,undefined,"all",null,"next",q).length,1);
});
