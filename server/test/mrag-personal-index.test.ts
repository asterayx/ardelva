// Synthetic only. Compare serving results with the original exhaustive path.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryDB } from "../src/memory/db";
import { KeywordScorer, VectorMath } from "../src/memory/retrieval";
import type { KnowledgeChunk, SearchScope } from "../src/memory/model";
import { fakeSql } from "./memory-helpers";

const sig = "synthetic-1024";
function basis(index: number) {
  const v = new Float32Array(1024);
  v[index]=1;
  return v;
}

function dense(i: number) {
  const v = Float32Array.from({length:1024},(_,k)=>Math.cos((i+2)*(k+1)) / 100);
  v[770 + i%7] = 1;
  return VectorMath.normalized(v);
}

function chunk(i: number): KnowledgeChunk {
  const source = i%3 ? "conversation" : "note";
  return {id:"c"+i, source, sourceID:"s"+i, convID:source==="conversation" ? i%2?"A":"B" : null,
    title:"行", content:"编号 QA"+i, context:"", ord:0, created:i};
}

function fixture(n=600, vector=dense) {
  const sql = fakeSql();
  const db = new MemoryDB(sql);
  db.init();
  const rows = Array.from({length:n},(_,i)=>chunk(i));
  db.insertChunks(rows,rows.map((_,i)=>vector(i)),sig);
  const scans: number[] = [];
  const exec = sql.exec;
  sql.exec = ((q:string,...args:unknown[]) => {
    if (q.includes("rowid>? AND embed_sig=") && args[0]===0) scans.push(1);
    return exec(q,...args as SqlStorageValue[]);
  }) as typeof sql.exec;
  const compare = (q:Float32Array, scope:SearchScope="all", exclude:string|null=null, signature=sig) => {
    const actual=db.candidates.vectors(q,signature,scope,exclude,true);
    const reference=new MemoryDB(sql).candidates.vectors(q,signature,scope,exclude,false);
    assert.deepEqual(actual,reference);
    return actual;
  };
  return {db,sql,compare,scans};
}

test("全维尾部、范围、排除会话与作用域内同分截断均等于精算",()=>{
  const {compare}=fixture(1200,i=>i<750 ? basis(950) : dense(i));
  for (const scope of ["documents","conversations","all"] as const) {
    for (const query of [basis(950),basis(770),dense(900)]) compare(query,scope,"A");
  }
  assert.equal(compare(basis(950),"conversations").length,256);
});

test("同一行反复更新、删后复用和不同入口变更合并为增量，不全量重建",()=>{
  const {db,sql,compare,scans}=fixture();
  const q = basis(931);
  assert.equal(compare(q).length,0);
  const other = new MemoryDB(sql);
  other.setChunkVector("c6",basis(165),sig);
  other.setChunkVector("c6",q,sig);
  assert.deepEqual(compare(q).map(h=>h.row),[7]);
  other.deleteChunks("s6","note");
  db.insertChunks([chunk(601)],[q],sig);
  assert.equal(compare(q,"conversations","A").length,0);
  assert.equal(compare(q).length,1);
  db.deleteConversationChunks("A");
  assert.equal(compare(q).length,0);
  assert.equal(scans.length,6); // 1 build plus 5 reference calls.
  db.setChunkVector("c3",q,"new");
  assert.equal(compare(q).length,0);
  assert.equal(compare(q,"all",null,"new").length,1);
  db.resetVectors();
  assert.equal(compare(q,"all",null,"new").length,0);
});

