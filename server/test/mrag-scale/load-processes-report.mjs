// Validate raw process-comparison evidence and calculate paired differences.
// Reads one or more JSONL files. Never changes the underlying gate decision.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evidenceProfile } from "./load-check.mjs";
import { targetMs } from "./tiers.mjs";

assert.ok(process.argv.length>2,"supply workerd-*.jsonl");
for(const file of process.argv.slice(2)) {
  const rows=readFileSync(file,"utf8").trim().split("\n").map(r=>JSON.parse(r));
  const get=phase=>rows.find(r=>r.phase===phase);
  const {workers}=get("profile");
  const setup=get("setup"),end=get("end");
  assert.equal(setup.stage,"isolation");
  const spec=evidenceProfile(setup);
  const current=setup.contract==="tiers-v2";
  for(const [key,value] of Object.entries(spec)) assert.deepEqual(setup[key],value);
  assert.deepEqual(setup.domains,["personal"]);
  assert.equal(setup.targets.personal,150);
  assert.ok(get("resources").outbound===0 && get("resources").count===workers);
  assert.equal(get("cleanup").removed,50);
  assert.equal(rows.filter(r=>r.phase==="verify" && r.count===1000).length,50);
  const hot=rows.filter(r=>r.phase==="hot");
  const batches=rows.filter(r=>r.phase==="hot"||r.phase==="recovery");
  const expected=spec.levels.map(level=>["hot",level]);
  if(current)expected.push(["recovery",10]);
  assert.deepEqual(batches.map(r=>[r.phase,r.level]),expected.slice(0,batches.length));
  for(const [position,record] of batches.entries()) {
    const {traces,level,n,firstIndex}=record;
    const percentile=key=>traces.map(t=>t[key]).sort((a,b)=>a-b)[Math.ceil(.95*n)-1];
    assert.equal(record.failed,0);
    assert.equal(n,spec.samples);
    assert.equal(traces.length,n);
    assert.equal(firstIndex,spec.users+position*n);
    assert.equal(record.targetMs,current?targetMs("personal",level):150);
    assert.equal(new Set(traces.map(t=>t.user)).size,50);
    assert.ok(traces.every((t,i)=>t.user===(firstIndex+i)%spec.users && t.worker===t.user%workers && t.totalMs===record.samplesMs[i] &&
      Math.abs(t.otherMs+t.serviceMs-t.totalMs)<.002 && t.rpcMs<=t.totalMs+.002));
    assert.equal(percentile("totalMs"),record.p95);
    assert.equal(percentile("serviceMs"),record.serviceMs.p95);
    console.log(JSON.stringify({workers,...(current?{phase:record.phase}:{}),level,p95:record.p95,handlerP95:percentile("serviceMs"),
      otherP95:percentile("otherMs"),rpcP95:percentile("rpcMs"),qps:record.qps,pass:!record.counts.p95}));
  }
  assert.equal(end.hot,hot.length*spec.samples);
  if(end.ok) assert.ok(batches.length===expected.length && get("revoke").errors.length===0);
  else assert.ok(end.violations.includes("p95") && batches.at(-1).counts.p95 && !get("revoke"));
}
