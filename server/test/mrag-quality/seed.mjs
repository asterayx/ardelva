import assert from "node:assert/strict";
import { processAttachment } from "../../src/attach/index.ts";
import { makeFile } from "../../src/export/index.ts";
import { MemoryService } from "../../src/memory/index.ts";
import { Spaces } from "../../src/org/spaces.ts";
import { candidates, rankPassages } from "../../src/org/knowledge.ts";
import { initKnowledge } from "../../src/org/knowledgeIndex.ts";
import { fakeSql } from "../memory-helpers.ts";

const disabled = async () => { throw Error("Unexpected service call"); };
const secret = async () => "";

// Minimal two-page PDF. Page 2 covers text extraction or the OCR hand-off.
function pdf(line) {
  const parts = ["<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>"];
  for (const [i,t] of ["Inspection archive for synthetic quality checks", line].entries()) {
    parts.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 650 200] /Contents ${4+2*i} 0 R /Resources << /Font << /F1 7 0 R >> >> >>`);
    const content = t ? `BT /F1 12 Tf 10 100 Td (${t}) Tj ET` : "";
    parts.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }
  parts.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offsets = parts.map((part,i)=>{
    const offset=out.length;
    out += `${i+1} 0 obj\n${part}\nendobj\n`;
    return offset;
  });
  const start=out.length;
  out+="xref\n0 8\n0000000000 65535 f \n"+offsets.map(n=>String(n).padStart(10,"0")+" 00000 n \n").join("");
  return new TextEncoder().encode(out+`trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
}

// Simulates the sandbox response only. No OCR quality is implied.
function ocr(text) {
  const files = new Map(), enc = new TextEncoder();
  return {
    prepare:async()=>true,
    writeFile:async(k,v)=>files.set(k,v),
    readFile:async k=>files.get(k),
    runPython:async (_id,code)=>{
      const result={exitCode:0,stdout:"",stderr:"",stdoutBytes:0,stderrBytes:0,durationMs:0,timedOut:false};
      if (code.includes("rmtree")) return result;
      const job=JSON.parse(new TextDecoder().decode(files.get(/os\.environ\["JOB"\] = "([^"]+)"/.exec(code)[1])));
      assert.deepEqual(job.pages,[2]);
      const image=job.dir+"/p2.jpg";
      files.set(image,enc.encode("mock"));
      const page={page:2,image,text};
      files.set(job.dir+"/result.json",enc.encode(JSON.stringify({pages:[page],ocr:true})));
      return result;
    },
  };
}

export async function extract({id,title,content,kind}) {
  const bytes=["pdf","scan"].includes(kind) ? pdf(kind==="scan"?"":content)
    : makeFile(kind,{title,content,sheets:[{name:"验收",rows:[["项目","依据"],[title,content]]}],
        slides:[{title:"封面",bullets:["合成测试"]},{title,bullets:[content]}]}).bytes;
  const files=new Map(), box=kind==="scan"?ocr(content):null;
  const att=await processAttachment(bytes,title,"",{
    sandbox:()=>box,newId:()=>id,
    put:async(k,v)=>{files.set(k,v);return k;},
  });
  const value=files.get(att.textKey);
  const text=typeof value==="string"?value:new TextDecoder().decode(value);
  assert.ok(text.includes(content), "failed extraction "+id);
  if (kind==="scan") assert.match(text,/OCR 识别/);
  return text;
}

export async function personal(documents, config, services, experimentalQwenIndex=false, experimentalChunkWindow=false) {
  const sql=fakeSql(), expected=new Map();
  const svc=new MemoryService({sql,experimentalQwenIndex,experimentalChunkWindow,config:()=>config,secret,complete:disabled,
    readText:async k=>expected.get(k),note(){},changed(){},timeZone:()=>"UTC"});
  svc.init();
  for (const d of documents.filter(d=>d.kind!=="org")) {
    const {id,content,kind,title}=d;
    if(kind==="memory") {
      await svc.apply([{op:"add",id,content}],"quality",null,"合成",true);
      assert.equal(svc.getMemory(id)?.content,content);
    } else {
      if(kind==="note") await svc.indexNote(id,title+".md",content);
      else {
        expected.set(id,await extract(d));
        await svc.indexDocument({id,filename:title,textKey:id},null);
      }
      const row=sql.exec("SELECT content FROM memory_chunks WHERE source_id=?",id).one();
      assert.equal(row.content, (expected.get(id)??content).trim());
    }
    if (!expected.has(id)) expected.set(id,content);
  }
  if (services.length) {
    config.services = services;
    await svc.rebuildIndex();
    assert.equal(svc.lastError,null);
    assert.equal(svc.snapshot().indexed,expected.size+"/"+expected.size);
  }
  return async q=>{
    const {hits,degraded}=await svc.search(q.question,{scope:q.scope,limit:8});
    const evidence=hits.map(h=>{
      const id=h.memory?.id??h.chunk.sourceID;
      const text=h.memory?.content??h.chunk.content;
      assert.ok(expected.has(id));
      assert.equal(text,expected.get(id).trim());
      if (h.memory) assert.ok(q.scope==="all" && h.memory.kind==="personal");
      return {id,text,rev:1,part:h.chunk?.ord??0};
    });
    return {evidence,partial:!!services.length && (!!degraded || !hits.every(h=>Number.isFinite(h.rerank)))};
  };
}

// Deliberately keep organization vectors disabled. Even the live reranker only sees approved material.
export function organization(documents, config) {
  const db=fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('admin','负责人','active'),('reviewer','审核员','active')");
  const spaces=new Spaces(db,()=>{},true);
  initKnowledge(db);
  db.exec("INSERT INTO spaces VALUES('public','共享','admin',0,1),('other','隔离','admin',0,1)");
  db.exec("INSERT INTO space_grants VALUES('public','u:reviewer','commenter')");
  const mapping=new Map();
  for (const d of documents.filter(d=>d.kind==="org")) {
    const {title,policy}=d;
    const post=(op,id,body)=>spaces.run("admin","POST",["spaces",policy==="other"?"other":"public",op,id],body);
    const {id}=post("create","",{title,kind:["draft","approved"].includes(policy)?"memory":"note",text:d.content});
    mapping.set(id,d);
    if (policy==="approved") post("approve",id,{rev:1});
    if (policy==="deleted") post("delete",id,{rev:1});
    if (policy==="sealed") post("documentAccess",id,{version:0,inherit:false,rules:[]});
    // Resolve lexical ties using a deterministic, monotonic modification order.
    db.exec("UPDATE space_items SET modified=? WHERE id=?",mapping.size,id);
  }
  return async q=>{
    const rooms=spaces.knowledgeRooms(q.actor,false,q.space,"current",[]);
    const hidden=spaces.hidden(q.actor);
    assert.deepEqual(rooms,[q.space]);
    const validate=docs=>{
      for (const row of docs) {
        const d=mapping.get(row.id);
        assert.ok(d && ["note","approved"].includes(d.policy));
        assert.equal(row.space,q.space);
        assert.equal(row.rev,d.rev);
        assert.equal(row.text,d.content);
      }
    };
    const pool=candidates(db,rooms,q.question,hidden);
    validate(pool.docs);
    const ranked=await rankPassages(db,pool.docs,q.question,config,secret,validate,rooms,hidden,pool.complete,new AbortController().signal);
    validate(ranked.sources);
    assert.ok(ranked.sources.length);
    return {evidence:ranked.sources.map(({id,text,rev,part})=>({id:mapping.get(id).id,text,rev,part})),
      partial:!!(pool.partial || ranked.partial || (config.services.length && !ranked.methods.includes("重排")))};
  };
}
