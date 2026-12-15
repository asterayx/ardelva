// From the repository root, run with Node 24 and the server dependencies.
// Isolated single-domain diagnostic, never a hosted capacity certificate.
import assert from "node:assert/strict";
import {statfsSync} from "node:fs";
import {tmpdir} from "node:os";
import {createRequire} from "node:module";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
const root=pathToFileURL(resolve("server/package.json"));
const {Miniflare,convertV4MiniflareOptions}=createRequire(root)("miniflare");
const {modules}=await import(new URL("./test/mrag-scale/bundle.mjs",root));
const {runLoad,STAGES}=await import(new URL("./test/mrag-scale/load.mjs",root));
const stage="full",domain="org",size=STAGES.full.orgSize;
const run=crypto.randomUUID(),name="org-only";
const log=data=>console.log(JSON.stringify(data));
const started=performance.now();
const elapsed=()=>Math.round(performance.now()-started);
function budget() {
  const {bavail,bsize}=statfsSync(tmpdir());
  assert.ok(bavail*bsize>4e9,"retain 4GB temporary headroom");
  assert.ok(elapsed()<1800000,"maximum diagnostic duration reached");
  return bavail*bsize;
}
assert.ok(budget()>12e9,"reserve storage for the synthetic org");
let outbound=0;
const mf=new Miniflare(convertV4MiniflareOptions({
  name,modules:await modules(),cf:false,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{STORES:{className:"BenchStore",useSQLite:true},SHARDS:{className:"RetrievalShard",useSQLite:true}},
  bindings:{RUN:run,ALLOW_FULL:"on"},
  outboundService:()=>{outbound++;return new Response(null,{status:403});},
}));
async function call({signal,...params}) {
  const {op}=params;
  assert.equal(params.domain??domain,domain);
  for(let i=0;i<1000;i++){
    if(op!=="clear" && op!=="query")budget();
    const res=await mf.dispatchFetch("https://synthetic/run",{method:"POST",signal,
      body:JSON.stringify({domain,size,stage,user:0,index:0,...params})});
    assert.equal(res.status,200);
    const result=await res.json();
    if(result.done!==false || !["prepare","seed","revoke"].includes(op))return result;
    if(op==="seed" && result.cursor%100000===0)log({op,cursor:result.cursor,ms:elapsed()});
  }
  throw Error("control budget exhausted");
}
try{
  await mf.ready;
  for(const op of ["seed","prepare"]){
    const start=elapsed();
    assert.equal((await call({op})).done,true);
    log({op,ms:elapsed()-start});
  }
  const result=await runLoad({stage,domains:[domain],call,revokeAtEnd:true,maintenanceMs:600000,emit:row=>log({measure:row})});
  assert.ok(!result.fullMatrix && !result.complete24h);
  if(!result.ok)process.exitCode=1;
} finally {
  try{
    const cleared=(await call({op:"clear"})).ok;
    log({cleared,outbound,ms:elapsed()});
    assert.ok(cleared && !outbound);
  }finally{await mf.dispose();}
}
