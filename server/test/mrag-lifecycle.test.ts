import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryService, type MemoryDeps } from "../src/memory";
import { MemoryDB } from "../src/memory/db";
import { retryConfig, sendJSON } from "../src/memory/http";
import { embeddingSignature, EmbeddingClient } from "../src/memory/retrieval";
import { NotesService } from "../src/notes";
import { emptyConfig, type ServiceConfig } from "../src/types";
import { fakeSql } from "./memory-helpers";

function harness() {
  const sql = fakeSql();
  const cfg = emptyConfig();
  const deps: MemoryDeps = {sql, config:()=>cfg, secret:async()=>"", timeZone:()=>"UTC",
    complete:async()=>{throw Error("unexpected generation");},readText:async()=>null,note(){},changed(){}};
  const open = () => {
    const svc = new MemoryService(deps);
    svc.init();
    return svc;
  };
  return {sql,cfg,deps,open};
}

function provider(kind:ServiceConfig["kind"]): ServiceConfig {
  return {id:"fixture",kind,name:"fixture",model:"Qwen3-Embedding-8B",dimensions:1024,
    language:"",baseURL:"https://example.invalid/v1",extraHeaders:""};
}

test("旧版保存和刷新之间重启，旧片段不再可见且能追赶到新版", async () => {
  const {sql,open} = harness();
  let svc = open();
  const notes = new NotesService({
    sql,bucket:{} as R2Bucket,blobPrefix:()=>"fixture/",changed(){},
    index:(id,path,text)=>svc.indexNote(id,path,text),unindex:id=>svc.deleteNote(id),
    saved:()=>{},timeZone:()=>"UTC",conversation:()=>null,
  });
  notes.init();
  const save = (baseRev:number,content:string)=>notes.saveMd({path:"项目.md",baseRev,content},"web");
  const old = await save(0,"OLD1212");
  await notes.flushIndex();
  const options = {scope:"documents" as const, localOnly:true};
  const [stale] = (await svc.search("OLD1212",options)).hits;
  assert.ok(stale && svc.isCurrentHit(stale));
  await save(old.note.rev,"NEW2323");
  assert.ok(new MemoryDB(sql).hasChunks(old.note.id));
  svc = open();
  assert.equal(svc.isCurrentHit(stale),false);
  assert.deepEqual((await svc.search("OLD1212",options)).hits,[]);
  await notes.flushIndex();
  assert.equal((await svc.search("NEW2323",options)).hits[0].chunk?.content,"NEW2323");
});

test("联查的本地检索不加载密钥、不嵌入、不重排，含大小写和旧引用复核",async t=>{
  const {open,cfg,deps} = harness();
  const svc = open();
  await svc.indexNote("A","笔记.md","AzX-19b");
  await svc.indexNote("B","笔记.md","AZX-19B");
  cfg.services = [provider("openaiEmbedding"),provider("rerankAPI")];
  const secret = t.mock.method(deps,"secret", async()=>{throw Error("unexpected");});
  const fetch = t.mock.method(globalThis,"fetch",async()=>{throw Error("unexpected");});
  const reader = open();
  const hits = (await reader.search("AzX-19b", {localOnly:true})).hits;
  assert.deepEqual(hits.map(h=>h.chunk?.sourceID),["A"]);
  await reader.idle();
  assert.equal(secret.mock.callCount(),0);
  assert.equal(fetch.mock.callCount(),0);
  reader.deleteNote("A");
  assert.ok(!reader.isCurrentHit(hits[0]));
});

for (const status of [307,308]) test("模型出站禁止重定向 " + status, async t => {
  const calls:string[] = [];
  t.mock.method(globalThis,"fetch", async (url:string) => {
    calls.push(url);
    return new Response(null,{status,headers:{location:"https://other.invalid/v1"}});
  });
  await assert.rejects(sendJSON("https://example.invalid/v1",{method:"POST",body:"SYNTHETIC"}), /HTTP 30[78]/);
  assert.deepEqual(calls,["https://example.invalid/v1"]);
});

