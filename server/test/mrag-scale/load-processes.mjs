// Linux, local workerd only. One Node client, one independent Miniflare per
// process. No deployment, credentials, application data or outbound requests.
import assert from "node:assert/strict";
import { mkdtempSync,readFileSync,readdirSync,statSync,statfsSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare,convertV4MiniflareOptions } from "miniflare";
import { bundle } from "./bundle.mjs";
import { STAGES,runLoad } from "./load.mjs";
import { checkEvidence } from "./load-check.mjs";

const workers=Number(process.argv[2]);
assert.ok([1,2,4].includes(workers),"use 1, 2 or 4 workerd processes");
const stage="isolation";
const {users,personalSize:size}=STAGES[stage];
assert.equal(users,50);
assert.equal(size,1000);
const read=file=>readFileSync(file,"utf8").trim();
const group=name=>read("/sys/fs/cgroup/"+name);
const round=n=>Math.round(n*1000)/1000;
const MiB=1024*1024;
const log=row=>console.log(JSON.stringify(row));
const script=await bundle();
const budget=2_000_000_000;
const isolated=mkdtempSync(join(tmpdir(),"mrag-process-"));
const instances=[];
let outbound=0;
const byUser=Array.from({length:users},(_,user)=>user%workers);
function disk(dir) {
  let n=0;
  for(const entry of readdirSync(dir,{withFileTypes:true})){
    const path=join(dir,entry.name);
    if(entry.isDirectory()) n+=disk(path);
    else if(entry.isFile()) n+=statSync(path,{throwIfNoEntry:false})?.size??0;
  }
  return n;
}
function proc() {
  // Only descendants of this client, never another user's workerd.
  const pids=readdirSync("/proc").filter(pid=>{
    if(!/^\d+$/.test(pid))return false;
    try {
      const [,name,,parent]=read("/proc/"+pid+"/stat").split(" ");
      return name==="(workerd)" && parent===String(process.pid);
    } catch { return false; }
  });
  const rssMiB=pids.map(pid=>Number(read("/proc/"+pid+"/status").match(/VmRSS:\s+(\d+)/)[1])/1024);
  const members=[String(process.pid),...pids];
  const ticks=members.reduce((s,pid)=>{
    const stat=read("/proc/"+pid+"/stat").split(" ");
    return s+Number(stat[13])+Number(stat[14]);
  },0);
  return {count:pids.length,rssMiB:round(rssMiB.reduce((s,n)=>s+n,0)),ticks};
}
function resources() {
  const used=disk(isolated),free=statfsSync(isolated);
  const working=Number(group("memory.current"))-Number(group("memory.stat").match(/^inactive_file (\d+)/m)[1]);
  assert.ok(used<budget-200_000_000,"stop before scratch limit");
  assert.ok(free.bavail*free.bsize>budget,"insufficient temporary storage");
  assert.ok(working<12*1024*MiB,"pause at 75% working memory");
  return {scratchBytes:used,workingMiB:round(working/MiB)};
}
const usec=()=>Number(group("cpu.stat").match(/^usage_usec (\d+)/m)[1]);
async function quiet() {
  for(let i=0;i<30;i++) {
    const start=performance.now(),before=usec();
    await sleep(1000);
    const busy=(usec()-before)/(performance.now()-start)/1000;
    if(busy<2.5)return round(busy);
  }
  throw Error("shared machine too busy, stop");
}
const run=crypto.randomUUID();
const traces=new Map();
async function call({signal,...req}) {
  assert.equal(req.domain,"personal");
  const instance=instances[byUser[req.user]];
  const at=performance.now();
  const res=await instance.dispatchFetch("https://synthetic/run",{method:"POST",body:JSON.stringify({stage,...req}),signal});
  if(!res.ok) throw Error("local workerd "+res.status);
  const value=await res.json();
  if(req.op==="query") traces.set(req.index,{user:req.user,worker:byUser[req.user],
    rpcMs:round(performance.now()-at),serviceMs:value.serviceMs});
  return value;
}
const objects=byUser.map((_,user)=>({user,size,domain:"personal"}));
const evidence=[];
const guard=AbortSignal.timeout(180000);
try {
  const idle=await quiet();
  log({phase:"profile",workers,users,size,cpuQuota:group("cpu.max"),initialCores:idle,...resources()});
  for(let i=0;i<workers;i++) {
    const mf=new Miniflare(convertV4MiniflareOptions({
      modules:true,cf:false,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
      durableObjects:{STORES:{className:"BenchStore",useSQLite:true},SHARDS:{className:"RetrievalShard",useSQLite:true}},
      resourcePersistencePath:join(isolated,String(i)),
      bindings:{RUN:run,ALLOW_FULL:"off"},script,
      outboundService:()=>{outbound++;return new Response(null,{status:403});},
    }));
    instances.push(mf);
    await mf.ready;
  }
  assert.equal(proc().count,workers,"unexpected workerd process count");
  const start=performance.now();
  for(let i=0;i<users;i+=5) {
    resources();
    const results=await Promise.allSettled(objects.slice(i,i+5).map(async obj=>{
      const value=await call({...obj,op:"seed",signal:guard});
      assert.equal(value.done,true);
      assert.equal(value.cursor,size);
    }));
    const error=results.find(r=>r.status==="rejected");
    if(error)throw error.reason;
  }
  const counts=await Promise.all(instances.map(async m=>(await m.listDurableObjectIds("BenchStore")).length));
  assert.deepEqual(counts,instances.map((_,id)=>byUser.filter(n=>n===id).length));
  const externalCores=await quiet();
  const before=proc(),info=resources();
  assert.ok(info.scratchBytes>0,"missing local scratch measurement");
  log({phase:"ready",workers,externalCores,objects:counts,ms:round(performance.now()-start),...info,...before});
  const base=usec();
  const result=await runLoad({stage,domains:["personal"],revokeAtEnd:true,maintenanceMs:3600000,
    signal:guard,call,emit:row=>{
      evidence.push(row);
      if(!row.samplesMs) {log(row);return;}
      const samples=row.samplesMs.map((totalMs,k)=>{
        const trace=traces.get(row.firstIndex+k);
        if(!trace) return {totalMs};
        return {...trace,totalMs,otherMs:round(totalMs-trace.serviceMs)};
      });
      if(!row.failed) for(let i=0;i<samples.length;i+=row.level) {
        assert.equal(new Set(samples.slice(i,i+row.level).map(s=>s.user)).size,row.level);
      }
      log({...row,traces:samples});
    }});
  const usage=usec()-base,after=proc();
  assert.equal(after.count,workers);
  log({phase:"resources",workers,...resources(),...after,groupCpuMs:round(usage/1000),
    clientAndWorkerdTicks:after.ticks-before.ticks,outbound});
  assert.equal(outbound,0);
  if(result.ok) checkEvidence(evidence);
  else process.exitCode=1;
} finally {
  try {
    const settled=await Promise.allSettled(objects.filter(o=>instances[byUser[o.user]]).map(o=>
      call({...o,op:"clear",signal:AbortSignal.timeout(15000)})));
    const removed=settled.filter(r=>r.status==="fulfilled" && r.value.ok).length;
    log({phase:"cleanup",workers,removed,expected:settled.length,outbound});
    assert.equal(removed,settled.length);
  } finally {
    await Promise.all(instances.map(m=>m.dispose()));
    rmSync(isolated,{recursive:true,force:true});
  }
}
