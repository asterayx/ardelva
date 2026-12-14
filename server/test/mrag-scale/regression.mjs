// Recompute from the raw synthetic outputs. A green legacy threshold alone
// does not establish parity with the best recorded end-to-end results.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {scoreAnswer} from "../mrag-quality/metrics.mjs";
import {fixture,digest} from "../mrag-quality/corpus.mjs";
const {questions,documents}=JSON.parse(fixture);
const read=path=>JSON.parse(readFileSync(path,"utf8"));
const archive=name=>read(new URL("../../../docs/memory-rag/results/"+name+".json",import.meta.url));
const legacy=archive("quality-live-recheck"),transfer=archive("transfer-live");
function validate(report,base,expected) {
  assert.equal(report.digest,base.digest);
  assert.equal(report.live,true);
  assert.deepEqual(report.models,base.models);
  const attempts=route=>{
    const live=report.calls[route],cached=report.cached?.[route]??0;
    assert.ok(Number.isSafeInteger(live)&&live>=0&&Number.isSafeInteger(cached)&&cached>=0);
    return live+cached;
  };
  assert.ok(attempts("rerank")>=expected && attempts("embeddings")>0);
  if(expected===200)assert.equal(attempts("generation"),200);
  assert.equal(report.rows.length,expected);
  const data=new Map(report.rows.map(r=>[r.id,r]));
  assert.equal(data.size,expected);
  for(const g of base.rows){
    const row=data.get(g.id);
    assert.deepEqual(row.gold,g.gold);
    assert.deepEqual(row.distractors,g.distractors);
    assert.equal(row.category,g.category);
    assert.equal(row.partial,false);
    assert.ok(row.top.length<=8 && new Set(row.top).size===row.top.length);
  }
  return data;
}
function hits(r){return r.gold.filter(id=>r.top.slice(0,6).includes(id)).length;}
export function compare(primary,holdout) {
  const main=validate(primary,legacy,200),extra=validate(holdout,transfer,48);
  assert.equal(!!primary.experimentalQwenIndex,!!holdout.experimentalQwenIndex);
  assert.equal(primary.digest,digest);
  assert.equal(primary.generator,legacy.generator);
  assert.equal(primary.system,legacy.system);
  const docs=new Map(documents.map(d=>[d.id,d]));
  const stats={found6:0,citations:0,answers:0,abstentions:0,transfer6:0,transfer1:0};
  const errors=[];
  for(const q of questions) {
    const r=main.get(q.id);
    assert.deepEqual(r.gold,q.gold);
    for(const id of r.top) {
      const d=docs.get(id);
      assert.ok(d && ["approved","note","owner"].includes(d.policy) && !q.forbidden.includes(id));
      assert.equal(d.kind==="org",q.scope==="org");
      assert.ok(d.kind!=="memory"||q.scope==="all");
    }
    const judge=scoreAnswer(r.output,q,r.top.slice(0,q.scope==="documents"?6:8));
    assert.deepEqual(judge,r.judge);
    stats.found6+=hits(r);
    if(judge.exact)stats.answers++;
    if(q.gold.length && judge.citations)stats.citations++;
    if(!q.gold.length && judge.both)stats.abstentions++;
    if(!judge.both || hits(r)!==q.gold.length)errors.push(r.id);
  }
  const ids=new Set(transfer.rows.flatMap(r=>[...r.gold,...r.distractors]));
  for(const r of extra.values()){
    assert.ok(r.top.every(id=>ids.has(id)));
    stats.transfer6+=hits(r);
    if(r.gold.includes(r.top[0]))stats.transfer1++;
  }
  const minima={found6:240,citations:180,answers:198,abstentions:20,transfer6:48,transfer1:46};
  const failures=Object.keys(minima).filter(k=>stats[k]<minima[k]);
  if(!/^[a-f0-9]{40}$/.test(primary.sha) || primary.sha!==holdout.sha)failures.push("unverifiedRevision");
  return {primary:primary.sha??null,holdout:holdout.sha??null,stats,minima,errors,failures,ok:!failures.length};
}
if(import.meta.main){
  assert.equal(process.argv.length,4);
  const verdict=compare(...process.argv.slice(2).map(read));
  console.log(JSON.stringify(verdict,null,2));
  if(!verdict.ok)process.exitCode=1;
}
