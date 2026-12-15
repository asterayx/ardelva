import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryService, type MemoryDeps, chunkText } from "../src/memory";
import { MemoryDB } from "../src/memory/db";
import { EmbeddingClient } from "../src/memory/retrieval";
import { emptyConfig, type Attachment } from "../src/types";
import { uploadIndexText } from "../src/attach/indexText";
import { processChatAttachment } from "../src/attach/chat";
import { makeFile } from "../src/export";
import { PERSONAL_DOCUMENT_VECTORS, vectorParts } from "../src/rag/budget";
import { makePDF } from "./fixtures.mjs";
import { fakeSql } from "./memory-helpers";

function fixture() {
  const sql = fakeSql();
  const config = emptyConfig();
  const attachments: Attachment[] = [];
  const blobs = new Map<string,Uint8Array>();
  const put = (key: string, value: string | Uint8Array) => {
    blobs.set(key, typeof value === "string" ? new TextEncoder().encode(value) : value);
    return key;
  };
  const upload = async (name: string, bytes: Uint8Array) => {
    const id = crypto.randomUUID();
    const a = await processChatAttachment(bytes,name,"application/octet-stream",{
      newId: () => id, sandbox: () => null,
      put: async (name,data) => put("u/U/att/" + id + "/" + name, data),
    }, {put} as unknown as R2Bucket,"U");
    attachments.push(a);
    return a;
  };
  const calls: string[] = [];
  const deps: MemoryDeps = {
    sql, config:()=>config, attachments:()=>attachments, secret:async()=>"", timeZone:()=>"UTC",
    complete:async (_,input)=>{calls.push(input);return "上下文";},
    readText: key=>uploadIndexText("U",key,async k=>blobs.get(k)??null), note(){}, changed(){},
  };
  const open=()=>{const s=new MemoryService(deps);s.init();return s;};
  const svc=open();
  const search=async (query:string)=> (await svc.search(query,{localOnly:true,scope:"documents"})).hits;
  return { open, svc, sql, config, calls, search, upload, blobs, deps };
}

test("向量预算按位置覆盖首尾，分区内优先标题与编号",()=>{
  const parts=Array(16).fill("普通段落");
  parts[6]="## 结算";parts[10]="验收记录 INV-2946";
  assert.deepEqual([...vectorParts(parts,4)],[0,6,10,15]);
  assert.deepEqual([...vectorParts(parts,0)],[]);
  assert.equal(vectorParts(parts,60).size,16);
  const chunks=chunkText("甲".repeat(1199)+"🧾乙".repeat(6000)+"末段");
  assert.ok(chunkText("甲".repeat(1200)+" ".repeat(1050)+"尾").at(-1)?.endsWith("尾"));
  assert.ok(chunks.at(-1)?.endsWith("末段"));
  assert.ok(chunks.every(c=>![...c].some(ch=>/^[\uD800-\uDFFF]$/.test(ch))));
});

test("对话全文入库，关键词和向量分开计数，重启和重建不向量化预算外片段",async t=>{
  const {svc,open,sql,config,calls,upload,search}=fixture();
  config.services=[{id:"embed",kind:"openaiEmbedding",name:"mock",model:"M",dimensions:2,
    language:"",baseURL:"https://example.invalid/v1",extraHeaders:""}];
  const vectors:string[]=[];
  t.mock.method(EmbeddingClient.prototype,"embed",async (input:string[])=>{
    vectors.push(...input);
    return input.map(()=>Float32Array.of(1,0));
  });
  const text=Array.from({length:240},(_,i)=>("合同编号 INV-"+(10000+i)+" ").padEnd(999,"甲")).join("\n")+"\n合同尾款核验终点";
  const a=await upload("合同.txt",new TextEncoder().encode(text));
  await svc.indexDocument(a,"C");
  await svc.idle();
  const rows=sql.exec<{dense:number;ord:number;content:string}>("SELECT ord,content,dense FROM memory_chunks ORDER BY ord").toArray();
  assert.ok(rows.length>200);
  assert.equal(vectors.length,60);
  assert.equal(calls.length,61);
  assert.equal(svc.indexedRatio(),"60/60");
  assert.equal(rows[0].dense,1);
  assert.equal(rows.at(-1)!.dense,1);
  const sparse=rows.find(r=>!r.dense)!;
  const code=/INV-\d+/.exec(sparse.content)![0];
  assert.ok((await search(code)).some(h=>h.chunk?.ord===sparse.ord));
  assert.match((await search("合同尾款核验终点"))[0].chunk!.content,/合同尾款核验终点/);
  await svc.ensureEmbeddings();
  assert.equal(vectors.length,60);
  const reopened=open();
  await reopened.rebuildIndex();
  assert.equal(vectors.length,120);
  assert.equal(calls.length,61);
  assert.equal(reopened.indexedRatio(),"60/60");
  assert.equal(sql.exec("SELECT count(*) n FROM memory_chunks WHERE context='上下文'").one().n,60);
  reopened.deleteDocument(a.id);
  assert.equal(sql.exec("SELECT used FROM memory_chunks_budget").one().used,0);
  await reopened.rebuildIndex();
  assert.equal((await search(code)).length,0);
});

