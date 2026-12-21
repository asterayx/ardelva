// Audit exact answer differences using immutable synthetic gold and raw output.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {digest,fixture} from "../mrag-quality/corpus.mjs";
const {questions}=JSON.parse(fixture);
import {scoreAnswer} from "../mrag-quality/metrics.mjs";
const read=path=>JSON.parse(readFileSync(path));
const old=read(new URL("../../../docs/memory-rag/results/quality-live-recheck.json",import.meta.url));
const now=read(process.argv[2]);
assert.equal(old.system,now.system);
assert.equal(old.generator,now.generator);
const [prior,current]=[old,now].map(report=>{
  assert.equal(report.digest,digest);
  assert.equal(report.live,true);
  assert.equal(report.rows.length,200);
  const rows=new Map(report.rows.map(r=>[r.id,r]));
  return questions.map(q=>{
    const r=rows.get(q.id);
    assert.equal(r.partial,false);
    assert.deepEqual(r.gold,q.gold);
    assert.deepEqual(r.judge,scoreAnswer(r.output,q,r.top.slice(0,q.scope==="documents"?6:8)));
    return r;
  });
});
const result={before:old.sha,after:now.sha,equalTop:0,exactBefore:0,exactAfter:0,losses:[],gains:[],errors:[]};
for(const [i,q] of questions.entries()){
  const a=prior[i],b=current[i];
  const equalTop=JSON.stringify(a.top)===JSON.stringify(b.top);
  result.equalTop+=Number(equalTop);
  result.exactBefore+=Number(a.judge.exact);
  result.exactAfter+=Number(b.judge.exact);
  if(a.judge.exact!==b.judge.exact)result[b.judge.exact?"gains":"losses"].push(q.id);
  if(!b.judge.both)result.errors.push({id:q.id,equalTop,expected:q.answer,prior:a.output,current:b.output});
}
console.log(JSON.stringify(result,null,2));
