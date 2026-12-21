// Run in server with Node 24. Local workerd only, no CF credentials or model traffic.
// Bound the rehearsal to two scheduled maintenance slots; never a 24h certificate.
import {createRequire} from "node:module";
import {resolve} from "node:path";
import assert from "node:assert/strict";

const require=createRequire(resolve("package.json"));
const {Miniflare,convertV4MiniflareOptions}=require("miniflare");
const {modules}=await import(resolve("test/mrag-scale/bundle.mjs"));
const {drive}=await import(resolve("test/mrag-scale/drive.mjs"));
const {inspect}=await import(resolve("test/mrag-scale/hosted-report.mjs"));
const stage=process.argv[2]??"smoke";
const snapshot=process.argv.includes("--snapshot");
assert.ok(["smoke","isolation"].includes(stage));
let outbound=0;
const mf=new Miniflare(convertV4MiniflareOptions({
  modules:await modules(),cf:false,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{STORES:{className:"BenchStore",useSQLite:true},SHARDS:{className:"RetrievalShard",useSQLite:true}},
  bindings:{RUN:crypto.randomUUID(),ALLOW_FULL:"off",LOCAL_SNAPSHOT:snapshot?"on":"off",LOCAL_COUNTS:"on"},
  outboundService:()=>{outbound++;return new Response(null,{status:403});},
}));
const events=[];
const trace=[];
let cycle=0;
const log=(event,data)=>{
  events.push({event,data});
  process.stdout.write(JSON.stringify({event,data})+"\n");
  if(data.phase==="heartbeat")cycle=data.cycle;
};
const at=performance.now();
const elapsed=()=>Math.round(1000*(performance.now()-at))/1000;
try {
  await mf.ready;
  const result=await drive(async (body,signal)=>{
    const start=elapsed();
    let status=0,vectorScans;
    try{
      const res=await mf.dispatchFetch("https://synthetic/run",{method:"POST",body:JSON.stringify(body),signal});
      status=res.status;
      if(!res.ok){await res.body?.cancel();throw Error("store failed");}
      const value=await res.json();
      vectorScans=value.vectorScans;
      return value;
    } finally {
      if(body.phase==="soak"||["write","rebuild"].includes(body.op)){
        trace.push({cycle:cycle+1,domain:body.domain,op:body.op,start,end:elapsed(),status,vectorScans});
      }
    }
  },stage,log,120);
  const report=inspect(events,{through:stage});
  assert.equal(report.ok,result.ok);
  assert.equal(report.complete24h,false);
  if(!report.ok)process.exitCode=1;
  else {
    const n=stage==="smoke"?1:50;
    for(const cycle of [1,2])for(const domain of ["personal","org"]){
      const group=trace.filter(x=>x.cycle===cycle && x.domain===domain);
      assert.ok(group.every(x=>x.status===200));
      const queries=group.filter(x=>x.op==="query");
      const writes=group.filter(x=>x.op===(cycle===1?"rebuild":"write"));
      assert.equal(queries.length,n);
      assert.ok(writes.length>0 && queries.some(q=>writes.some(w=>q.start<w.end && w.start<q.end)));
      if(snapshot && cycle===1 && domain==="personal")assert.ok(writes.some(w=>w.vectorScans>0));
    }
  }
}finally{
  await mf.dispose();
  console.error(JSON.stringify({stage,snapshot,indexedCounts:true,outbound,trace}));
  assert.equal(outbound,0);
}
