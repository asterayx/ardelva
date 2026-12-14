import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { emptyConfig } from "../../src/types.ts";
import { personal } from "../mrag-quality/seed.mjs";
import { evidenceIds, summary } from "../mrag-quality/metrics.mjs";

const live = process.argv[2] === "--live";
const experimentalQwenIndex=process.argv.includes("--qwen-index");
const experimentalChunkWindow=process.argv.includes("--chunk-window");
if(experimentalChunkWindow) assert.ok(live && experimentalQwenIndex,"chunk window requires live Qwen index");
assert.deepEqual(process.argv.slice(2), live ? ["--live",...(experimentalQwenIndex?["--qwen-index"]:[]),
  ...(experimentalChunkWindow?["--chunk-window"]:[])] : []);
const digest = createHash("sha256").update(readFileSync(new URL("./holdout.mjs",import.meta.url))).digest("hex");
assert.equal(digest,"5e3705f3f62a8152a2bf978752bcc08b4182f81b2ed1d98fe16d5e0bc44c3733");
const { items } = await import("./holdout.mjs");

// Shuffle both order and identifiers independently of topic names and gold labels.
let seed = 2851;
const ids = Array.from({length:96}, (_, i) => "S"+String(i+1).padStart(3,"0"));
for (let i=ids.length-1;i>0;i--) {
  seed = (Math.imul(seed,1664525)+1013904223) >>> 0;
  const j = Math.floor((i+1)*seed/4294967296);
  [ids[i],ids[j]] = [ids[j],ids[i]];
}
const questions = [], documents = [];
function doc(content) {
  const id = ids.pop();
  assert.ok(id);
  documents.push({id,title:id,kind:"note",policy:"owner",rev:1,content});
  return id;
}
for (const [category, group] of Object.entries(items)) {
  assert.equal(group.length,16);
  for (const [question,answer,positive,negative] of group) {
    assert.ok(positive.includes(answer) && !negative.includes(answer),question);
    questions.push({id:"T"+String(questions.length+1).padStart(2,"0"),
      category,question,scope:"documents",gold:[doc(positive)],distractors:[doc(negative)],forbidden:[]});
  }
}
assert.equal(new Set(questions.map(q=>q.question)).size,48);
assert.equal(new Set(documents.map(d=>d.content)).size,96);
documents.sort((a,b)=>a.id<b.id?-1:1);
const byId = new Map(documents.map(d=>[d.id,d]));

const baseURL = "https://tg.ardelva.ai/v1";
const common = {baseURL,language:"",extraHeaders:"",qwenTemplate:true};
const services = live ? [
  {...common,id:"E",name:"向量",kind:"openaiEmbedding",model:"Qwen3-Embedding-8B",dimensions:1024},
  {...common,id:"R",name:"重排",kind:"rerankAPI",model:"Qwen3-Reranker-4B"},
] : [];
const calls = {embeddings:0,rerank:0};
const original = globalThis.fetch;
const routes = new Map(Object.keys(calls).map(k=>[baseURL+"/"+k,k]));
let blocked = false;
globalThis.fetch = async (url,options)=>{
  const route = routes.get(String(url));
  if (!live || !route || options?.method!=="POST" || typeof options.body!=="string") {
    blocked = true;
    throw Error("Blocked outbound request");
  }
  calls[route]++;
  return original(url,{...options,redirect:"error"});
};
function score(rows) {
  return {...summary(rows),distractorFirst:rows.filter(r=>r.distractors.includes(r.top[0])).length};
}
try {
  const start = Date.now();
  const search = await personal(documents,{...emptyConfig(),services:[],providers:[]},services,experimentalQwenIndex,experimentalChunkWindow);
  const seedMs = Date.now()-start;
  const rows = [];
  for (const q of questions) {
    const started = Date.now();
    const {evidence,partial} = await search(q);
    const {id,category,gold,distractors} = q;
    rows.push({id,category,gold,distractors,top:evidenceIds(q,evidence,byId),partial,ms:Date.now()-started});
    if (live && rows.length%8===0) console.error("Scored",rows.length);
  }
  assert.equal(blocked,false);
  const all = score(rows);
  const categories = Object.fromEntries(Object.keys(items).map(k=>[k,score(rows.filter(r=>r.category===k))]));
  const partial = all.partial>0 || (live && (calls.embeddings<=rows.length || calls.rerank<rows.length));
  console.log(JSON.stringify({sha:process.env.MRAG_SHA,node:process.version,digest,live,experimentalQwenIndex,experimentalChunkWindow,...(live?{baseURL}:{}),
    models:services.map(s=>s.model),calls,seedMs,parallel:1,partial,all,categories,rows},null,2));
  if (partial) process.exitCode=1;
} finally {
  globalThis.fetch = original;
}
