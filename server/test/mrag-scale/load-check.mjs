// Independent, fail-closed replay of one runLoad JSONL stream (not HTTP logs).
// A truncated job, a missing probe or a skipped slot cannot pass on a summary.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { STAGES } from "./load.mjs";
import { targetMs } from "./tiers.mjs";

const baseline={personal:150,org:500};
// Archives without a contract use the original two fixed latency limits.
// Explicitly unknown versions cannot fall back to the historical rules.
export function evidenceProfile(setup) {
  assert.ok(Object.hasOwn(STAGES,setup.stage));
  const spec=STAGES[setup.stage];
  if(setup.contract==="tiers-v2")return spec;
  assert.equal(setup.contract,undefined,"unknown load contract");
  if(setup.stage==="isolation")return {...spec,levels:[1,10,50],samples:50};
  if(setup.stage==="full")return {...spec,levels:[1,10,50]};
  return spec;
}
export function evidenceTarget(setup,domain,level) {
  assert.ok(Object.hasOwn(baseline,domain));
  if(setup.contract==="tiers-v2")return targetMs(domain,level);
  assert.equal(setup.contract,undefined);
  return baseline[domain];
}

const valid = n => Number.isFinite(n) && n>=0;
const positive = (n,max) => Number.isInteger(n) && n>0 && n<=max;
// Each clock is measured at client admission. A batch can still be queued
// when a fast write finishes. Require an actual adapter interval intersection.
function checkSlot(rows,previous,heartbeat,setup){
  const precise=setup.slotTiming==="dispatch-v1",slack=.004;
  let earliest=heartbeat.elapsedMs-heartbeat.workMs;
  assert.ok(earliest+slack>=previous && heartbeat.workMs>0);
  function intervals(row){
    const start=precise ? row.startMs : row.elapsedMs-row.ms;
    assert.ok(valid(row.ms) && valid(start) && start+slack>=earliest &&
      start+row.ms<=row.elapsedMs+slack,"operation outside slot");
    const queries=row.phase==="soak";
    if(queries)assert.ok(row.max<=row.ms);
    else assert.ok(row.ms<=setup.maintenanceMs);
    if(!precise){
      assert.ok(row.activity===undefined && row.startMs===undefined);
      return [[start,row.elapsedMs]];
    }
    const calls=queries ? row.activity : [row.activity];
    const durations=queries ? row.samplesMs : [row.ms];
    assert.ok(Array.isArray(calls) && calls.length===durations.length);
    for(const [i,pair] of calls.entries())assert.ok(Array.isArray(pair) &&
      pair.length===2 && pair.every(valid) && start<=pair[0] && pair[0]<=pair[1] &&
      pair[1]<=start+durations[i]+slack,"invalid adapter interval");
    return calls;
  }
  for(let i=0;i<rows.length;i+=3){
    const [a,b,revoke]=rows.slice(i,i+3);
    const foreground=intervals(a.phase==="soak"?a:b);
    const [[start,stop]]=intervals(a.phase==="soak"?b:a);
    assert.ok(foreground.some(([x,y])=>Math.max(start,x)<Math.min(stop,y)),"no read/write overlap");
    earliest=b.elapsedMs;
    intervals(revoke);
    earliest=revoke.elapsedMs;
  }
}

