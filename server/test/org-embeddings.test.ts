import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import { TEAM_DOCUMENT_VECTORS } from "../src/rag/budget";
import { KnowledgeIndex, liveSpaceSearchStats } from "../src/org/knowledgeIndex";
import { candidates } from "../src/org/knowledge";
import { EmbeddingClient } from "../src/memory/retrieval";
import { fakeSql } from "./memory-helpers";
import type { ServiceConfig } from "../src/types";

function harness(t:TestContext) {
  const sql=fakeSql();
  sql.exec(`CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER DEFAULT 0);
    CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,kind TEXT,rev INTEGER,title TEXT,deleted INTEGER,extra TEXT,modified INTEGER);
    CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT);
    CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);
    CREATE TABLE document_grants(item TEXT,subject TEXT);
    INSERT INTO spaces VALUES('a','A',0);`);
  const store={sql,transactionSync:<T>(f:()=>T)=>f()};
  let cfg:ServiceConfig|null={id:"s",model:"M",baseURL:"https://example.org",dimensions:2} as ServiceConfig;
  const calls:string[][]=[];
  let provider=async(input:string[])=>input.map(()=>Float32Array.of(1,0));
  t.mock.method(EmbeddingClient.prototype,"embed",async(input:string[])=>{
    calls.push(input);
    return provider(input);
  });
  const open=()=>new KnowledgeIndex(store,()=>cfg,async()=>"");
  const index=open();
  function save(id:string,body:string,rev=1,title=id){
    sql.exec("INSERT INTO space_versions VALUES(?,?,?)",id,rev,body);
    if(rev===1)sql.exec("INSERT INTO space_items VALUES(?,'a','note',1,?,0,'{}',1)",id,title);
    else sql.exec("UPDATE space_items SET rev=?,title=? WHERE id=?",rev,title,id);
  }
  return {index,sql,open,save,calls,configure:(model:string)=>{
    cfg=model?{id:"s",model,baseURL:"https://example.org",dimensions:2} as ServiceConfig:null;
    index.configure();
  },setProvider:(fn:typeof provider)=>{provider=fn;}};
}

test("incremental index survives restart, reuses unchanged spans and never waits in lexical search",async t=>{
  const {index,sql,open,save,calls}=harness(t);
  const text="甲".repeat(2500);
  save("one",text);
  await index.run();
  assert.equal(calls[0].length,3);
  const reopened=open();
  assert.equal(reopened.next(),null);
  assert.equal(reopened.status().ready,1);
  save("one",text.slice(0,-1)+"乙",2);
  assert.equal(reopened.status().pending,1);
  const fresh=candidates(sql,["a"],"乙");
  assert.ok(fresh.docs.some(p=>p.rev===2 && p.text.endsWith("乙")));
  assert.equal(calls.length,1);
  await reopened.run();
  assert.equal(calls[1].length,1);
  assert.ok(calls[1][0].endsWith("乙"));
  save("one",text.slice(0,-1)+"乙",3);
  await reopened.run();
  assert.equal(calls.length,2);
  save("one",text,4,"Renamed");
  await reopened.run();
  assert.equal(calls[2].length,3);
  save("one","short",5,"Renamed");
  await reopened.run();
  assert.equal(sql.exec("SELECT * FROM team_passages").toArray().length,1);
});

test("batch cap, configuration change and explicit rebuild",async t=>{
  const {index,configure,save,calls}=harness(t);
  configure("");
  for(let i=0;i<35;i++)save("doc"+i,"body");
  assert.equal(index.next(),null);
  assert.equal(index.status().model,null);
  configure("A");
  await Promise.all([index.run(),index.run()]);
  assert.equal(index.status().ready,32);
  await index.run();
  assert.deepEqual(calls.map(xs=>xs.length),[32,3]);
  configure("B");
  assert.equal(index.status().pending,35);
  await index.run();
  index.configure(true);
  assert.equal(index.status().ready,0);
  await index.run();
  await index.run();
  assert.equal(index.status().ready,35);
});

