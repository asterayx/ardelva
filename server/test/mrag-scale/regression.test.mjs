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