test("变更溢出时重建，跨账号缓存淘汰后不会混入他人编号",()=>{
  const a=fixture(300,()=>basis(540)), b=fixture(300,()=>basis(541));
  assert.equal(a.compare(basis(540)).length,256);
  a.sql.exec("UPDATE memory_chunks SET embedding=?",basis(551).buffer);
  a.sql.exec("UPDATE memory_chunks SET embedding=?",basis(551).buffer);
  assert.equal(a.sql.exec("SELECT COUNT(*) n FROM memory_vector_changes").one().n,512);
  assert.equal(a.compare(basis(540)).length,0);
  assert.equal(a.scans.length,4);
  assert.equal(b.compare(basis(551)).length,0);
  assert.equal(a.compare(basis(551)).length,256);
  assert.equal(a.scans.length,5); // b does not evict a while both fit.
  for (let i=0;i<64;i++) {
    const reader = new MemoryDB(b.sql);
    assert.equal(reader.candidates.vectors(basis(541),sig,"all",null,true).length,256);
  }
  assert.equal(a.compare(basis(551)).length,256);
  assert.equal(a.scans.length,7); // evicted after 64 other readers.
});

test("不确定候选过多时退回分页，异维和非单位输入不使用量化",()=>{
  const {compare,scans}=fixture(2100,()=>dense(2));
  assert.equal(compare(dense(2)).length,256);
  assert.equal(scans.length,3); // cold build, exact fallback, reference.
  assert.equal(compare(Float32Array.of(1)).length,0);
  const q = basis(772);
  q[772]=3;
  assert.equal(compare(q).length,256);
  assert.equal(scans.length,7);
});

test("正常模式不写任何实验索引，广泛词项也先过滤再截断",()=>{
  const {db,sql}=fixture();
  db.candidates.vectors(basis(770),sig,"all",null,false);
  assert.equal(sql.exec("SELECT name FROM sqlite_master WHERE name='memory_vector_changes'").toArray().length,0);
  const rows=db.candidates.lexical("编号 QA579","documents");
  assert.ok(rows.has(580));
  assert.equal(rows.size,161);
  for(const row of rows) assert.equal((row-1)%3,0);
});

test("词法独有候选保留精确分，更新行号后旧范围不可见",()=>{
  const {db,sql}=fixture(320,i=>i%3 ? dense(i) : basis(850));
  const check = () => {
    const q=basis(835);
    const actual=new Map<number,number>([[1,-1],[2,-1],[3,-1],[4,-1]]);
    const truth=new Map(actual);
    db.candidates.vectors(q,sig,"all","A",true,actual);
    new MemoryDB(sql).candidates.vectors(q,sig,"all","A",false,truth);
    assert.deepEqual(actual,truth);
    return actual;
  };
  const s=check();
  assert.equal(s.get(1),0);
  assert.equal(s.get(2),-1);
  assert.notEqual(s.get(3),-1);
  sql.exec("UPDATE memory_chunks SET rowid=1001,conv_id='A' WHERE rowid=3");
  assert.equal(check().get(3),-1);
});

test("中文高频词、稀有编号与长问句的单次命中统计保留全部 IDF 分数",()=>{
  const texts = Array.from({length:230},(_,i)=>
    "编号 AX-"+i+" "+"交付回款节点".repeat(i%4===0?0:100)+(i%7===0?"蓝杉 项目 ÉTÉ":""));
  for (const query of ["","AX-1 对应的交付回款节点是什么？","项目 été 蓝杉",
      Array.from({length:70},(_,i)=>"AX-"+i).join(" ")]) {
    const q = [...new Set(KeywordScorer.tokens(query))].filter(
      t => [...t].length>=2 || (t.codePointAt(0)??0)>0x3000);
    const lowered = texts.map(t=>t.toLowerCase());
    const weights = q.map(t=>{
      const df = lowered.filter(s=>s.includes(t)).length;
      return Math.log((texts.length-df+0.5)/(df+0.5)+1);
    });
    const total=weights.reduce((a,b)=>a+b,0);
    const reference=lowered.map(s=>total
      ? q.reduce((score,term,j)=>score+(s.includes(term)?weights[j]:0),0)/total : 0);
    assert.deepEqual(KeywordScorer.scores(query,texts),reference);
  }
});

