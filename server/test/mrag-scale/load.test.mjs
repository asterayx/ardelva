import test from "node:test";
import { checkEvidence } from "./load-check.mjs";
import assert from "node:assert/strict";
import { runLoad, runLadder } from "./load.mjs";
import { setTimeout as sleep } from "node:timers/promises";

function pass({op,size,phase}) {
  if(op==="verify") return {ok:true,count:size};
  if(op==="revoke") return {before:true,denied:true,restored:true,forbidden:false};
  if(op==="query") return {found:true,partial:false,forbidden:false,cold:phase==="first",serviceMs:1,cpuMs:0.1};
  return {ok:true};
}
async function exercise(options={}) {
  const rows=[];
  const result=await runLoad({emit:r=>rows.push(r),call:pass,...options});
  assert.equal(rows.at(-1).phase,"end");
  return {rows,result};
}

test("full matrix, 50 different users per batch, one organization, inventory and warmup separate",async()=>{
  const visited={personal:[],org:[]};
  const {rows,result}=await exercise({stage:"full",call:req=>{
    if(req.phase==="hot") visited[req.domain].push(req.user);
    return pass(req);
  }});
  assert.equal(result.ok,true);
  assert.equal(result.fullMatrix,true);
  assert.equal(result.complete24h,false);
  assert.equal(result.hot,1800);
  assert.equal(checkEvidence(rows,{full:true}).hot,1800);
  assert.throws(()=>checkEvidence(rows,{soak:true}));
  assert.equal(result.queries,1851);
  assert.equal(result.cold,51);
  const checks=rows.filter(r=>r.phase==="verify");
  assert.equal(checks.filter(r=>r.count===50000).length,50);
  assert.equal(checks.filter(r=>r.count===500000).length,1);
  for(const list of Object.values(visited)) {
    assert.equal(list.length,900);
    for(let i=0;i<list.length;i+=50) assert.equal(new Set(list.slice(i,i+50)).size,50);
  }
  for(const level of [1,10,50]){
    const records=rows.filter(r=>r.phase==="hot" && r.level===level);
    assert.equal(records.length,6);
    assert.ok(records.every(r=>r.n===100 && r.samplesMs.length===100 && r.serviceMs.sum===100));
  }
  await assert.rejects(exercise({stage:"full",samples:50}),/full requires/);
});

test("stage preparation stops on first partial; higher tiers never provisioned",async()=>{
  const stages=[];
  const result=await runLadder({through:"full",emit:()=>{},prepare:({stage})=>{
    stages.push(stage);
    return req=>req.phase==="hot" ? {found:true,partial:true,forbidden:false} : pass(req);
  }});
  assert.deepEqual(stages,["smoke"]);
  assert.deepEqual(result.violations,["partial"]);
  assert.equal(result.hot,1);
});

test("rejects inventory drift and incomplete proof of deletion/revocation per domain",async()=>{
  for(const domain of ["personal","org"]) for(const op of ["verify","revoke"]) {
    const {result}=await exercise({call:req=>req.domain===domain && req.op===op
      ? (op==="verify"?{ok:true,count:req.size-1}:{...pass(req),restored:false}) : pass(req)});
    assert.equal(result.ok,false);
    assert.equal(result.hot,0);
    assert.ok(result.violations.includes(op==="verify"?"inventory":"revocation"));
  }
});

test("does not omit partial, denied, malformed, failed, leaked, missed or over-limit replies",async()=>{
  for(const [key,reply] of Object.entries({
    partial:{partial:true},denied:{denied:true},forbidden:{forbidden:true},
    missed:{found:false},failed:{ok:false},malformed:{partial:null},resource:{overLimit:true},
  })) {
    const {result,rows}=await exercise({call:req=>req.phase==="hot"?{...pass(req),...reply}:pass(req)});
    assert.equal(result.ok,false);
    assert.ok(result.violations.includes(key));
    assert.equal(rows.at(-2).counts[key],1);
    assert.equal(rows.at(-2).failed,1);
  }
  const {result,rows}=await exercise({call:()=>{throw Error("private-payload");}});
  assert.deepEqual(result.violations,["transport"]);
  assert.ok(!JSON.stringify(rows).includes("private-payload"));
});

