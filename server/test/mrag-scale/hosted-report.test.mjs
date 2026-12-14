import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {inspect} from "./hosted-report.mjs";
const read=()=>readFileSync(new URL("../../../docs/memory-rag/results/scale/local-static.jsonl",import.meta.url),"utf8")
  .trimEnd().split("\n").map(line=>JSON.parse(line));
test("a passing smoke phase does not certify the 50 user stage",()=>{
  const events=read();
  const n=events.findIndex(x=>x.event==="cleanup")+1;
  const first=events.slice(0,n);
  const r=inspect(first,{through:"smoke"});
  assert.ok(r.ok&&!r.fullMatrix&&!r.complete24h);
  assert.ok(r.stages[0].bytes>0);
  assert.throws(()=>inspect(first));
  const stopped=inspect(events);
  assert.equal(stopped.ok,false);
  assert.deepEqual(stopped.stages.at(-1).violations,["p95"]);
});
test("missing, reordered or inconsistent release evidence is rejected",()=>{
  for(const mutate of [a=>a.shift(),a=>a.pop(),a=>a.at(-1).data.removed--,a=>a[0].data.ok=false,
    a=>a.at(-2).data.ok=true,a=>a.find(r=>r.data.phase==="setup").data.users++,
    a=>a.find(r=>r.data.phase==="hot").data.samplesMs[0]=100000,a=>a.push(a[0])]){
    const events=read();
    mutate(events);
    assert.throws(()=>inspect(events));
  }
});