for (const more of [false,true]) test("事务回滚复用变更序号后仍按已提交的来源隔离"+(more?"，含后续变更":""),()=>{
  const {sql,compare,db}=fixture(300,()=>basis(12));
  const q=basis(33);
  assert.equal(compare(q,"documents").length,0);
  sql.exec("BEGIN");
  db.setChunkVector("c0",q,sig);
  assert.deepEqual(compare(q,"documents").map(h=>h.row),[1]);
  sql.exec("ROLLBACK");
  // The next writer reuses seq=1, but the affected row and source differ.
  new MemoryDB(sql).setChunkVector("c1",q,sig);
  if(more)db.setChunkVector("c2",basis(44),sig);
  assert.equal(compare(q,"documents").length,0);
  assert.deepEqual(compare(q,"conversations").map(h=>h.row),[2]);
});

test("首次建索引的事务回滚后能重新安装变更跟踪",()=>{
  const {sql,compare,db}=fixture(300,()=>basis(12));
  sql.exec("BEGIN");
  db.setChunkVector("c4",basis(18),sig);
  assert.equal(compare(basis(18)).length,1);
  sql.exec("ROLLBACK");
  assert.equal(compare(basis(18)).length,0);
  db.setChunkVector("c9",basis(18),sig);
  assert.deepEqual(compare(basis(18)).map(h=>h.row),[10]);
});

test("候选正文按当前范围读取，跨入口写入、事务和行号复用后与直读一致",()=>{
  const {sql,compare,db}=fixture(320,()=>basis(12));
  const cached=new MemoryDB(sql,true);
  const read=(keys:Set<number>)=>{
    const rows=cached.chunksByRows(keys,false);
    assert.deepEqual(rows,db.chunksByRows(keys,false));
    return rows;
  };
  const keys=new Set([300,2,1,4,5]);
  read(keys); // Without a vector log the opt-in path reads directly.
  compare(basis(12));
  const first=read(keys);
  first[0].chunk.content="mutated";
  assert.notEqual(read(keys)[0].chunk.content,"mutated");
  assert.deepEqual(cached.chunksByRows(keys,true),db.chunksByRows(keys,true));
  for(const scope of ["all","documents","conversations"] as const)
    for(const exclude of ["A","B",null])read(db.candidates.lexical("编号 QA0",scope,exclude));
  sql.exec("BEGIN");
  sql.exec("UPDATE memory_chunks SET content='pending' WHERE rowid=1");
  assert.equal(read(keys)[0].chunk.content,"pending");
  sql.exec("ROLLBACK");
  sql.exec("UPDATE memory_chunks SET content='committed' WHERE rowid=2");
  assert.equal(read(keys)[1].chunk.content,"committed");
  db.deleteChunks("s0","note");
  assert.equal(read(keys).length,4);
  sql.exec("UPDATE memory_chunks SET rowid=1 WHERE rowid=3");
  assert.equal(read(keys)[0].chunk.id,"c2");
  sql.exec("UPDATE memory_chunks SET content=? WHERE rowid=1","字".repeat(270000));
  read(keys);
  read(new Set(Array.from({length:320},(_,n)=>320-n)));
  read(keys);
  const other=fixture(320,()=>basis(16));
  other.compare(basis(16));
  assert.equal(new MemoryDB(other.sql,true).chunksByRows(keys,false)[0].chunk.id,"c0");
});

test("回滚临时文档范围后不能把对话片段作为文档召回",()=>{
  const {sql,db,compare}=fixture(300,()=>basis(1));
  db.setChunkVector("c1",basis(55),sig);
  assert.equal(compare(basis(55),"documents").length,0);
  sql.exec("BEGIN");
  sql.exec("UPDATE memory_chunks SET source='note' WHERE id='c1'");
  assert.equal(compare(basis(55),"documents").length,1);
  sql.exec("ROLLBACK");
  sql.exec("UPDATE memory_chunks SET title='changed' WHERE id='c2'");
  assert.equal(compare(basis(55),"documents").length,0);
  assert.equal(compare(basis(55),"conversations","A").length,0);
  assert.equal(compare(basis(55),"conversations").length,1);
});