test("deadline aborts hung calls and includes synchronous queue stalls",async()=>{
  for(const mode of ["hung","sync"]){
    let transport;
    const {result}=await exercise({timeoutMs:15,call:req=>{
      if(req.phase!=="hot") return pass(req);
      transport=req.signal;
      if(mode==="hung") return new Promise(()=>{});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
      return pass(req);
    }});
    assert.equal(transport.aborted,true);
    assert.ok(result.violations.includes("timeout"));
    assert.equal(result.hot,1);
  }
});

test("client latency includes queueing and supersedes a fast server-reported time",async()=>{
  const {result,rows}=await exercise({samples:1,call:async req=>{
    if(req.phase==="hot") await sleep(165);
    return pass(req);
  }});
  const r=rows.at(-2);
  assert.ok(r.p95>=150 && r.serviceMs.p95===1);
  assert.ok(Math.abs(r.outsideP95-r.p95+1)<.001);
  assert.deepEqual(result.violations,["p95"]);
});

test("fixed schedule, both write and rebuild, durable progress, short rehearsal cannot pass 24h",async()=>{
  const {result,rows}=await exercise({soakSeconds:1,soakIntervalMs:250});
  assert.equal(result.ok,true);
  assert.equal(result.ticks,4);
  assert.equal(checkEvidence(rows).ticks,4);
  assert.throws(()=>checkEvidence(rows.filter(r=>r.phase!=="heartbeat")));
  assert.throws(()=>checkEvidence(rows.filter(r=>r.phase!=="write")));
  assert.equal(rows.filter(r=>r.phase==="heartbeat").length,4);
  assert.ok(rows.some(r=>r.phase==="write") && rows.some(r=>r.phase==="rebuild"));
  assert.ok(result.soakMs>=1000 && !result.complete24h);
});

test("aborted, failed or stalled soak never reports a complete 24h run",async()=>{
  for(const mode of ["aborted","failed","schedule"]) {
    const ctl=new AbortController();
    const {result}=await exercise({signal:ctl.signal,soakSeconds:86400,soakIntervalMs:100,call:async req=>{
      if(req.op==="rebuild"){
        if(mode==="aborted") ctl.abort();
        if(mode==="failed") return {ok:false};
        if(mode==="schedule") await sleep(120);
      }
      return pass(req);
    }});
    assert.ok(result.violations.includes(mode));
    assert.ok(result.violations.includes("short-soak"));
    assert.equal(result.complete24h,false);
    assert.equal(result.ok,false);
  }
});

test("independent replay rejects a truncated log, omitted probe or altered percentile",async()=>{
  const {rows}=await exercise();
  assert.throws(()=>checkEvidence(rows.slice(0,-1)));
  assert.throws(()=>checkEvidence(rows.filter(r=>r.phase!=="revoke")));
  assert.throws(()=>checkEvidence(rows,{full:true}));
  rows.find(r=>r.phase==="hot").p95=123;
  assert.throws(()=>checkEvidence(rows));
});

test("delayed revocation remains mandatory after a healthy hot matrix",async()=>{
  const {rows}=await exercise({revokeAtEnd:true});
  assert.ok(rows.findIndex(r=>r.phase==="revoke") > rows.findLastIndex(r=>r.phase==="hot"));
  assert.equal(checkEvidence(rows).hot,20);
  const {result}=await exercise({revokeAtEnd:true,call:req=>req.op==="revoke"
    ? {...pass(req),denied:false} : pass(req)});
  assert.equal(result.hot,20);
  assert.equal(result.ok,false);
});

test("missing confidentiality result fails even with a correct target",async()=>{
  const {result}=await exercise({call:req=>req.phase==="first" ? {found:true,partial:false} : pass(req)});
  assert.deepEqual(result.violations,["malformed"]);
  assert.equal(result.hot,0);
});

test("aligned query timing is diagnostic only, no arbitrary metadata reaches the trace",async()=>{
  const {rows,result}=await exercise({call:req=>({...pass(req),objectMs:1200,routerMs:1300,headersMs:1400,
    finishMs:1,vectorScans:0,requestedRows:req.index,privateField:"must stay local"})});
  assert.equal(result.ok,true);
  const sample=rows.find(r=>r.phase==="hot"&&r.domain==="personal");
  assert.equal(sample.timing.objectMs.length,sample.n);
  assert.deepEqual(sample.requestedRows,sample.samplesMs.map((_,i)=>sample.firstIndex+i));
  assert.ok(sample.timing.dispatchMs.every(t=>t>=0));
  assert.ok(!JSON.stringify(rows).includes("must stay local"));
});
