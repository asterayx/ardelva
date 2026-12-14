// Diagnostics only. A control cannot grant passage to any load stage.
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
import {setImmediate as defer} from "node:timers/promises";

export async function ready(release,request=fetch,pause=sleep){
  assert.match(release,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  let consecutive=0;
  for(let i=0;i<8;i++){
    await pause(5000);
    const response=await request("https://demo.ardelva.com/api/mrag-scale",{
      method:"HEAD",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(4000),
      headers:{"x-scale-release":release,"User-Agent":"Ardelva-Demo-Verification/1"},
    });
    if(response.status!==204 && response.status!==404)throw Error("unexpected deployment status");
    consecutive=response.status===204?consecutive+1:0;
    if(consecutive===3)return i+1;
  }
  throw Error("release did not stabilize");
}

// Use the same client, TLS sessions, ticket checks and private Worker after
// cleanup. No object reads and no additional query to an application store.
export async function pathSample(send,users,level,n){
  assert.ok([1,10,20,50].includes(level) && [1,10,50].includes(users) && level<=users);
  assert.ok([10,100].includes(n) && n%level===0);
  const samplesMs=[];
  for(let start=0;start<n;start+=level){
    const at=performance.now();
    const batch=Array.from({length:level},async (_,k)=>{
      const index=start+k;
      await defer();
      const out=await send({op:"path",user:index%users,index,phase:"path",domain:"personal"},AbortSignal.timeout(4000));
      assert.deepEqual(out,{path:true,pad:".".repeat(112)});
      return Math.round((performance.now()-at)*1000)/1000;
    });
    const rows=await Promise.allSettled(batch);
    if(rows.some(r=>r.status!=="fulfilled"))throw Error("path interrupted");
    samplesMs.push(...rows.map(r=>r.value));
  }
  return {op:"path",level,users,n,samplesMs,p95:samplesMs.toSorted((a,b)=>a-b)[Math.ceil(.95*n)-1]};
}
