// Persist the changes against a fixed ranking baseline. Keep the original
// answers out of the paired retrieval report: changed contexts require a
// new generation before any claims about answer quality.
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {summary} from "../mrag-quality/metrics.mjs";
import {digest,questions} from "../mrag-scale-quality/ann.mjs";
const read=p=>JSON.parse(readFileSync(p,"utf8"));
const check=process.argv[2]==="--check";
const archive=check?read(new URL("../../../docs/memory-rag/results/personal-consensus/comparison.json",import.meta.url)):null;
const [baseline,initial,final,legacyBefore,legacyAfter,offline]=check
  ?[read(process.argv[3]),null,read(process.argv[4]),archive.legacyBefore,read(process.argv[5]),read(process.argv[6])]
  :process.argv.slice(2).map(read);
const originalOffline=read(new URL("../../../docs/memory-rag/results/quality-integrated.json",import.meta.url));
const previous=read(new URL("../../../docs/memory-rag/results/quality-live-recheck.json",import.meta.url));
assert.deepEqual(offline.rows.map(r=>r.top),originalOffline.rows.map(r=>r.top));
assert.deepEqual(legacyBefore.rows,legacyAfter.rows);
assert.equal(legacyAfter.calls.embedded+legacyAfter.calls.ranked,0);
const paired=new Map(legacyAfter.rows.map(r=>[r.id,r]));
assert.ok(previous.rows.every(r=>r.gold.every(id=>
  r.top.slice(0,3).includes(id)||paired.get(r.id)?.top.slice(0,6).includes(id))));
for(const result of [baseline,initial,final].filter(Boolean)){
  assert.equal(result.digest,digest);
  assert.equal(result.rows.length,questions.length);
  assert.equal(result.reusedRetrieval?.git??result.sha,baseline.sha); // original request cache namespace
  if(result!==baseline){
    assert.equal(result.counters.rerank,0);
    assert.equal(result.counters.rerankCached,questions.length);
    assert.equal(result.counters.generation,0);
    assert.equal(result.counters.generationCached,0);
  }
  result.rows.forEach((r,i)=>{
    assert.equal(r.id,questions[i].id);
    assert.deepEqual(r.gold,questions[i].gold);
    assert.equal(r.partial,false);
    assert.deepEqual(r.top.slice(0,3),baseline.rows[i].top.slice(0,3));
    if(questions[i].scope==="org"||questions[i].category==="identifier")
      assert.deepEqual(r.top,baseline.rows[i].top);
  });
}
const sample=new Set(questions.filter(q=>q.sample).map(q=>q.id));
const metrics=rows=>{
  const r=summary(rows);
  return Object.fromEntries(["queries","labels","found6","first","micro3","micro6","micro8","multiComplete6",
    "ndcg6","distractors6","negativeNonempty"].map(key=>[key,r[key]]));
};
const score=report=>{
  const rows=report.rows;
  const categories=[...new Set(rows.map(r=>r.category))];
  const changed=[],lost=[],gained=[];
  rows.forEach((r,i)=>{
    const prev=baseline.rows[i];
    if(r.top.join()!==prev.top.join())changed.push({id:r.id,top:r.top});
    for(const id of r.gold) {
      const was=prev.top.slice(0,6).includes(id),now=r.top.slice(0,6).includes(id);
      if(was!==now)(was?lost:gained).push([r.id,id]);
    }
  });
  return {all:metrics(rows),diagnostic:metrics(rows.filter(r=>sample.has(r.id))),
    remaining:metrics(rows.filter(r=>!sample.has(r.id))),
    categoryMicro6:Object.fromEntries(categories.map(c=>[c,metrics(rows.filter(r=>r.category===c)).micro6])),
    lost,gained,changed};
};
const codeSHA256=createHash("sha256").update(readFileSync(new URL("../../src/memory/rerank.ts",import.meta.url))).digest("hex");
const report={node:process.version,digest,cacheBaseline:baseline.sha,codeSHA256,
  offlineLegacy200Identical:true,legacyBefore,legacyAfter,original:score(baseline),consensus:archive?.consensus??score(initial),final:score(final)};
if(check){
  assert.deepEqual({...report,node:archive.node},archive);
  console.log("Paired baseline, final retrieval, legacy and offline comparisons match");
}else console.log(JSON.stringify(report,null,2));