test("private, archived, deleted and unapproved items are excluded from automatic embeddings",async t=>{
  const {sql,index,calls,save}=harness(t);
  save("closed","secret");
  save("draft","draft");
  save("removed","trash");
  sql.exec("INSERT INTO document_access VALUES('closed',0)");
  sql.exec("UPDATE space_items SET kind='memory' WHERE id='draft'");
  sql.exec("UPDATE space_items SET deleted=1 WHERE id='removed'");
  await index.run();
  assert.equal(calls.length,0);
  assert.equal(index.status().lexical,1);
  sql.exec("INSERT INTO document_grants VALUES('closed','u:viewer')");
  sql.exec("UPDATE spaces SET archived=1");
  await index.run();
  assert.equal(calls.length,0);
  sql.exec("UPDATE spaces SET archived=0");
  await index.run();
  assert.deepEqual(calls,[["closed\nsecret"]]);
  sql.exec("UPDATE space_items SET deleted=1780000000000 WHERE id='closed'");
  assert.equal(sql.exec("SELECT * FROM team_passages").toArray().length,0);
});

for(const change of ["edit","delete","config","rebuild","restrict","archive"]){
  test("inflight results discarded after "+change,async t=>{
    const {index,sql,save,configure,setProvider}=harness(t);
    save("one","old");
    setProvider(async()=>{
      if(change==="edit")save("one","fresh",2);
      if(change==="delete")sql.exec("UPDATE space_items SET deleted=1");
      if(change==="config")configure("new");
      if(change==="rebuild")index.configure(true);
      if(change==="restrict")sql.exec("INSERT INTO document_access VALUES('one',0)");
      if(change==="archive")sql.exec("UPDATE spaces SET archived=1");
      return [Float32Array.of(0,1)];
    });
    await index.run();
    assert.equal(sql.exec("SELECT * FROM team_passages WHERE vector IS NOT NULL").toArray().length,0);
    assert.equal(index.status().ready,0);
  });
}

test("backoff survives restart, failed rows can be retried without touching successful ones",async t=>{
  const {index,sql,open,calls,save,setProvider}=harness(t);
  save("a","bad");save("b","good");
  let fail=true;
  setProvider(async texts=>{
    if(fail&&texts.some(text=>text.endsWith("bad")))throw Error("do not log provider content");
    return texts.map(()=>Float32Array.of(1,0));
  });
  await index.run();
  const next=open();
  assert.ok(next.next()!>Date.now());
  for(let n=0;n<4;n++){
    sql.exec("UPDATE team_index_jobs SET due=0 WHERE due>0");
    await next.run();
  }
  assert.equal(next.status().ready,1);
  assert.equal(next.status().failed,1);
  assert.equal(next.next(),null);
  fail=false;
  next.retry();
  await next.run();
  assert.deepEqual(calls.at(-1),["a\nbad"]);
  assert.equal(next.status().ready,2);
});

test("空间记忆审批控制全文与向量候选，撤批在后台清理前就生效", async t => {
  const { sql, save, calls, index } = harness(t);
  const find = (rooms = ["a"], denied: string[] = []) => candidates(sql, rooms, "青岚", denied).docs;
  save("rule", "青岚旧流程");
  const approve = (approved: boolean) => sql.exec(
    "UPDATE space_items SET kind='memory',extra=? WHERE id='rule'", JSON.stringify({ approved }));
  approve(false);
  assert.deepEqual(find(), []);
  await index.run();
  assert.deepEqual(calls, []);
  save("rule", "青岚旧流程", 2);
  approve(true);
  await index.run();
  assert.deepEqual(calls, [["rule\n青岚旧流程"]]);
  assert.deepEqual(find().map(d => d.rev), [2]);
  assert.deepEqual(find(["a"], ["rule"]), []);
  assert.deepEqual(find(["b"]), []);
  save("rule", "青岚新流程", 3);
  approve(false);
  assert.deepEqual(find(), []);
  await index.run();
  assert.equal(calls.length, 1);
  save("rule", "青岚新流程", 4);
  approve(true);
  assert.deepEqual(find().map(d => [d.rev, d.text]), [[4, "青岚新流程"]]);
  await index.run();
  assert.deepEqual(calls.at(-1), ["rule\n青岚新流程"]);
});

