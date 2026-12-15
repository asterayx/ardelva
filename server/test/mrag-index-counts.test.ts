import {createHash} from "node:crypto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {fakeSql} from "./memory-helpers";
import {MemoryDB} from "../src/memory/db";

test("opt-in chunk counts stay exact across migrations, nulls, edits and rollback",()=>{
  const sql=fakeSql(),base=new MemoryDB(sql);
  base.init();
  const indexes=()=>sql.exec("SELECT name FROM sqlite_master WHERE name IN ('memory_chunks_ready','memory_chunks_kind')").toArray();
  assert.equal(indexes().length,0);
  const vector=new Float32Array([1,0]).buffer;
  const put=(id:string,source:string|null,blob:ArrayBuffer|null,sig:string|null)=>
    sql.exec("INSERT OR REPLACE INTO memory_chunks(id,source,embedding,embed_sig) VALUES(?,?,?,?)",id,source,blob,sig);
  put("one","conversation",vector,"v1");
  put("two","note",null,"v1");
  put("three",null,vector,null);
  put("four","document",vector,"v2");
  const opt=new MemoryDB(sql,false,undefined,true);
  opt.init();
  opt.init();
  assert.equal(indexes().length,2);
  function compare(){
    for(const sig of ["v1","v2","other","",null])assert.deepEqual(opt.chunkStats(sig),base.chunkStats(sig));
  }
  compare();
  assert.deepEqual(opt.chunkStats("v1"),{total:4,done:1,conversations:1});
  sql.exec("BEGIN");
  put("one","note",vector,"v2");
  put("five","conversation",vector,"v1");
  sql.exec("DELETE FROM memory_chunks WHERE id='four'");
  compare();
  sql.exec("ROLLBACK");
  compare();
  assert.deepEqual(opt.chunkStats("v1"),{total:4,done:1,conversations:1});
  opt.resetVectors();
  compare();
  sql.exec("DELETE FROM memory_chunks");
  compare();
});

test("staging keeps no live index and cannot resurrect a deleted vector",()=>{
  const sql=fakeSql();
  const snapshot={owner:"staging-test",digest:(v:Uint8Array)=>createHash("sha256").update(v).digest("hex")};
  const db=new MemoryDB(sql,false,snapshot,true);
  db.init();
  const signature="test-model";
  const q=new Float32Array(1024);
  q[0]=1;
  const v=new Float32Array(1024);
  v[1]=1;
  const chunks=Array.from({length:512},(_,i)=>({id:"c"+i,sourceID:"s"+i,source:"note" as const,convID:null,
    title:"title",content:"text",context:"",ord:0,created:1}));
  db.insertChunks(chunks,chunks.map((_,i)=>i?v:q),signature);
  assert.equal(new MemoryDB(sql).candidates.stageSnapshot(signature),false);
  assert.ok(db.candidates.stageSnapshot(signature));
  assert.equal(sql.exec("SELECT slots FROM memory_index_snapshot").one().slots,512);
  const fresh=()=>new MemoryDB(sql,false,snapshot,true);
  const compare=()=>{
    const actual=fresh().candidates.vectors(q,signature,"all",null,true);
    assert.deepEqual(actual,new MemoryDB(sql).candidates.vectors(q,signature,"all",null,false));
    return actual;
  };
  const before=compare();
  db.deleteChunks("s0","note");
  assert.equal(sql.exec("SELECT count(*) AS n FROM memory_index_snapshot").one().n,0);
  assert.notDeepEqual(compare(),before);
});