for (const kind of ["openaiEmbedding","rerankAPI"] as const) {
  for (const when of ["secret","retry"]) test(kind + " 同 ID 换配置终止旧出站 " + when, async t=>{
    const {open,cfg,deps} = harness();
    const svc = open();
    if (kind==="rerankAPI") await svc.indexNote("A","项目.md","蓝杉核销");
    const item = provider(kind);
    cfg.services = [item];
    const sig = embeddingSignature(item);
    const change = () => {
      if (kind==="rerankAPI") item.managedBy = {id:"new-owner",name:"new"};
      else item.baseURL = "https://other.invalid/v1";
    };
    deps.secret = async()=>{if (when==="secret") change(); return "";};
    const fetch = t.mock.method(globalThis,"fetch",async()=>{
      change();
      return new Response("",{status:503});
    });
    const delay = retryConfig.baseDelayMs;
    retryConfig.baseDelayMs=1;
    try {
      const r = await svc.search("蓝杉核销");
      assert.notEqual(embeddingSignature(item),sig);
      assert.match(r.degraded!,/服务已变更/);
      assert.equal(fetch.mock.callCount(),when==="secret" ? 0 : 1);
    } finally { retryConfig.baseDelayMs=delay; }
  });
}

test("笔记在向量等待期间保存，迟到的片段无法恢复",async t=>{
  const {open,cfg,sql} = harness();
  cfg.services = [provider("openaiEmbedding")];
  const svc = open();
  t.mock.method(EmbeddingClient.prototype,"embed",async()=>{
    await svc.sourceChanged("n","NEW2323","项目.md");
    return [Float32Array.of(1,0)];
  });
  await svc.indexNote("n","项目.md","OLD1212");
  assert.ok(!new MemoryDB(sql).hasChunks("n","note"));
});

test("历史对话回填期间忘记对话，迟到向量不得重建旧片段", async t => {
  const {open,cfg} = harness();
  cfg.services = [provider("openaiEmbedding")];
  const svc = open();
  t.mock.method(EmbeddingClient.prototype,"embed",async()=>{
    svc.forgetConversation("C");
    return [Float32Array.of(1,0)];
  });
  await svc.backfillConversations([{id:"C",title:"测试",messages:[
    {id:"Q",role:"user",text:"OLD1212",createdAt:0,isError:false,isNote:false,toolCalls:[]},
  ]}]);
  assert.deepEqual((await svc.search("OLD1212",{localOnly:true})).hits,[]);
  assert.equal(svc.needsConversationBackfill(),true);
  assert.equal(svc.status,null);
});

test("撤销删除的向量等待期间清空记忆，迟到操作不再恢复原文",async t=>{
  const {open,cfg} = harness();
  cfg.services = [provider("openaiEmbedding")];
  const svc = open();
  t.mock.method(EmbeddingClient.prototype,"embed",async()=>[Float32Array.of(1,0)]);
  const item = await svc.add("OLD1212");
  assert.ok(item);
  await svc.delete(item.id);
  const batch = svc.logs().find(e=>e.action==="delete")!.batch;
  t.mock.method(EmbeddingClient.prototype,"embed",async()=>{
    svc.wipe(true,false);
    return [Float32Array.of(1,0)];
  });
  assert.equal(await svc.undo(batch),0);
  assert.equal(open().getMemory(item.id),null);
});

for (const model of ["Qwen3-Embedding-8B","unlisted"]) {
  test("多页向量先按来源和排除对话过滤，删除后淘汰旧候选 " + model,async t=>{
    const {open,cfg,deps,sql} = harness();
    const item = {...provider("openaiEmbedding"), model};
    cfg.services = [item];
    deps.experimentalQwenIndex = true;
    const db = new MemoryDB(sql);
    db.init();
    const rows = Array.from({length:301},(_,i)=>({
      id:"c"+i,source:i===300?"note" as const:"conversation" as const,
      sourceID:i===300?"N":i===299?"K":"C",convID:i===300?null:i===299?"K":"C",
      title:"",content:"蓝杉",context:"",ord:0,created:0,
    }));
    const vector = new Float32Array(1024);
    vector[0]=1;
    db.insertChunks(rows,rows.map(()=>vector),embeddingSignature(item));
    t.mock.method(EmbeddingClient.prototype,"embed",async()=>[vector]);
    const svc = open();
    const query = async (scope:"documents"|"conversations") =>
      (await svc.search("潮汐",{scope,useRerank:false,excludeConv:"C"})).hits.map(h=>h.chunk?.sourceID);
    assert.deepEqual(await query("documents"),["N"]);
    assert.deepEqual(await query("conversations"),["K"]);
    svc.deleteNote("N");
    assert.deepEqual(await query("documents"),[]);
    await svc.indexNote("M","项目.md","蓝杉");
    assert.deepEqual(await query("documents"),["M"]);
  });
}
