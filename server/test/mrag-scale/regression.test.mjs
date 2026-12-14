import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {compare} from "./regression.mjs";
const report=name=>JSON.parse(readFileSync(new URL("../../../docs/memory-rag/results/"+name+".json",import.meta.url),"utf8"));
test("legacy success cannot hide lower exact answers, spurious citations or missing revision",()=>{
  const a=report("scale/quality-200"),b=report("scale/transfer-48");
  assert.deepEqual(a.failures,[]);
  assert.deepEqual(compare(a,b).failures,["answers","abstentions","unverifiedRevision"]);
  const baseline=report("quality-live-recheck");
  const paired={...report("transfer-live"),sha:baseline.sha};
  assert.equal(compare(baseline,paired).ok,true);
  baseline.rows[0].output='{}';
  assert.throws(()=>compare(baseline,paired));
});
test("rejects duplicated samples, unauthorized sources and incomplete runs",()=>{
  const b=report("transfer-live");
  for(const mutate of [a=>a.rows.pop(),a=>a.rows[0]=a.rows[1],a=>a.rows[0].top=["unknown"],a=>a.rows[0].partial=true]){
    const a=report("quality-live-recheck");
    mutate(a);
    assert.throws(()=>compare(a,b));
  }
});

const tiered={tiered:true};
test("historic and mixed window settings cannot certify a tiered benchmark",()=>{
  const a=report("scale/primary-c49984c"),b=report("scale/holdout-c49984c");
  assert.deepEqual(compare(a,b),report("scale/verdict-c49984c"));
  assert.throws(()=>compare(a,b,tiered),/experimentalChunkWindow required/);
  a.experimentalChunkWindow=true;
  assert.throws(()=>compare(a,b),/experimentalChunkWindow mismatch/);
  b.experimentalChunkWindow="true";
  assert.throws(()=>compare(a,b));
  b.experimentalChunkWindow=true;
  a.experimentalQwenIndex=b.experimentalQwenIndex=false;
  assert.throws(()=>compare(a,b,tiered),/experimentalQwenIndex required/);
});

test("tiered validation binds question inputs and checks the old answer threshold",()=>{
  // Synthetic metadata for checker tests only. Use the archived generation keys
  // for this exact candidate list and retain the original, lower-scoring answers.
  const a=report("scale/primary-308382b"),b=report("scale/holdout-308382b");
  const keys=new Map(report("scale/paired-grounded-200").report.rows.map(r=>[r.id,r.key]));
  for(const r of a.rows)r.inputHash=keys.get(r.id);
  a.experimentalChunkWindow=b.experimentalChunkWindow=true;
  b.baseURL=a.baseURL;
  const verdict=compare(a,b,tiered);
  assert.deepEqual(compare(a,b),verdict);
  assert.deepEqual(verdict.failures,["answers"]);
  assert.equal(verdict.minima.answers,198);
  assert.equal(verdict.contract,"tiers-v2");
  assert.equal(verdict.ok,false);
  for(const patch of [{baseURL:"https://different.invalid"},{partial:true},{parallel:2}]){
    assert.throws(()=>compare(a,{...b,...patch},tiered));
  }
  assert.throws(()=>compare({...a,system:a.system+"!"},b,tiered));
  assert.throws(()=>compare({...a,parallel:4},b,tiered));
  a.rows.find(r=>r.id==="Q053").inputHash=keys.get("Q064");
  assert.throws(()=>compare(a,b,tiered),/Q053/);
});
