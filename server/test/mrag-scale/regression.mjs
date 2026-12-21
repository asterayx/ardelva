// Recompute from the raw synthetic outputs. A green legacy threshold alone
// does not establish parity with the best recorded end-to-end results.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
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
export function compare(primary,holdout,{tiered=false}={}) {
  const main=validate(primary,legacy,200),extra=validate(holdout,transfer,48);
  tiered=tiered || primary.experimentalChunkWindow===true || holdout.experimentalChunkWindow===true;
  // Historic reports omitted disabled switches. Missing never means enabled.
  for(const name of ["experimentalQwenIndex","experimentalChunkWindow"]){
    for(const r of [primary,holdout])assert.ok(r[name]===undefined || typeof r[name]==="boolean");
    assert.equal(primary[name]??false,holdout[name]??false,name+" mismatch");
    if(tiered)assert.equal(primary[name],true,name+" required");
  }
  if(primary.experimentalChunkWindow)assert.equal(primary.experimentalQwenIndex,true);
  if(tiered){
    for(const r of [primary,holdout])assert.equal(r.baseURL,"https://tg.ardelva.ai/v1");
    assert.equal(holdout.partial,false);
    assert.equal(primary.parallel,2);
    assert.equal(holdout.parallel,1);
  }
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
    const given=r.top.slice(0,q.scope==="documents"?6:8);
    if(tiered){
      assert.match(r.inputHash,/^[0-9a-f]{64}$/);
      // Text-only rows can be reconstructed from frozen sources. Attachment
      // text needs the separate extractor and cannot be inferred from IDs.
      const selected=given.map(id=>docs.get(id));
      if(selected.every(d=>["memory","org","note"].includes(d.kind))){
        const evidence=selected.map(d=>({id:d.id,text:d.content.trim(),rev:d.rev,part:0}));
        const input={date:q.asOf,question:q.question,evidence};
        assert.equal(r.inputHash,createHash("sha256").update(JSON.stringify(["generation",input])).digest("hex"),q.id);
      }
    }
    const judge=scoreAnswer(r.output,q,given);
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
  return {...(tiered?{contract:"tiers-v2",experimentalQwenIndex:true,experimentalChunkWindow:true}:{}),
    primary:primary.sha??null,holdout:holdout.sha??null,stats,minima,errors,failures,ok:!failures.length};
}
if(import.meta.main){
  const tiered=process.argv[4]==="--tiered";
  assert.equal(process.argv.length,tiered?5:4);
  const verdict=compare(read(process.argv[2]),read(process.argv[3]),{tiered});
  console.log(JSON.stringify(verdict,null,2));
  if(!verdict.ok)process.exitCode=1;
}
