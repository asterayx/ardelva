// Validate raw process-comparison evidence and calculate paired differences.
// Reads one or more JSONL files. Never changes the underlying gate decision.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STAGES } from "./load.mjs";

assert.ok(process.argv.length>2,"supply workerd-*.jsonl");
for(const file of process.argv.slice(2)) {
  const rows=readFileSync(file,"utf8").trim().split("\n").map(r=>JSON.parse(r));
  const get=phase=>rows.find(r=>r.phase===phase);
  const {workers}=get("profile");
  const setup=get("setup"),end=get("end");
  for(const [key,value] of Object.entries(STAGES.isolation)) assert.deepEqual(setup[key],value);
  assert.deepEqual(setup.domains,["personal"]);
  assert.equal(setup.targets.personal,150);
  assert.ok(get("resources").outbound===0 && get("resources").count===workers);
  assert.equal(get("cleanup").removed,50);
  assert.equal(rows.filter(r=>r.phase==="verify" && r.count===1000).length,50);
  const hot=rows.filter(r=>r.phase==="hot");
  assert.deepEqual(hot.map(r=>r.level),[1,10,50].slice(0,hot.length));
  for(const record of hot) {
    const {traces,level,n,firstIndex}=record;
    const percentile=key=>traces.map(t=>t[key]).sort((a,b)=>a-b)[Math.ceil(.95*n)-1];
    assert.equal(record.failed,0);
    assert.equal(n,50);
    assert.equal(firstIndex,(hot.indexOf(record)+1)*50);
    assert.equal(new Set(traces.map(t=>t.user)).size,50);
    assert.ok(traces.every((t,i)=>t.user===i && t.worker===t.user%workers && t.totalMs===record.samplesMs[i] &&
      Math.abs(t.otherMs+t.serviceMs-t.totalMs)<.002 && t.rpcMs<=t.totalMs+.002));
    assert.equal(percentile("totalMs"),record.p95);
    assert.equal(percentile("serviceMs"),record.serviceMs.p95);
    console.log(JSON.stringify({workers,level,p95:record.p95,handlerP95:percentile("serviceMs"),
      otherP95:percentile("otherMs"),rpcP95:percentile("rpcMs"),qps:record.qps,pass:!record.counts.p95}));
  }
  assert.equal(end.hot,hot.length*50);
  if(end.ok) assert.ok(hot.length===3 && get("revoke").errors.length===0);
  else assert.ok(end.violations.includes("p95") && hot.at(-1).counts.p95 && !get("revoke"));
}
