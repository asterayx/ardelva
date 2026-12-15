// Transport-independent synthetic load. The adapter owns the isolated target,
// fixture, identities, gold hit check and revocation/restore transaction.
import assert from "node:assert/strict";
import { targetMs } from "./tiers.mjs";
import { setImmediate as defer, setTimeout as sleep } from "node:timers/promises";

const profile = (users,personalSize,orgSize,levels,rounds,samples) =>
  Object.freeze({users,personalSize,orgSize,levels:Object.freeze(levels),rounds,samples});
export const STAGES = Object.freeze({
  smoke: profile(1,1000,5000,[1],1,10),
  isolation: profile(50,1000,5000,[1,10,20,50],1,100),
  pilot: profile(10,10000,50000,[1,10],1,100),
  full: profile(50,50000,500000,[1,10,20,50],3,100),
});
const targets = Object.freeze({personal:targetMs("personal",10),org:targetMs("org",10)});
const clock = () => performance.now();
const round = n => Math.round(n*1000)/1000;
const positiveInt = (n,max) => Number.isInteger(n) && n>=1 && n<=max;
const validTime = ms => Number.isFinite(ms) && ms>=0;
const percentile = (values,q) => [...values].sort((a,b)=>a-b)[Math.ceil(q*values.length)-1];

function config(opts) {
  const stage=opts.stage ?? "smoke";
  assert.ok(Object.hasOwn(STAGES,stage));
  const {users,personalSize,orgSize,levels,rounds,samples}={...STAGES[stage],...opts};
  const spec={users,personalSize,orgSize,levels,rounds,samples};
  assert.ok(positiveInt(users,50) && positiveInt(personalSize,50000) && positiveInt(orgSize,500000));
  assert.ok(positiveInt(rounds,10) && positiveInt(samples,1000));
  assert.ok(Array.isArray(levels) && levels.length && levels[0]===1);
  if(stage==="full") assert.deepEqual(spec,STAGES.full,"full requires the complete matrix");
  assert.ok(levels.every((n,i)=>STAGES.full.levels.includes(n) && n<=users && samples%n===0 && (!i || levels[i-1]<n)));
  return {stage,...spec};
}

// Deadline starts at admission, including time spent behind synchronous callbacks.
// A timed-out adapter is never retried. AbortSignal also reaches the transport.
async function timed(call,req,arrival,timeoutMs,signal) {
  const controller=new AbortController();
  const combined=signal ? AbortSignal.any([signal,controller.signal]) : controller.signal;
  const remaining=arrival+timeoutMs-clock();
  if(remaining<=0 || combined.aborted) return {err:signal?.aborted?"aborted":"timeout",ms:clock()-arrival};
  const timer=setTimeout(()=>controller.abort(),Math.ceil(remaining));
  let onAbort;
  try {
    const stopped=new Promise(resolve=>{
      onAbort=()=>resolve({err:signal?.aborted?"aborted":"timeout"});
      combined.addEventListener("abort",onAbort,{once:true});
    });
    const pending=Promise.resolve().then(()=>call({...req,signal:combined}))
      .then(value=>({value}),()=>({err:"transport"}));
    const result=await Promise.race([pending,stopped]);
    const ms=clock()-arrival;
    if(signal?.aborted) return {ms,err:"aborted"};
    if(ms>=timeoutMs || controller.signal.aborted) {
      controller.abort();
      return {ms,err:"timeout"};
    }
    return {ms,...result};
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort",onAbort);
  }
}

function faults(op,result,size) {
  if(result.err) return [result.err];
  const v=result.value;
  if(!v || typeof v!=="object" || Array.isArray(v)) return ["malformed"];
  if(v.forbidden===true) return ["forbidden"];
  // A busy response cannot count as a hit, even if a transport adapter
  // supplies other apparently successful fields alongside the refusal.
  if(v.status===429 || v.throttled===true || v.rateLimited===true) return ["throttled"];
  if(["overLimit","throttled","rateLimited","ok"].some(k=>v[k]!==undefined && typeof v[k]!=="boolean"))
    return ["malformed"];
  if(op==="query" && v.forbidden!==false) return ["malformed"];
  if(v.ok===false || v.overLimit===true) return [v.overLimit===true?"resource":"failed"];
  if(op==="verify") return v.ok===true && v.count===size ? [] : ["inventory"];
  if(op==="revoke") return v.before===true && v.denied===true && v.restored===true && v.forbidden===false
    ? [] : ["revocation"];
  if(op!=="query") return v.ok===true ? [] : [op];
  const errors=[];
  if(v.denied===true) errors.push("denied");
  if(v.found===false) errors.push("missed");
  if(v.partial===true) errors.push("partial");
  if(typeof v.found!=="boolean" || typeof v.partial!=="boolean" ||
    ["denied","cold","forbidden"].some(k=>v[k]!==undefined && typeof v[k]!=="boolean")) errors.push("malformed");
  return errors;
}

