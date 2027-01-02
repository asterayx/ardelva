// Synthetic only. Use the same lexical writes, ranking and ACL checks as the Org.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { activeService, EmbeddingClient, RerankClient } from "../src/memory/retrieval";
import { defaultConfig } from "../src/defaults";
import { candidates, rankPassages } from "../src/org/knowledge";
import { KnowledgeIndex, materialize, signatureFor } from "../src/org/knowledgeIndex";
import { backfillPostings, initPostings, lookup } from "../src/rag/postings";
import { exactHits, identifiers, rerankPool } from "../src/rag/lexical";

function fixture(){
  const db=fakeSql();
  db.exec(`CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER);
    CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,kind TEXT,rev INTEGER,title TEXT,deleted INTEGER,extra TEXT,modified INTEGER);
    CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT);
    CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);
    CREATE TABLE document_grants(item TEXT,subject TEXT);
    INSERT INTO spaces VALUES('a','A',0),('b','B',0)`);
  const cfg=defaultConfig(false,{baseURL:"https://example.invalid/v1"});
  const model=activeService(cfg,"embedding")!;
  const index=new KnowledgeIndex({sql:db,transactionSync:fn=>fn()},()=>model,async()=>"");
  function seed(id:string,body:string,room="a"){
    db.exec("INSERT INTO space_items VALUES(?,?,'note',1,'合同',0,'{}',1)",id,room);
    db.exec("INSERT INTO space_versions VALUES(?,1,?)",id,body);
    materialize(db,id,1,body);
  }
  return {db,cfg,model,index,seed};
}

test("Shared postings support upgrade, bounded backfill, update, deletion and raw FTS punctuation",()=>{
  const db=fakeSql();
  db.exec(`CREATE TABLE memory_chunks(title,context,content)`);
  for(const body of ["编号 A-17x", "编号 A-17X"])db.exec("INSERT INTO memory_chunks VALUES('采购','',?)",body);
  assert.ok(initPostings(db,"memory_chunks"));
  assert.equal(backfillPostings(db,"memory_chunks",1),false);
  assert.equal(lookup(db,"memory_chunks","A-17x"),null);
  assert.ok(backfillPostings(db,"memory_chunks",1));
  const exact=()=>{
    const lookupCode=lookup(db,"memory_chunks",'"A-17x" OR * NOT',"exact")!;
    return db.exec(lookupCode.sql,...lookupCode.bindings).toArray();
  };
  assert.deepEqual(exact(),[{rowid:1}]);
  db.exec("UPDATE memory_chunks SET content='新编号 A-17x' WHERE rowid=2");
  db.exec("DELETE FROM memory_chunks WHERE rowid=1");
  assert.ok(backfillPostings(db,"memory_chunks"));
  assert.deepEqual(exact(),[{rowid:2}]);
  db.exec("DELETE FROM memory_chunks");
  assert.deepEqual(exact(),[]);
  assert.equal(exactHits(identifiers("单号 A-17x"),"A-17X 或 A-17xx"),0);
});

test("No FTS5 extension leaves a usable fallback and never masks unrelated errors",()=>{
  const missing={exec(){throw Error("no such module: fts5")}} as unknown as SqlStorage;
  assert.equal(initPostings(missing,"team_passages"),false);
  assert.equal(lookup(missing,"team_passages","hi"),null);
  const full={exec(){throw Error("disk full")}} as unknown as SqlStorage;
  assert.throws(()=>initPostings(full,"team_passages"),/disk full/);
});

test("Exact ID survives case variants, document ACL and room filter before the postings cap",async()=>{
  const {db,seed,cfg}=fixture();
  for(let i=0;i<40;i++)seed("case"+i,"合同编号 ABC-784");
  seed("target","合同编号 AbC-784");
  const denied=[];
  for(let i=0;i<64;i++){
    denied.push("hidden"+i);
    seed(denied[i],"合同编号 AbC-784");
    seed("other"+i,"合同编号 AbC-784","b");
    seed("more"+i,"合同编号 ABC-784");
  }
  const question="合同编号 AbC-784 在哪里？";
  const run=()=>candidates(db,["a"],question,denied);
  const batch=run();
  assert.equal(batch.docs[0].id,"target");
  assert.equal(batch.partial,false);
  assert.equal(batch.complete,false);
  cfg.services=[];
  const ranked=await rankPassages(db,batch.docs,question,cfg,async()=>"",docs=>{
    assert.ok(docs.every(d=>d.space==="a" && !denied.includes(d.id)));
  },["a"],denied,false,new AbortController().signal);
  assert.equal(ranked.sources[0].id,"target");
  db.exec("UPDATE space_items SET deleted=1 WHERE id='target'");
  assert.ok(run().docs.every(d=>d.id!=="target"));
});

