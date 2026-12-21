// Compare two immutable runs with identical code and one opt-in setting.
// Independent Miniflare workerd process per arm. No public adapter or model.
import assert from "node:assert/strict";
import {Miniflare,convertV4MiniflareOptions} from "miniflare";
import {modules} from "./bundle.mjs";
const size=Number(process.argv[2]??1000);
const stage=new Map([[1000,"isolation"],[10000,"pilot"],[50000,"full"]]).get(size);
assert.ok(stage);
const name="personal";
for(const snapshot of ["off","on"]){
  let outbound=0;
  const run=crypto.randomUUID(),user=0,domain="personal";
  const key=JSON.stringify([run,stage,domain,user]);
  const mf=new Miniflare(convertV4MiniflareOptions({
    name,cf:false,modules:await modules(),compatibilityDate:"2026-11-01",
    compatibilityFlags:["nodejs_compat"],bindings:{RUN:run,ALLOW_FULL:"on",LOCAL_SNAPSHOT:snapshot,LOCAL_COUNTS:process.argv.includes("--counts")?"on":"off"},
    durableObjects:{STORES:{className:"BenchStore",useSQLite:true},SHARDS:{className:"RetrievalShard",useSQLite:true}},
    outboundService:()=>{outbound++;return new Response(null,{status:403});},
  }));
  const emit=row=>console.log(JSON.stringify({snapshot,size,indexedCounts:snapshot==="on" && process.argv.includes("--counts"),...row}));
  async function post(op,index=0){
    const response=await mf.dispatchFetch("https://synthetic/run",{method:"POST",
      body:JSON.stringify({op,domain,user,stage,index,size})});
    assert.equal(response.status,200);
    return response.json();
  }
  const restart=()=>mf.unsafeEvictDurableObject(name,"BenchStore",{name:key});
  async function measure(label,index,expectedScans){
    const at=performance.now(),q=await post("query",index);
    const ms=performance.now()-at;
    emit({label,index,ms,...q});
    assert.ok(q.found && !q.forbidden && !q.partial);
    assert.equal(q.vectorScans,expectedScans);
    assert.equal(q.cold,label!=="first" && label!=="hot");
  }
  try{
    await mf.ready;
    for(let i=0;i<Math.ceil(size/1000);i++){
      const step=await post("seed");
      assert.equal(step.cursor,(i+1)*1000);
    }
    const before=await post("verify");
    assert.ok(before.ok && before.count===size);
    await measure("first",0,1);
    const after=await post("verify");
    emit({label:"storage",before:before.bytes,after:after.bytes});
    await measure("hot",1,0);
    await restart();
    await measure("cold",2,snapshot==="on"?0:1);
    const change=await post("write",1);
    assert.equal(change.ok,true);
    await restart();
    await measure("coldAfterWrite",3,1);
    const revoke=await post("revoke");
    assert.ok(revoke.before && revoke.denied && revoke.restored && !revoke.forbidden);
    await restart();
    await measure("coldAfterRevoke",4,1);
    const rebuild=await post("rebuild");
    assert.ok(rebuild.ok && rebuild.vectorScans>0);
    emit({label:"rebuild",...rebuild});
    await restart();
    await measure("coldAfterRebuild",5,snapshot==="on"?0:1);
  }finally{
    try{
      const cleared=await post("clear");
      emit({cleared:cleared.ok,outbound});
      assert.ok(cleared.ok && !outbound);
    }finally{await mf.dispose();}
  }
}
