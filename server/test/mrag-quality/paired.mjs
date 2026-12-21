// Paired generation only. The live mode requires proof of identical
// evidence to the original request for every question before any new POST.
import {createHash} from "node:crypto";
import {readFileSync,existsSync,mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import assert from "node:assert/strict";
import {fixture,digest} from "./corpus.mjs";
import {extract} from "./seed.mjs";
import {evidenceIds,scoreAnswer} from "./metrics.mjs";
import {completeText} from "../../src/llm/index.ts";

const sha=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const read=file=>JSON.parse(readFileSync(file,"utf8"));
const archive=name=>read(new URL("../../../docs/memory-rag/results/scale/"+name+".json",import.meta.url));
const baseline=archive("primary-308382b"),sample=archive("grounded-sample");
const {system}=sample;
assert.equal(sample.generationPolicy,"grounded-v1");
assert.ok(system.startsWith(baseline.system));
assert.equal(sample.generator,baseline.generator);
assert.equal(baseline.digest,digest);
const {documents,questions}=JSON.parse(fixture);
const docs=new Map(documents.map(d=>[d.id,d]));
const [mode,file]=process.argv.slice(2);
assert.ok(["--prepare","--live","--verify"].includes(mode));
const prior=mode==="--verify"?read(file):null;
const baseURL="https://tg.ardelva.ai/v1";
const model={id:"fixture",name:"Inkling",format:"openai",model:"inkling-2-small",baseURL,
  stream:true,maxTokens:0,authStyle:"bearer",extraHeaders:"",anthropicVersion:"",thinkingSummary:false,
  effort:"",refusalFallback:false,serverWebSearch:false};
const texts=new Map();
const inputs=[];
for(const [i,q] of questions.entries()) {
  const row=baseline.rows[i];
  assert.equal(q.id,row.id);
  assert.equal(row.partial,false);
  const evidence=[];
  for(const id of row.top.slice(0,q.scope==="documents"?6:8)){
    const d=docs.get(id);
    if(!texts.has(id))texts.set(id,["note","org","memory"].includes(d.kind)?d.content.trim():(await extract(d)).trim());
    evidence.push({id,text:texts.get(id),rev:d.rev,part:0});
  }
  const ids=evidenceIds(q,evidence,docs);
  assert.deepEqual(scoreAnswer(row.output,q,ids),row.judge);
  const input={date:q.asOf,question:q.question,evidence};
  const key=sha(["generation",input]);
  if(mode==="--prepare"){
    assert.match(process.env.MRAG_SOURCE_DIR,/^[a-f0-9]{64}$/);
    const path=join("/tmp/mrag-live-quality",process.env.MRAG_SOURCE_DIR,key);
    const record=read(path);
    assert.equal(record.id,key);
    assert.equal(record.value,row.output);
    assert.equal(record.digest,sha(record.value));
  }
  assert.ok(!JSON.stringify(input).includes("PRIVATE-"));
  inputs.push({q,input,key,ids});
}
assert.equal(inputs.length,200);
// Matched against all original input keys and raw outputs in --prepare.
assert.equal(sha(inputs.map(x=>x.key)),"48004fd3b7666737d15dfe2d0540e6222f98a6d0f7bf0535429c25abf8295f9f");
if(mode==="--prepare"){console.log(JSON.stringify({matched:inputs.length,manifest:sha(inputs.map(x=>x.key))}));process.exit(0);}
const root="/tmp/mrag-grounded-"+sha([baseline.sha,digest,model,system]);
if(!prior)mkdirSync(root,{recursive:true,mode:0o700});
const send=globalThis.fetch;
let attempts=0,cached=0;
globalThis.fetch=async(url,opts)=>{
  assert.ok(!prior && opts.method==="POST" && String(url)===baseURL+"/chat/completions");
  assert.ok(!opts.body.includes("PRIVATE-")&&JSON.parse(opts.body).model===model.model);
  attempts++;
  return send(url,{...opts,redirect:"error"});
};
const rows=[];
for(const [i,{q,input,key,ids}] of inputs.entries()){
  const path=join(root,key);
  let output;
  if(prior)output=prior.report.rows[i].output;
  else if(existsSync(path)){output=read(path);cached++;}
  else {
    output=await completeText(model,"",system,JSON.stringify(input),AbortSignal.timeout(120000));
    writeFileSync(path,JSON.stringify(output),{flag:"wx",mode:0o600});
  }
  rows.push({id:q.id,key,output,judge:scoreAnswer(output,q,ids)});
  if(!prior && rows.length%20===0)console.error("paired",rows.length,attempts,cached);
}
const stats={answers:0,citations:0,abstentions:0},errors=[];
for(const [i,r] of rows.entries()){
  if(r.judge.exact)stats.answers++;
  if(questions[i].gold.length){if(r.judge.citations)stats.citations++;}
  else if(r.judge.both)stats.abstentions++;
  if(!r.judge.both)errors.push(r.id);
}
const report={source:baseline.sha,digest,system,model:model.model,stats,errors,rows};
if(prior)assert.deepEqual(report,prior.report);
console.log(JSON.stringify(prior?stats:{attempts,cached,report},null,2));