export function checkEvidence(rows,{full=false,soak=false}={}) {
  const setup=rows[0],end=rows.at(-1);
  assert.ok(setup?.phase==="setup" && end?.phase==="end" && end.ok===true,"missing or failed run");
  assert.deepEqual(end.violations,[]);
  assert.equal(end.stage,setup.stage);
  const profile=evidenceProfile(setup), tiered=setup.contract==="tiers-v2";
  assert.deepEqual(setup.targets,baseline);
  assert.ok(rows.every((r,i)=>valid(r.elapsedMs) && (!i || r.elapsedMs>=rows[i-1].elapsedMs)));
  const {domains,users,levels,rounds,samples,soakSeconds,soakIntervalMs}=setup;
  assert.ok(domains.length && new Set(domains).size===domains.length && domains.every(d=>["org","personal"].includes(d)));
  assert.ok(positive(users,50) && positive(samples,1000) && positive(rounds,10));
  assert.ok(positive(setup.personalSize,50000) && positive(setup.orgSize,500000));
  assert.ok(positive(setup.timeoutMs,4000) && positive(soakIntervalMs,60000) && soakIntervalMs>=100);
  assert.ok(soakSeconds===0 || positive(soakSeconds,86400));
  assert.equal(typeof setup.revokeAtEnd,"boolean");
  const allowed=tiered?[1,10,20,50]:[1,10,50];
  assert.ok(Array.isArray(levels) && levels[0]===1 && levels.every((level,i)=>
    allowed.includes(level) && level<=users && samples%level===0 && (!i || levels[i-1]<level)));
  if(setup.stage==="full") for(const [key,value] of Object.entries(profile)) assert.deepEqual(setup[key],value);
  const matrix=setup.stage==="full" && domains.length===2;
  assert.equal(end.fullMatrix,matrix);
  assert.equal(end.complete24h,matrix && soakSeconds===86400);
  if(full || soak) assert.ok(tiered && matrix,"current full acceptance requires tiers-v2");
  if(soak) assert.equal(soakSeconds,86400);
  if(tiered && (setup.slotTiming!==undefined || end.complete24h))
    assert.equal(setup.slotTiming,"dispatch-v1","per-call intervals required");
  let cursor=1,queries=0,hot=0;
  const offset={org:0,personal:0};
  function take(phase,domain) {
    const row=rows[cursor++];
    assert.ok(row?.phase===phase && (!domain || row.domain===domain),"missing or out-of-order "+phase);
    return row;
  }
  function control(phase,domain,user,index) {
    const r=take(phase,domain);
    assert.ok(r.user===user && r.index===index && valid(r.ms));
    assert.deepEqual(r.errors,[]);
    if(phase==="verify") assert.equal(r.count,setup[domain+"Size"]);
  }
  function measurement(phase,domain,n,level,cycle) {
    const r=take(phase,domain);
    assert.ok(r.n===n && r.planned===n && r.level===level && r.cycle===cycle && r.firstIndex===offset[domain]);
    assert.equal(r.failed,0);
    assert.deepEqual(r.counts,{});
    assert.ok([r.p50,r.p95,r.p99,r.max].every(valid) && r.p50<=r.p95 && r.p95<=r.p99 && r.p99<=r.max && r.max<=setup.timeoutMs);
    const limit=phase==="first"?null:evidenceTarget(setup,domain,level);
    assert.equal(r.targetMs,limit);
    if(limit!==null)assert.ok(r.p95<=limit,"tier latency exceeded");
    if(tiered || phase!=="soak" || r.samplesMs!==undefined) {
      assert.ok(Array.isArray(r.samplesMs) && r.samplesMs.length===n && r.samplesMs.every(valid));
      const sorted=r.samplesMs.toSorted((a,b)=>a-b);
      for(const q of [50,95,99])assert.equal(sorted[Math.ceil(n*q/100)-1],r["p"+q]);
      assert.equal(sorted.at(-1),r.max);
    }
    offset[domain]+=n;
    queries+=n;
    if(phase==="hot") hot+=n;
  }
  for(const domain of domains) for(let i=0;i<(domain==="personal"?users:1);i++) control("verify",domain,i,0);
  for(const domain of domains) {
    measurement("first",domain,domain==="personal"?users:1,1,0);
    if(!setup.revokeAtEnd) control("revoke",domain,0,0);
  }
  for(const level of levels) for(let cycle=1;cycle<=rounds;cycle++) for(const domain of domains)
    measurement("hot",domain,samples,level,cycle);
  if(tiered && levels.includes(50)) for(const domain of domains)
    measurement("recovery",domain,100,10,1);
  if(setup.revokeAtEnd) for(const domain of domains) control("revoke",domain,0,0);
  const ticks=Math.ceil(1000*soakSeconds/soakIntervalMs);
  const matrixEnd=rows[cursor-1].elapsedMs;
  for(let cycle=1;cycle<=ticks;cycle++) {
    const start=cursor;
    for(const domain of domains) {
      const op=(cycle-1)%Math.ceil(3600000/soakIntervalMs)===0?"rebuild":"write";
      const user=(cycle-1)%users,level=levels.at(-1);
      // The foreground query and the background mutation run together.
      const first=rows[cursor]?.phase==="soak";
      if(first) measurement("soak",domain,level,level,cycle);
      control(op,domain,user,cycle);
      if(!first) measurement("soak",domain,level,level,cycle);
      control("revoke",domain,user,cycle);
    }
    const r=take("heartbeat");
    assert.ok(r.cycle===cycle && r.ok===true && valid(r.soakMs) &&
      r.soakMs>=(cycle-1)*soakIntervalMs && r.soakMs<=cycle*soakIntervalMs);
    // The soak clock starts after the matrix. Allow for timestamp rounding.
    if(tiered)assert.ok(valid(r.workMs) && r.workMs<=soakIntervalMs &&
      r.elapsedMs+.002>=matrixEnd+r.soakMs && r.soakMs<=end.soakMs);
    if(tiered)checkSlot(rows.slice(start,cursor-1),rows[start-1].elapsedMs,r,setup);
  }
  assert.ok(cursor===rows.length-1 && end.ticks===ticks && end.queries===queries && end.hot===hot);
  assert.ok(valid(end.soakMs) && end.soakMs>=1000*soakSeconds && end.elapsedMs>=end.soakMs);
  if(tiered)assert.ok(end.elapsedMs+.002>=matrixEnd+end.soakMs);
  return {stage:setup.stage,queries,hot,ticks,soakSeconds,ok:true};
}

if(import.meta.main) {
  const {values,positionals}=parseArgs({options:{full:{type:"boolean"},soak:{type:"boolean"}},allowPositionals:true});
  assert.equal(positionals.length,1,"use load-check.mjs [--full|--soak] file.jsonl");
  try {
    const rows=readFileSync(positionals[0],"utf8").trimEnd().split("\n").map(s=>JSON.parse(s));
    console.log(JSON.stringify(checkEvidence(rows,values)));
  } catch {
    console.error("Invalid, failed or incomplete load evidence");
    process.exitCode=1;
  }
}