test("Rotating bounded semantic scan reaches the tail independently and exposes partial coverage",async t=>{
  const {db,seed,cfg,model}=fixture();
  cfg.services=[model];
  for(let i=0;i<80;i++)seed("d"+i,"无关");
  db.exec("UPDATE team_passages SET signature=?,vector=?",signatureFor(model),Float32Array.of(0,1).buffer);
  db.exec("UPDATE team_passages SET vector=? WHERE id='d79'",Float32Array.of(1,0).buffer);
  t.mock.method(EmbeddingClient.prototype,"embedOne",async()=>Float32Array.of(1,0));
  t.mock.method(Math,"random",()=>0.999);
  const run=async(limit:number)=>{
    const pool=candidates(db,["a"],"蔷薇");
    assert.ok(!pool.docs.some(d=>d.id==="d79"));
    return rankPassages(db,pool.docs,"蔷薇",cfg,async()=>"",()=>{},["a"],[],false,new AbortController().signal,limit);
  };
  const limited=await run(3),full=await run(80);
  assert.ok(limited.partial && !full.partial);
  assert.equal(limited.sources[0].id,"d79");
  assert.equal(full.sources[0].id,"d79");
  assert.deepEqual(limited.methods,["全文","向量"]);
});

test("Authorization revoked during credential wait blocks rerank",async t=>{
  const {db,seed,cfg}=fixture();
  seed("one","甲");seed("two","乙");
  cfg.services=[activeService(cfg,"rerank")!];
  let calls=0,revoked=false;
  t.mock.method(RerankClient.prototype,"rerank",async()=>{calls++; return []});
  const pool=candidates(db,["a"],"甲");
  await assert.rejects(rankPassages(db,pool.docs,"甲",cfg,async()=>{revoked=true;return ""},
    ()=>{if(revoked)throw Error("revoked")},["a"],[],true,new AbortController().signal),/revoked/);
  assert.equal(calls,0);
});

test("Approval date survives reconfiguration, revoked or expired facts never reach embedding",async t=>{
  const {db,seed,index}=fixture();
  seed("fact","合成定价");
  const at=Date.now()+60_000;
  const change=(extra:object)=>db.exec("UPDATE space_items SET kind='memory',extra=? WHERE id='fact'",
    JSON.stringify({approved:true,approvedRev:1,...extra}));
  let calls=0;
  t.mock.method(EmbeddingClient.prototype,"embed",async()=>{calls++;return [Float32Array.of(1,0)]});
  change({effectiveFrom:at});
  await index.run();
  assert.equal(index.next(),at);
  assert.equal(candidates(db,["a"],"定价").docs.length,0);
  index.configure(true);
  assert.equal(index.next(),at);
  change({approvedRev:2});
  await index.run();
  assert.equal(index.next(),null);
  change({effectiveUntil:Date.now()-1});
  await index.run();
  assert.equal(index.next(),null);
  assert.equal(calls,0);
  change({effectiveFrom:Date.now()-1});
  await index.run();
  assert.equal(calls,1);
  assert.equal(candidates(db,["a"],"定价").docs[0].id,"fact");
});

