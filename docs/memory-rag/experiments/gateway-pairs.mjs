// Reproduce the *specific* 87da2a4 archive. For partial traces use gateway-report.mjs.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {inspect} from "../../../server/test/mrag-live/gateway-report.mjs";
import {inspect as inspectLive} from "../../../server/test/mrag-live/report.mjs";

const read = suffix => readFileSync(new URL("../results/gateway/cf-87da2a4"+suffix, import.meta.url),"utf8").trimEnd();
const rows = suffix => read(suffix).split("\n").map(line=>{
  const r=JSON.parse(line);
  assert.equal(JSON.stringify(r),line);
  return r;
});
const live=rows(".jsonl"), gateway=rows("-gateway.jsonl");
const diag=inspect(live,gateway);
assert.equal(diag.revision,"87da2a457c7975832d2cfcdcc87aa0041bf0dafe");
assert.deepEqual(diag, JSON.parse(read("-gateway-verdict.json")));
assert.deepEqual(inspectLive(live),JSON.parse(read("-verdict.json")));
const percentile=(values,percent)=>Number(values.sort((a,b)=>a-b)[Math.ceil(values.length*percent/100)-1].toFixed(3));
const tiers=diag.tiers.map(({level,phase,n,targetMs,retrievalOriginMs},i)=>{
  const pairs=gateway.slice(i*n,(i+1)*n).map(({index,calls})=>{
    assert.deepEqual(calls.map(c=>c.kind),["embedding","rerank","llm"]);
    assert.ok(calls.every(c=>c.ok && c.originMs!==null && c.colo && c.colo===calls[0].colo));
    const [a,b]=calls.map(c=>c.originMs);
    const retrieval=live[index+2].retrievalMs;
    return {colo:calls[0].colo, sum:a+b, slower:Math.max(a,b), outside:retrieval-a-b, retrieval};
  });
  function describe(group) {
    const sums=group.map(q=>q.sum);
    return {n:group.length, min:Math.min(...sums), p50:percentile(sums,50), p95:percentile(sums,95),
      slowerOriginP95:percentile(group.map(q=>q.slower),95),
      outsideP95:percentile(group.map(q=>q.outside),95),
      over:group.filter(q=>q.sum>targetMs).length,
      clientOver:group.filter(q=>q.retrieval>targetMs).length};
  }
  const all=describe(pairs);
  assert.equal(all.p95,retrievalOriginMs.p95);
  assert.equal(all.over,retrievalOriginMs.over);
  const colos=Array.from(new Set(pairs.map(p=>p.colo))).sort();
  return {phase,level,targetMs,all,byGateway:Object.fromEntries(colos.map(c=>[c,describe(pairs.filter(p=>p.colo===c))]))};
});
console.log(JSON.stringify({revision:diag.revision,tiers},null,2));