test("库预算用完后保留全文，删除释放额度，补算和回滚都遵守额度",async()=>{
  const {sql,svc,search}=fixture();
  const db=new MemoryDB(sql);
  db.init();
  sql.exec("UPDATE memory_chunks_budget SET used=?",PERSONAL_DOCUMENT_VECTORS-2);
  await svc.indexNote("A","项目.md","甲".repeat(12000));
  await svc.indexNote("B","项目B.md","END-298744");
  assert.equal(db.chunkStats(null).total,2);
  assert.equal(db.missing("v",0).length,2);
  assert.equal((await search("END-298744"))[0].chunk?.sourceID,"B");
  sql.exec("BEGIN");
  db.deleteChunks("A","note");
  assert.equal(sql.exec("SELECT used FROM memory_chunks_budget").one().used,PERSONAL_DOCUMENT_VECTORS-2);
  sql.exec("ROLLBACK");
  assert.equal(sql.exec("SELECT used FROM memory_chunks_budget").one().used,PERSONAL_DOCUMENT_VECTORS);
  svc.deleteNote("A");
  await svc.indexNote("C","新项目.md","新文档");
  assert.equal(db.missing("v",0)[0].chunk.sourceID,"C");
  await svc.rebuildIndex();
  assert.deepEqual(db.missing("v",0).map(r=>r.chunk.sourceID),["B","C"]);
});

test("Excel 第 2200 行可跨文档检索，老附件由原件重建，删除索引后不会复活",async()=>{
  const {svc,upload,search,blobs,config,sql}=fixture();
  config.settings.memoryContextualDocs=false;
  const rows=Array.from({length:2200},(_,i)=>["商品",i===2199?"XLS-999211":"常规"]);
  const a=await upload("清单.xlsx",makeFile("xlsx",{title:"清单",content:"",sheets:[{name:"明细",rows}]}).bytes);
  assert.doesNotMatch(new TextDecoder().decode(blobs.get(a.textKey!)),/XLS-999211/);
  await svc.indexDocument(a,"C");
  assert.match((await search("XLS-999211"))[0].chunk!.content,/明细 第 2200 行 .*XLS-999211/);
  blobs.delete(a.fileKey+"/document-v1.json");
  sql.exec("DELETE FROM memory_chunks WHERE ord<>0");
  assert.equal((await search("XLS-999211")).length,0);
  await svc.rebuildIndex();
  assert.equal((await search("XLS-999211"))[0].chunk?.sourceID,a.id);
  svc.deleteDocument(a.id);
  await svc.rebuildIndex();
  assert.equal((await search("XLS-999211")).length,0);
});

test("升级旧库时保留全文和首尾已有向量，不占用对话额度，重复打开不重复扣减",()=>{
  const sql=fakeSql();
  sql.exec(`CREATE TABLE memory_chunks(id TEXT PRIMARY KEY,source TEXT,source_id TEXT,conv_id TEXT,title TEXT,
    content TEXT,context TEXT,ord INTEGER,created REAL,embedding BLOB,embed_sig TEXT)`);
  for (const source of ["document","note","conversation"]) {
    for(let i=0;i<170;i++) sql.exec("INSERT INTO memory_chunks VALUES(?,?,?,NULL,'文档',?,'',?,1,zeroblob(4),'v')",
      source+i,source,"D","凭证-"+i,i);
  }
  for(let i=0;i<2;i++){
    const db = new MemoryDB(sql);
    db.init();
    assert.equal(sql.exec("SELECT count(*) n FROM memory_chunks").one().n,510);
    assert.equal(sql.exec("SELECT used FROM memory_chunks_budget").one().used,120);
    assert.equal(db.chunkStats("v").done,290);
    assert.equal(sql.exec("SELECT count(*) n FROM memory_chunks WHERE ord IN (0,169) AND embedding IS NOT NULL").one().n,6);
    assert.equal(db.missing("v",0).length,0);
  }
});

test("没有扩展名的历史 PDF 从原件解析，并保留同一附件已识别的扫描页",async()=>{
  const file="u/U/att/old/合同";
  const preview="--- 第 1 页（扫描页，OCR 识别）---\nOCR-1099";
  const original=makePDF(["","This last page includes a unique code END-53009."]);
  const result=await uploadIndexText("U",file+".txt",async k=>
    k===file?original:k===file+".txt"?new TextEncoder().encode(preview):null);
  assert.match(result!,/OCR-1099/);
  assert.match(result!,/END-53009/);
});