test("Translated answers reach the team reranker without displacing exact identifiers or changing fallback",async t=>{
  const {db,seed,cfg,model}=fixture();
  const question="采购配置 供应商 收货";
  for(let i=0;i<24;i++)seed("d"+i,question+" Brand42 37signals");
  for(let i=0;i<12;i++)seed("v"+i,"Buying Settings #"+i+"!");
  seed("exact","37signals 编号 AX-987");
  seed("private","Private document");
  db.exec("UPDATE team_passages SET signature=?,vector=?",signatureFor(model),Float32Array.of(.25,.968).buffer);
  for(let i=0;i<12;i++){
    const x=.99-i*.02;
    db.exec("UPDATE team_passages SET vector=? WHERE id=?",Float32Array.of(x,Math.sqrt(1-x*x)).buffer,"v"+i);
  }
  db.exec("UPDATE team_passages SET vector=? WHERE id='private'",Float32Array.of(1,0).buffer);
  t.mock.method(EmbeddingClient.prototype,"embedOne",async()=>Float32Array.of(1,0));
  let sent:string[]=[],offline=false;
  t.mock.method(RerankClient.prototype,"rerank",async(_q:string,docs:string[])=>{
    sent=docs;
    if(offline)throw Error("offline");
    return docs.map((text,index)=>({index,score:text.includes("#9!")?1:.8}));
  });
  const run=async(q:string)=>{
    const batch=candidates(db,["a"],q,["private"]);
    return rankPassages(db,batch.docs,q,cfg,async()=>"",()=>{},["a"],["private"],false,new AbortController().signal);
  };
  const result=await run(question);
  assert.equal(sent.length,16);
  assert.ok(sent.every(s=>!s.includes("Private document")));
  for(let i=0;i<10;i++)assert.ok(sent.some(s=>s.includes("#"+i+"!")));
  assert.equal(result.sources[0].id,"v9");
  assert.equal((await run(question+" AX-987")).sources[0].id,"exact");
  assert.equal((await run(question+" Brand42")).sources[0].id,"v9");
  assert.ok(sent.filter(s=>s.includes("Brand42")).length>=6);
  assert.ok((await run("Brand42")).sources.every(d=>d.text.includes("Brand42")));
  const mixed="37signals 的 1:1s 指南建议经理与新员工多久谈一次？";
  assert.deepEqual(identifiers(mixed),["37signals","1s"]);
  assert.equal((await run(mixed)).sources[0].id,"v9");
  assert.equal((await run("37signals 的 AX-987 付款节点")).sources[0].id,"exact");
  assert.ok(sent.some(s=>s.includes("#9!")));
  offline=true;
  const failed=await run(question);
  assert.ok(failed.partial && failed.methods.includes("重排不可用"));
  cfg.services=[model];
  assert.deepEqual(failed.sources,(await run(question)).sources);
});

test("A repeated contract title keeps exact priority and low-score protection",async t=>{
  const {db,seed,cfg,model}=fixture();
  seed("other","AX-988 付款节点和违约金");
  db.exec("UPDATE team_passages SET signature=?,vector=?",signatureFor(model),Float32Array.of(1,0).buffer);
  t.mock.method(EmbeddingClient.prototype,"embedOne",async()=>Float32Array.of(1,0));
  Object.assign(activeService(cfg,"rerank")!,{model:"Qwen3-Reranker-4B",qwenTemplate:true});
  t.mock.method(RerankClient.prototype,"rerank",async(_q:string,docs:string[])=>
    docs.map((text,index)=>({index,score:text.includes("AX-988")?1:.001})));
  for(const [code,documents] of [["AX-987",1],["AX987",1],["AX-987",8],["12345678",16]] as const){
    const passages=Array.from({length:16},(_,i)=>({space:"a",room:"A",id:"contract"+(i%documents),
      rev:1,title:code+" 采购合同.md",part:i,text:"付款条款"}));
    const result=await rankPassages(db,passages,code+" 的付款节点和违约金条款是什么？",
      cfg,async()=>"",()=>{},["a"],[],false,new AbortController().signal);
    assert.ok(result.methods.includes("重排"));
    assert.equal(result.sources[0]?.title,code+" 采购合同.md");
    assert.ok(result.sources.every(d=>d.id!=="other"));
  }
});

test("Negative semantic quota cannot replace a lexical hit",()=>{
  const hits=[{vector:.1},{vector:.3},{vector:.9}];
  assert.deepEqual(rerankPool(hits,2,new Map(),-1),hits.slice(0,2));
});

test("discounted common identifiers no longer outrank better RRF hits below the semantic quota threshold",async t=>{
  const {db,seed,cfg,model}=fixture();
  for(let i=0;i<16;i++)seed("brand"+i,"GPT4");
  seed("target","delivery payment warranty target");
  db.exec("UPDATE team_passages SET signature=?,vector=?",signatureFor(model),Float32Array.of(.01,.99995).buffer);
  db.exec("UPDATE team_passages SET vector=? WHERE id='target'",Float32Array.of(.19,.98178).buffer);
  t.mock.method(EmbeddingClient.prototype,"embedOne",async()=>Float32Array.of(1,0));
  let seen=false;
  t.mock.method(RerankClient.prototype,"rerank",async(_q:string,docs:string[])=>{
    seen=docs.some(d=>d.includes("target"));
    return docs.map((_,index)=>({index,score:.9}));
  });
  const q="GPT4 delivery payment warranty";
  const batch=candidates(db,["a"],q);
  await rankPassages(db,batch.docs,q,cfg,async()=>"",()=>{},["a"],[],batch.complete,new AbortController().signal);
  assert.ok(seen);
});
