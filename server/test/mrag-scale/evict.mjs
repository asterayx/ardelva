// Explicit local eviction, no provider calls or application storage.
import assert from "node:assert/strict";
import {Miniflare,convertV4MiniflareOptions} from "miniflare";
import {modules} from "./bundle.mjs";
const pilot=process.argv.includes("--pilot");
const name="isolated",run=crypto.randomUUID(),stage=pilot?"pilot":"smoke",domain="org",size=pilot?50000:5000;
const before=process.argv.includes("--before");
let outbound=0;
const mf=new Miniflare(convertV4MiniflareOptions({
  name,modules:await modules(),cf:false,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{STORES:{className:"BenchStore",useSQLite:true},SHARDS:{className:"RetrievalShard",useSQLite:true}},
  bindings:{RUN:run,ALLOW_FULL:"off",RECOVER:before?"off":"on"},
  outboundService:()=>{outbound++;return new Response(null,{status:403});},
}));
const log=row=>console.log(JSON.stringify(row));
async function call(op,index=0){
  const res=await mf.dispatchFetch("https://synthetic/run",{method:"POST",
    body:JSON.stringify({stage,domain,user:0,size,op,index})});
  assert.equal(res.status,200);
  return res.json();
}
async function batch(op){
  for(let i=0;i<=size/1000;i++){
    const value=await call(op);
    if(value.done===true)return value;
  }
  throw Error("incomplete "+op);
}
try{
  await mf.ready;
  const stores=await mf.getDurableObjectNamespace("STORES",name);
  const key=JSON.stringify([run,stage,domain,0]),owner=stores.idFromName(key).toString();
  await batch("seed");
  await batch("prepare");
  assert.equal((await call("verify")).count,size);
  for (const [rooms,reset] of [[0,false],[1,false],[10,true],[0,false]]){
    if(reset)await mf.unsafeEvictDurableObject(name,"BenchStore",{name:key});
    for(let i=0;i<rooms;i++)await mf.unsafeEvictDurableObject(name,"RetrievalShard",{name:JSON.stringify(["mrag-v1",owner,"r"+i])});
    const start=performance.now(),res=await call("query");
    const ms=performance.now()-start;
    log({stage,size,rooms,reset,ms,...res});
    assert.ok(ms<4000);
    assert.equal(res.found,true);
    assert.equal(res.forbidden,false);
    assert.equal(res.partial,before && rooms>0);
    if(before && rooms)await batch("prepare");
    if(!before){
      assert.equal(res.recoveredRooms,rooms);
      assert.equal(res.restoreSteps,rooms*(pilot?20:2));
    }
  }
  const probe=await batch("revoke");
  log({probe});
  assert.ok(probe.before && probe.restored && probe.denied && !probe.forbidden);
}finally{
  try{const cleared=await call("clear"); log({cleared:cleared.ok,outbound});assert.ok(cleared.ok && !outbound);}
  finally{await mf.dispose();}
}
