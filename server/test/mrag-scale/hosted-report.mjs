// Input consists only of the JSON after each MRAG_SCALE marker, one event
// per line for a single deployment. Never save an entire workflow log.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {STAGES} from "./load.mjs";
import {checkEvidence,evidenceProfile,evidenceTarget} from "./load-check.mjs";

export function inspect(events,{through="pilot",staticCheck=true}={}){
  assert.ok(Object.hasOwn(STAGES,through));
  let at=0;
  function read(type){
    const row=events[at++];
    assert.equal(row?.event,type,"incomplete or out-of-order evidence");
    return row.data;
  }
  if(staticCheck)assert.deepEqual(read("abi"),{ok:true,denseRows:512});
  const stages=[];
  let contract;
  for(const stage of Object.keys(STAGES)){
    const prep=read("prepare");
    assert.ok(prep.stage===stage && prep.ms>=0);
    const rows=[];
    while(events[at]?.event==="measure")rows.push(read("measure"));
    const start=rows[0],end=rows.at(-1);
    assert.equal(start?.phase,"setup");
    assert.equal(start.stage,stage);
    const spec=evidenceProfile(start);
    if(!stages.length)contract=start.contract;
    assert.equal(start.contract,contract,"mixed load contracts");
    if(contract==="tiers-v2"){
      assert.ok(staticCheck,"tiers-v2 requires ABI check");
      assert.equal(start.revokeAtEnd,true);
    }
    for(const [k,v] of Object.entries(spec))assert.deepEqual(start[k],v);
    assert.deepEqual(start.domains,["personal","org"]);
    assert.deepEqual(start.targets,{personal:150,org:500});
    assert.equal(end?.phase,"end");
    assert.equal(end.stage,stage);
    const clean=read("cleanup");
    assert.deepEqual(clean,{stage,expected:spec.users+1,removed:spec.users+1});
    const summarize=phase=>rows.filter(x=>x.phase===phase).map(({domain,cycle,level,n,p95,failed,counts,targetMs})=>{
      assert.equal(targetMs,evidenceTarget(start,domain,level));
      return {domain,cycle,level,n,p95,failed,counts,...(contract?{targetMs}:{})};
    });
    const hot=summarize("hot");
    const inventory=rows.filter(x=>x.phase==="verify");
    const bytes=inventory.length===clean.expected && inventory.every(x=>Number.isSafeInteger(x.bytes)&&x.bytes>0)
      ?inventory.reduce((sum,x)=>sum+x.bytes,0):null;
    stages.push({stage,ok:end.ok,prepMs:prep.ms,bytes,hot,
      ...(contract?{contract,recovery:summarize("recovery")}:{}),
      cleaned:clean.removed,violations:end.violations});
    if(end.ok!==true){
      assert.ok(end.violations.length>0 && at===events.length);
      return {stages,through,ok:false,fullMatrix:false,complete24h:false};
    }
    if(contract==="tiers-v2"){
      assert.ok(bytes!==null && inventory.every(row=>row.bytes<1e10),"missing inventory bytes or storage limit");
    }
    checkEvidence(rows,{full:stage==="full",soak:stage==="full"&&start.soakSeconds>0});
    if(stage===through){
      assert.equal(at,events.length);
      return {stages,through,ok:true,fullMatrix:stage==="full",complete24h:stage==="full"&&start.soakSeconds===86400};
    }
  }
  throw Error("missing stage");
}

if(import.meta.main){
  const [file,through,mode]=process.argv.slice(2);
  assert.ok(!mode||mode==="v1");
  const events=readFileSync(file,"utf8").trimEnd().split("\n").map(line=>JSON.parse(line));
  const result=inspect(events,{through,staticCheck:mode!=="v1"});
  console.log(JSON.stringify(result,null,2));
  if(!result.ok)process.exitCode=1;
}
