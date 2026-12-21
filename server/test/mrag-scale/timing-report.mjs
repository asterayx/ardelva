// Only compare durations on the same request. The differences below do
// not identify CPU or pure network time. Never use them for acceptance.
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {evidenceProfile,evidenceTarget} from "./load-check.mjs";

const rows=readFileSync(process.argv[2],"utf8").trim().split("\n").map(s=>JSON.parse(s));
const round=x=>Math.round(x*1000)/1000;
function distribution(a) {
  const values=a.toSorted((l,r)=>l-r);
  const at=q=>round(values[Math.ceil(values.length*q)-1]);
  return {p50:at(.5),p95:at(.95),max:at(1)};
}
function summary(list) {
  const stats={n:list.length};
  if(!list.length)return stats;
  for(const key of Object.keys(list[0]))stats[key]=distribution(list.map(row=>row[key]));
  return stats;
}
let setup;
for(const {event,data:d} of rows) {
  if(event!=="measure")continue;
  if(d.phase==="setup"){
    evidenceProfile(d);
    setup=d;
  }
  if(!["hot","first","recovery"].includes(d.phase))continue;
  const {stage,contract}=setup;
  if(d.phase==="recovery")assert.ok(contract==="tiers-v2" && d.level===10);
  assert.equal(d.targetMs,d.phase==="first"?null:evidenceTarget(setup,d.domain,d.level));
  assert.ok(d.samplesMs.length===d.n && d.n>0);
  assert.equal(distribution(d.samplesMs).p95,d.p95);
  if(d.failed || !d.timing){
    console.log(JSON.stringify({stage,phase:d.phase,domain:d.domain,level:d.level,unavailable:true}));
    continue;
  }
  const fields={...d.timing};
  if(d.domain==="personal")Object.assign(fields,{vectorScans:d.vectorScans,requestedRows:d.requestedRows});
  const frame=Object.hasOwn(fields,"frameMs");
  assert.ok(!frame || (contract==="tiers-v2" && !Object.hasOwn(fields,"headersMs")));
  const observed=frame?"frameMs":"headersMs";
  for(const key of [observed,"routerMs","serviceMs","objectMs","dispatchMs"])assert.ok(Object.hasOwn(fields,key));
  for(const values of Object.values(fields)){
    assert.equal(values.length,d.n);
    assert.ok(values.every(v=>Number.isFinite(v)&&v>=0));
  }
  const samples=d.samplesMs.map((totalMs,i)=>{
    const r={totalMs};
    for(const k of Object.keys(fields))r[k]=fields[k][i];
    r.outsideRouterMs=totalMs-r.routerMs;
    r[frame?"afterFramePlusDispatchMs":"afterHeadersPlusDispatchMs"]=totalMs-r[observed];
    return r;
  });
  const report={stage,phase:d.phase,domain:d.domain,level:d.level,cycle:d.cycle,all:summary(samples)};
  if(contract)Object.assign(report,{contract,targetMs:d.targetMs});
  if(d.phase!=="first"){
    report.within=summary(samples.filter(s=>s.totalMs<=d.targetMs));
    report.over=summary(samples.filter(s=>s.totalMs>d.targetMs));
  }
  console.log(JSON.stringify(report));
}
