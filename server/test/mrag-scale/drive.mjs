import {runLoad,STAGES} from "./load.mjs";
import assert from "node:assert/strict";

// The transport cannot choose object names or origins. Delete the staged
// synthetic data after every run, including after a failed performance gate.
export async function drive(send,through="smoke",log=console.log,soakSeconds=0) {
  assert.ok(Object.hasOwn(STAGES,through));
  const abi=await send({op:"abi"},AbortSignal.timeout(10000));
  log("abi",{ok:abi.ok===true,denseRows:abi.denseRows});
  assert.deepEqual(abi,{ok:true,denseRows:512});
  for(const [stage,spec] of Object.entries(STAGES)){
    const objects=Array.from({length:spec.users},(_,user)=>({domain:"personal",user,size:spec.personalSize}));
    objects.push({domain:"org",user:0,size:spec.orgSize});
    const call=async({signal,...args})=>{
      for(let i=0;i<3000;i++){
        signal?.throwIfAborted();
        const res=await send({stage,...args},signal);
        if(res.done!==false || !["revoke","seed","prepare","write","rebuild"].includes(args.op))return res;
      }
      throw Error("no progress");
    };
    const batch=async(op,items)=>{
      for(let i=0;i<items.length;i+=5){
        const results=await Promise.allSettled(items.slice(i,i+5).map(async item=>{
          const value=await call({...item,op,signal:AbortSignal.timeout(600000)});
          assert.equal(value.done,true);
        }));
        const error=results.find(r=>r.status==="rejected");
        if(error)throw error.reason;
      }
    };
    const started=performance.now();
    try{
      await batch("seed",objects);
      await batch("prepare",objects.filter(o=>o.domain==="org"));
      log("prepare",{stage,ms:Math.round(performance.now()-started)});
      const report=await runLoad({stage,call,revokeAtEnd:true,maintenanceMs:3600000,
        soakSeconds:stage===through?soakSeconds:0,emit:row=>log("measure",row)});
      if(!report.ok || stage===through)return report;
    }finally{
      const clean=await Promise.allSettled(objects.map(item=>call({...item,op:"clear",signal:AbortSignal.timeout(30000)})));
      const removed=clean.filter(v=>v.status==="fulfilled" && v.value.ok===true).length;
      log("cleanup",{stage,expected:objects.length,removed});
      assert.equal(removed,objects.length);
    }
  }
}
