// Independent, fail-closed replay of one runLoad JSONL stream (not HTTP logs).
// A truncated job, a missing probe or a skipped slot cannot pass on a summary.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { STAGES } from "./load.mjs";

const valid = n => Number.isFinite(n) && n>=0;
const p95 = xs => xs.toSorted((a,b)=>a-b)[Math.ceil(xs.length*.95)-1];
export function checkEvidence(rows,{full=false,soak=false}={}) {
  const setup=rows[0],end=rows.at(-1);
  assert.ok(setup?.phase==="setup" && end?.phase==="end" && end.ok===true,"missing or failed run");
  assert.ok(end.violations?.length===0 && end.stage===setup.stage);
  assert.ok(Object.hasOwn(STAGES,setup.stage));
  assert.ok(rows.every((r,i)=>valid(r.elapsedMs) && (!i || r.elapsedMs>=rows[i-1].elapsedMs)));
  const {domains,users,levels,rounds,samples,soakSeconds,soakIntervalMs}=setup;
  assert.ok(domains.length && new Set(domains).size===domains.length && domains.every(d=>["org","personal"].includes(d)));
  assert.ok(setup.timeoutMs>0 && setup.timeoutMs<=4000 && soakIntervalMs>=100 && soakIntervalMs<=60000);
  if(setup.stage==="full") for(const [key,value] of Object.entries(STAGES.full)) assert.deepEqual(setup[key],value);
  if(full || soak) assert.ok(setup.stage==="full" && domains.length===2 && end.fullMatrix===true);
  if(soak) assert.ok(soakSeconds===86400 && end.complete24h===true);
  let cursor=1,queries=0,hot=0;
  const offset={org:0,personal:0};
  function take(phase,domain) {
    const row=rows[cursor++];
    assert.ok(row?.phase===phase && (!domain || row.domain===domain),"missing or out-of-order "+phase);
    return row;
  }
  function control(phase,domain,user,index) {
    const r=take(phase,domain);
    assert.ok(r.user===user && r.index===index && r.errors?.length===0);
    if(phase==="verify") assert.equal(r.count,setup[domain+"Size"]);
  }
  function measurement(phase,domain,n,level,cycle) {
    const r=take(phase,domain);
    assert.ok(r.n===n && r.planned===n && r.level===level && r.cycle===cycle && r.firstIndex===offset[domain]);
    assert.ok(r.failed===0 && !Object.keys(r.counts).length);
    assert.ok(valid(r.p50) && r.p50<=r.p95 && r.p95<=r.p99 && r.p99<=r.max && r.max<=setup.timeoutMs);
    if(phase!=="first") assert.ok(r.p95<=(domain==="personal"?150:500));
    if(phase!=="soak") {
      assert.ok(r.samplesMs?.length===n && r.samplesMs.every(valid));
      assert.ok(p95(r.samplesMs)===r.p95 && Math.max(...r.samplesMs)===r.max);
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
  if(setup.revokeAtEnd) for(const domain of domains) control("revoke",domain,0,0);
  const ticks=Math.ceil(1000*soakSeconds/soakIntervalMs);
  for(let cycle=1;cycle<=ticks;cycle++) {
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
    assert.ok(r.cycle===cycle && r.ok===true && r.soakMs>=(cycle-1)*soakIntervalMs && r.soakMs<=cycle*soakIntervalMs);
  }
  assert.ok(cursor===rows.length-1 && end.ticks===ticks && end.queries===queries && end.hot===hot);
  assert.ok(end.soakMs>=1000*soakSeconds && end.elapsedMs>=end.soakMs);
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