// emit is awaited so a failed evidence sink cannot silently pass. Never emit
// raw replies, identifiers, secrets, endpoint addresses or exception messages.
export async function runLoad(opts) {
  const {stage,users,personalSize,orgSize,levels,rounds,samples}=config(opts);
  const {call,domains=["personal","org"],emit=row=>console.log(JSON.stringify(row)),signal,
    timeoutMs=4000,revokeAtEnd=false,soakSeconds=0,soakIntervalMs=60000,maintenanceMs=30000}=opts;
  assert.equal(typeof call,"function");
  assert.ok(Array.isArray(domains) && domains.length && domains.every(d=>Object.hasOwn(targets,d)));
  assert.equal(domains.length,new Set(domains).size);
  assert.ok(positiveInt(timeoutMs,4000) && positiveInt(maintenanceMs,3600000));
  assert.ok(soakSeconds===0 || positiveInt(soakSeconds,86400));
  assert.ok(positiveInt(soakIntervalMs,60000) && soakIntervalMs>=100);
  const began=clock(), violations=new Set(), next={org:0,personal:0};
  const sizeOf=domain=>domain==="org"?orgSize:personalSize;
  const record=row=>emit({...row,elapsedMs:round(clock()-began)});
  const span=window=>!window ? call : async request=>{
    window.push(round(clock()-began));
    try { return await call(request); }
    finally { window.push(round(clock()-began)); }
  };
  const failed=()=>violations.size>0;
  let queries=0, hot=0, recovery=0, ticks=0, cold=0, soakStart;
  await record({phase:"setup",contract:"tiers-v2",stage,users,personalSize,orgSize,domains,levels,rounds,samples,
    timeoutMs,maintenanceMs,revokeAtEnd,soakSeconds,soakIntervalMs,targets,...(soakSeconds?{slotTiming:"dispatch-v1"}:{}),startedAt:new Date().toISOString()});

  async function control(op,domain,user,index=0) {
    const size=sizeOf(domain);
    const activity=index>0 ? [] : undefined;
    const started=clock();
    const result=await timed(span(activity),{op,phase:op,user,index,size,domain},started,maintenanceMs,signal);
    const errors=faults(op,result,size);
    for(const err of errors) violations.add(err);
    await record({phase:op,domain,user,index,ms:round(result.ms),errors,
      ...(activity?{startMs:round(started-began),activity:activity.slice()}:{}),
      ...(op==="verify" && !errors.length?{count:size,
        ...(Number.isSafeInteger(result.value.bytes) && result.value.bytes>=0?{bytes:result.value.bytes}:{})}:{})});
    return activity;
  }
  async function measure(domain,phase,level,n,cycle) {
    const size=sizeOf(domain),firstIndex=next[domain],rows=[];
    const counts={};
    const started=clock();
    for(let i=0;i<n && !failed();i+=level) {
      const at=phase==="soak"?started:clock();
      const calls=Array.from({length:level},()=>{
        const index=next[domain]++;
        return defer().then(async()=>{
          const dispatchMs=clock()-at;
          const activity=phase==="soak"?[]:undefined;
          const row=await timed(span(activity),{op:"query",phase,user:index%users,index,domain,size},at,timeoutMs,signal);
          return {...row,dispatchMs,activity};
        });
      });
      for(const row of await Promise.all(calls)) {
        const errors=faults("query",row,size);
        for(const err of errors) {
          counts[err]=(counts[err]??0)+1;
          violations.add(err);
        }
        rows.push({...row,errors});
      }
    }
    const elapsed=clock()-started, times=rows.map(r=>r.ms);
    queries+=rows.length;
    if(phase==="hot") hot+=rows.length;
    if(phase==="recovery") recovery+=rows.length;
    const confirmedCold=rows.filter(r=>r.value?.cold===true).length;
    if(phase==="first") cold+=confirmedCold;
    const p95=percentile(times,.95);
    const limit=phase==="first"?null:targetMs(domain,level);
    if(limit!==null && p95>limit) {
      counts.p95=1;
      violations.add("p95");
    }
    const activity=phase==="soak"?rows.map(r=>r.activity.slice()):undefined;
    const extra=activity?{startMs:round(started-began),activity}:{};
    for(const key of ["serviceMs","cpuMs"]) {
      const values=rows.map(r=>r.value?.[key]);
      if(values.every(validTime)) extra[key]={sum:round(values.reduce((a,b)=>a+b,0)),p95:round(percentile(values,.95))};
    }
    for(const key of ["coldRooms","recoveredRooms","restoreSteps"]){
      const counts=rows.map(r=>r.value?.[key]);
      if(counts.every(n=>Number.isSafeInteger(n) && n>=0))extra[key]=counts.reduce((sum,n)=>sum+n,0);
    }
    // Store aligned, bounded duration arrays. Do not subtract two P95s
    // or compare time origins from separate machines. Never log headers.
    if(phase!=="soak" && rows.every(r=>validTime(r.value?.objectMs))){
      extra.timing={dispatchMs:rows.map(r=>round(r.dispatchMs))};
      for(const key of ["finishMs","headersMs","frameMs","routerMs","objectMs","serviceMs"]){
        const values=rows.map(r=>r.value?.[key]);
        if(values.every(validTime))extra.timing[key]=values.map(round);
      }
    }
    if(phase!=="soak" && domain==="personal")for(const key of ["requestedRows","vectorScans"]){
      const values=rows.map(r=>r.value?.[key]);
      if(values.every(v=>Number.isSafeInteger(v) && v>=0))extra[key]=values;
    }
    if(extra.serviceMs) {
      // Includes client and router, RPC, transport and time in the DO queue.
      // Inside Workers the service clock may stay fixed during CPU work.
      const outside=rows.map(r=>r.ms-r.value.serviceMs);
      extra.outsideP95=round(percentile(outside,.95));
    }
    await record({phase,domain,cycle,level,firstIndex,n:rows.length,planned:n,confirmedCold,
      p50:round(percentile(times,.5)),p95:round(p95),p99:round(percentile(times,.99)),max:round(Math.max(...times)),
      targetMs:limit,ms:round(elapsed),qps:round(1000*rows.length/Math.max(.001,elapsed)),
      failed:rows.filter(r=>r.errors.length).length,counts,...extra,
      samplesMs:times.map(round)});
    return activity;
  }

  for(const domain of domains) {
    for(let user=0;user<(domain==="personal"?users:1) && !failed();user++) await control("verify",domain,user);
    if(failed()) break;
  }
  for(const domain of domains) {
    if(failed()) break;
    // Inventory may already have opened the object. Only the adapter knows
    // whether a real eviction or cold process start took place.
    await measure(domain,"first",1,domain==="personal"?users:1,0);
    if(!failed() && !revokeAtEnd) await control("revoke",domain,0);
  }
  matrix: for(const level of levels) for(let cycle=1;cycle<=rounds;cycle++) for(const domain of domains) {
    if(failed()) break matrix;
    await measure(domain,"hot",level,samples,cycle);
  }
  // Observe the return to normal load immediately after both stress
  // streams. No extra warmup, retries or waiting for the queue to drain.
  if(levels.includes(50)) for(const domain of domains) {
    if(failed()) break;
    await measure(domain,"recovery",10,100,1);
  }
  if(revokeAtEnd) for(const domain of domains) {
    if(!failed()) await control("revoke",domain,0);
  }
  if(soakSeconds && !failed()) {
    soakStart=clock();
    const duration=1000*soakSeconds,interval=soakIntervalMs;
    const waitUntil=async when=>{
      while(!failed() && clock()<when) {
        try { await sleep(Math.ceil(when-clock()),undefined,{signal}); }
        catch { violations.add("aborted"); }
      }
    };
    // Equal-rate batches with a common schedule, not a delay after work.
    // A missed slot is a failure, never replaced with an idle catch-up.
    while(ticks*interval<duration && !failed()) {
      const scheduled=soakStart+ticks*interval;
      await waitUntil(scheduled);
      if(clock()-scheduled>=interval) violations.add("schedule");
      if(failed()) break;
      const cycle=++ticks,user=(cycle-1)%users;
      const rebuild=(cycle-1)%Math.ceil(3600000/interval)===0;
      for(const domain of domains) {
        if(failed()) break;
        const level=levels.at(-1);
        const [reads,write]=await Promise.all([
          measure(domain,"soak",level,level,cycle),
          control(rebuild?"rebuild":"write",domain,user,cycle),
        ]);
        if(!failed() && !reads.some(([a,b])=>Math.max(a,write[0])<Math.min(b,write[1])))
          violations.add("no-overlap");
        if(!failed()) await control("revoke",domain,user,cycle);
      }
      if(clock()-scheduled>interval) violations.add("schedule");
      await record({phase:"heartbeat",cycle,soakMs:round(clock()-soakStart),
        workMs:round(clock()-scheduled),ok:!failed()});
    }
    if(!failed()) await waitUntil(soakStart+duration);
    if(clock()-soakStart<duration || ticks!==Math.ceil(duration/interval)) violations.add("short-soak");
  }
  if(signal?.aborted) violations.add("aborted");
  const soakMs=soakStart===undefined?0:clock()-soakStart;
  const fullMatrix=!failed() && stage==="full" && domains.length===2 &&
    hot===2*STAGES.full.levels.length*STAGES.full.rounds*STAGES.full.samples && recovery===200;
  const summary={phase:"end",stage,ok:!failed(),queries,hot,cold,ticks,soakMs:round(soakMs),
    fullMatrix,
    complete24h:fullMatrix && soakSeconds===86400 && soakMs>=86400000,
    violations:[...violations]};
  await record(summary);
  return summary;
}

// Optional staged entry point. Preparation runs only after the preceding
// measured stage has succeeded, so a smoke failure cannot start full seeding.
export async function runLadder({prepare,through="pilot",...opts}) {
  assert.ok(Object.hasOwn(STAGES,through));
  for(const [stage,spec] of Object.entries(STAGES)) {
    const call=await prepare({stage,...spec});
    const result=await runLoad({...opts,...spec,stage,call,soakSeconds:stage===through?opts.soakSeconds:0});
    if(!result.ok || stage===through) return result;
  }
}
