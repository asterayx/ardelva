// Offline comparison. Real chunking, SQLite/FTS, local search and vector scoring.
// Each group of five paragraphs shares a synthetic unit vector. This measures
// selection coverage only, not the quality of any embedding provider.
import assert from "node:assert/strict";
import { chunkText, MemoryService } from "../../src/memory";
import { MemoryDB } from "../../src/memory/db";
import { DOCUMENT_VECTORS, vectorParts } from "../../src/rag/budget";
import { emptyConfig } from "../../src/types";
import { fakeSql } from "../memory-helpers";

const probes = ["PAY-817042", "ACT-529821", "END-790312"];
const terms = "出库 收货 凭证 供应商 日期 付款 项目 部门 采购 核对 商务 交付 条件 客户 验收 责任 研发 合同 账单 发票".split(" ");
let seed = 1024;
const sample = Array.from({length:215}, (_, i) => {
  let line = i % 5 === 0 ? "## 第"+(i/5+1)+"章 " : "";
  while (line.length < 1000) {
    seed = (Math.imul(seed,1664525)+1013904223)>>>0;
    line += terms[seed % terms.length];
  }
  const key = i === 1 ? probes[0] : i === 104 ? probes[1] : i === 214 ? probes[2] : "";
  return line.slice(0,960) + key + line.slice(960+key.length,999);
}).join("\n")+"。";
const bytes = Buffer.byteLength(sample);
const topics = Array.from({length:43}, (_,i) => {
  const v = new Float32Array(1024);
  v[i] = 1;
  return v;
});
function size(sql: SqlStorage) {
  return Number(sql.exec("PRAGMA page_count").one().page_count) * Number(sql.exec("PRAGMA page_size").one().page_size);
}
const modes = ["prefix60k","prefix200k","first60","spread60","full"] as const;

async function run(mode: typeof modes[number]) {
  const sql = fakeSql();
  const db = new MemoryDB(sql);
  db.init();
  const svc = new MemoryService({sql,config:()=>emptyConfig(),secret:async()=>"",timeZone:()=>"UTC",
    complete:async()=>"",readText:async()=>null,note(){},changed(){}});
  svc.init();
  const before = size(sql);
  const start = performance.now();
  const parts = chunkText(sample.slice(0,mode === "prefix60k" ? 60000 : mode === "prefix200k" ? 200000 : sample.length));
  const selected = mode === "spread60" ? vectorParts(parts) :
    new Set(parts.map((_,i)=>i).slice(0,mode === "first60" ? DOCUMENT_VECTORS : parts.length));
  const rows = parts.map((content,ord)=>({id:crypto.randomUUID(),source:"document" as const,
    sourceID:"bench",convID:null,title:"合同",context:"",created:1,content,ord}));
  sql.exec("BEGIN");
  for(let i=0;i<rows.length;i+=64) db.insertChunks(rows.slice(i,i+64),[],null,selected);
  sql.exec("COMMIT");
  for(const i of selected) db.setChunkVector(rows[i].id,topics[Math.floor(i/5)],"offline");
  const ms = performance.now()-start;
  const storage = size(sql)-before;
  const keyword = [];
  for (const query of probes) {
    const result = await svc.search(query,{scope:"documents",localOnly:true,limit:3});
    keyword.push(result.hits.some(h=>h.chunk?.content.includes(query)));
  }
  const covered = topics.filter(q=>db.candidates.vectors(q,"offline","documents",null,false).length>0).length;
  return {mode,parts:parts.length,vectors:selected.size,keyword,covered,storage,
    GBperGB:+(storage/bytes).toFixed(2),ms:+ms.toFixed(2),msPerMB:+(ms*1e6/bytes).toFixed(2)};
}

async function main(){
  assert.equal(chunkText(sample).length,215);
  await run("spread60"); // warm up
  const results = [];
  for(const mode of modes){
    const runs = [];
    for(let j=0;j<3;j++) runs.push(await run(mode));
    runs.sort((a,b)=>a.ms-b.ms);
    results.push(runs[1]);
  }
  assert.deepEqual(results[3].keyword,[true,true,true]);
  assert.equal(results[2].vectors,results[3].vectors);
  assert.equal(results[3].covered,topics.length);
  console.log(JSON.stringify({chars:sample.length,bytes,topics:topics.length,results},null,2));
}
void main();