test("组织长文保留所有关键词片段，预算外片段不补算，换版释放额度",async t=>{
  const {index,sql,open,save,calls}=harness(t);
  const body=Array.from({length:210},(_,i)=>("采购合同 编号 CT-"+(81000+i)+" ").padStart(1100,"甲")).join("");
  save("long",body);
  for(let i=0;i<4;i++)await index.run();
  assert.equal(calls.flat().length,60);
  assert.equal(index.next(),null);
  assert.equal(open().status().ready,1);
  const rows=sql.exec<{part:number;dense:number;vector:ArrayBuffer|null}>(
    "SELECT part,dense,vector FROM team_passages ORDER BY part").toArray();
  assert.equal(rows.length,210);
  assert.ok(rows[0].vector && rows.at(-1)!.vector);
  assert.ok(rows.every(r=>!!r.vector===!!r.dense));
  const sparse=rows.find(r=>!r.dense)!;
  const query="CT-"+(81000+sparse.part);
  assert.ok(candidates(sql,["a"],query).docs.some(d=>d.part===sparse.part));
  assert.deepEqual(candidates(sql,["a"],query,["long"]).docs,[]);
  assert.deepEqual(candidates(sql,["b"],query).docs,[]);
  assert.equal(candidates(sql,["a"],"CT-81209").docs[0].part,209);
  index.configure(true);
  for(let i=0;i<4;i++)await index.run();
  assert.equal(calls.flat().length,120);
  assert.equal(index.next(),null);
  save("long","NEW-9911",2);
  await index.run();
  assert.equal(sql.exec("SELECT used FROM team_passages_budget").one().used,1);
  assert.ok(candidates(sql,["a"],query).docs.every(p=>p.rev===2 && !p.text.includes(query)));
  sql.exec("UPDATE space_items SET deleted=1 WHERE id='long'");
  assert.equal(sql.exec("SELECT used FROM team_passages_budget").one().used,0);
});

test("组织库额度用尽时仅关键词可用，释放后重建补算",async t=>{
  const {index,sql,save,calls}=harness(t);
  sql.exec("UPDATE team_passages_budget SET used=?",TEAM_DOCUMENT_VECTORS);
  save("waiting","签收单 ORG-79401");
  await index.run();
  assert.equal(index.status().lexical,1);
  assert.equal(index.status().ready,0);
  assert.equal(calls.length,0);
  assert.equal(candidates(sql,["a"],"ORG-79401").docs[0].id,"waiting");
  sql.exec("UPDATE team_passages_budget SET used=used-1");
  index.configure(true);
  await index.run();
  assert.equal(index.status().ready,1);
  assert.equal(calls.flat().length,1);
});

test("spaceStatus 按空间与权限裁剪索引就绪度与段落数", async t => {
  const { index, sql, save } = harness(t);
  sql.exec("INSERT INTO spaces VALUES('b','B',0)");
  save("pub", "公开文档内容");
  save("secret", "受限文档内容");
  sql.exec("INSERT INTO space_items VALUES('other','b','note',1,'其他空间',0,'{}',1)");
  sql.exec("INSERT INTO space_versions VALUES('other',1,'跨空间文档')");
  await index.run();
  const full = index.spaceStatus("a", [], true);
  assert.equal(full.indexed, true);
  assert.equal(full.vectorModel, true);
  assert.equal(full.rerank, true);
  assert.equal(full.eligible, 2);
  assert.equal(full.ready, 2);
  assert.equal(full.pending, 0);
  assert.equal(full.failed, 0);
  assert.equal(full.passages, 2);
  const restricted = index.spaceStatus("a", ["secret"], false);
  assert.equal(restricted.eligible, 1);
  assert.equal(restricted.ready, 1);
  assert.equal(restricted.passages, 1);
  assert.equal(restricted.rerank, false);
  const live = liveSpaceSearchStats(sql, "a", ["secret"], true);
  assert.equal(live.indexed, false);
  assert.equal(live.vectorModel, false);
  assert.equal(live.rerank, true);
  assert.equal(live.eligible, 1);
  assert.equal(live.lexical, 1);
});

