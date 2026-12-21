import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {drive} from "./drive.mjs";
import {checkEvidence} from "./load-check.mjs";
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


// Exercise the complete event envelope without provisioning or model calls.
async function synthetic(through,soakSeconds=0) {
  const events=[];
  const result=await drive(async ({op,size,phase})=>{
    if(phase==="soak")await new Promise(resolve=>setTimeout(resolve,3));
    if(op==="write"||op==="rebuild")await new Promise(resolve=>setTimeout(resolve,15));
    if(op==="abi")return {ok:true,denseRows:512};
    if(op==="verify")return {ok:true,count:size,bytes:1};
    if(op==="query")return {found:true,forbidden:false,partial:false};
    if(op==="revoke")return {before:true,denied:true,restored:true,forbidden:false};
    return {done:true,ok:true};
  },through,(event,data)=>events.push({event,data}),soakSeconds);
  assert.equal(result.ok,true);
  return events;
}
const batches=events=>events.filter(r=>r.event==="measure").map(r=>r.data);
function constant(row,ms){
  row.samplesMs.fill(ms);
  row.p50=row.p95=row.p99=row.max=ms;
}

test("tiered replay checks each domain, round, normal recovery and exact nearest-rank limits",async()=>{
  const events=await synthetic("full");
  const rows=batches(events);
  const full=rows.slice(rows.findIndex(r=>r.phase==="setup" && r.stage==="full"));
  const limits={personal:{1:150,10:150,20:300,50:1000},org:{1:500,10:500,20:800,50:2000}};
  for(const r of full.filter(r=>["hot","recovery"].includes(r.phase))){
    const budget=limits[r.domain][r.level];
    assert.equal(r.targetMs,budget);
    constant(r,budget);
    r.samplesMs.fill(budget+1,95);
    r.p99=r.max=budget+1;
    assert.equal(checkEvidence(full,{full:true}).queries,2651);
    r.samplesMs[94]=budget+1;
    assert.throws(()=>checkEvidence(full,{full:true})); // understated P95
    r.p95=budget+1;
    assert.throws(()=>checkEvidence(full,{full:true}),/latency/);
    r.targetMs++;
    assert.throws(()=>checkEvidence(full,{full:true})); // forged limit
    r.targetMs=budget;
    constant(r,budget);
  }
  const result=inspect(events,{through:"full"});
  assert.ok(result.ok && result.fullMatrix && !result.complete24h);
  const last=result.stages.at(-1);
  assert.equal(last.contract,"tiers-v2");
  assert.equal(last.hot.length,24);
  assert.deepEqual(last.recovery.map(r=>[r.level,r.n,r.targetMs]),[[10,100,150],[10,100,500]]);
  assert.throws(()=>checkEvidence(full,{soak:true}));
});

test("missing stress, recovery or revocation and mixed or unknown contracts cannot pass",async()=>{
  const events=await synthetic("isolation");
  const check=log=>inspect(log,{through:"isolation"});
  assert.equal(check(events).ok,true);
  for(const phase of ["recovery","hot","revoke"]){
    const index=events.findLastIndex(r=>r.data.phase===phase);
    assert.throws(()=>check(events.toSpliced(index,1)));
  }
  assert.throws(()=>inspect(events.slice(1),{through:"isolation",staticCheck:false}));
  for(const change of [
    rows=>delete rows[0].contract,
    rows=>rows[0].contract="tiers-v3",
    rows=>rows.findLast(r=>r.phase==="setup").levels=[1,10,50],
    rows=>rows.find(r=>r.phase==="recovery").level=20,
    rows=>rows.find(r=>r.phase==="hot" && r.level===50).counts.forbidden=1,
    rows=>rows.find(r=>r.phase==="recovery").samplesMs.pop(),
    rows=>rows.at(-1).complete24h=true,
  ]){
    const copy=structuredClone(events);
    change(batches(copy));
    assert.throws(()=>check(copy));
  }
});

test("a valid legacy full matrix can be audited but cannot certify the new contract",async()=>{
  const events=await synthetic("full");
  const rows=batches(events);
  const full=rows.slice(rows.findIndex(r=>r.phase==="setup" && r.stage==="full"))
    .filter(r=>r.phase!=="recovery" && r.level!==20);
  delete full[0].contract;
  full[0].levels=[1,10,50];
  for(const r of full.filter(r=>r.level===50)){
    r.targetMs=full[0].targets[r.domain];
    r.firstIndex-=300;
    constant(r,1);
  }
  Object.assign(full.at(-1),{hot:1800,queries:1851});
  assert.equal(checkEvidence(full).hot,1800);
  assert.throws(()=>checkEvidence(full,{full:true}),/tiers-v2/);
  const stress=full.find(r=>r.domain==="personal" && r.level===50);
  constant(stress,151);
  assert.throws(()=>checkEvidence(full),/latency/);
  full[0].contract="tiers-v2";
  assert.throws(()=>checkEvidence(full,{full:true}));
});

test("historical 50-user failure stays failed under its original contract",()=>{
  const archive=name=>readFileSync(new URL("../../../docs/memory-rag/results/scale/hosted-4ad7775-4"+name,import.meta.url),"utf8");
  const result=inspect(archive(".jsonl").trimEnd().split("\n").map(s=>JSON.parse(s)));
  assert.deepEqual(result,JSON.parse(archive("-verdict.json")));
  assert.equal(result.ok,false);
});

test("brief rehearsals require original soak samples and an independent post-matrix clock",async()=>{
  const rows=batches(await synthetic("smoke",1));
  assert.equal(checkEvidence(rows).ticks,1);
  assert.throws(()=>checkEvidence(rows,{soak:true}));
  const soak=rows.find(r=>r.phase==="soak");
  const samples=soak.samplesMs;
  delete soak.samplesMs;
  assert.throws(()=>checkEvidence(rows));
  soak.samplesMs=samples;
  const end=rows.at(-1);
  end.soakMs=end.elapsedMs; // counts the entire matrix as soak time
  assert.throws(()=>checkEvidence(rows));
});


test("tiered inventory requires every object size below its storage limit",async()=>{
  const events=await synthetic("smoke");
  for(const bytes of [0,undefined,1e10]){
    const copy=structuredClone(events);
    copy.find(e=>e.data?.phase==="verify").data.bytes=bytes;
    assert.throws(()=>inspect(copy,{through:"smoke"}));
  }
});

test("short archived workload cannot shrink or reorder a slot",()=>{
  const source=readFileSync(new URL("../../../docs/memory-rag/results/tiers/mixed-snapshot.jsonl",import.meta.url),"utf8");
  const events=source.trim().split("\n").map(line=>JSON.parse(line));
  const verify=rows=>inspect(rows,{through:"isolation"});
  assert.equal(verify(events).ok,true);
  for(const change of [
    rows=>{rows.filter(r=>r.phase==="heartbeat")[1].workMs=0;},
    rows=>{rows.find(r=>r.phase==="write" && r.domain==="org").ms=70000;},
    rows=>{const q=rows.find(r=>r.phase==="soak"&&r.domain==="org");q.ms=0;},
    rows=>{for(const r of rows)if(r.phase==="verify")delete r.bytes;},
  ]){
    const copy=structuredClone(events);
    change(batches(copy));
    assert.throws(()=>verify(copy));
  }
});
