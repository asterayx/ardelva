// Linux, Node 24, launched from repository root. Large local single-domain
// diagnostic only. Separate temporary SQLite directories, no real accounts.
import {createRequire} from "node:module";
import {pathToFileURL} from "node:url";
import {resolve,join} from "node:path";
import {mkdtempSync,statfsSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
const root=pathToFileURL(resolve("server/package.json"));
const {Miniflare,convertV4MiniflareOptions}=createRequire(root)("miniflare");
const {modules}=await import(new URL("./test/mrag-scale/bundle.mjs",root));
const {runLoad,STAGES}=await import(new URL("./test/mrag-scale/load.mjs",root));
const stage="full",domain="personal",{personalSize:size,users}=STAGES.full;
const snapshot=process.argv.includes("--snapshot");
const stageIndex=process.argv.includes("--stage-index");
if(stageIndex)assert.ok(snapshot && process.argv.includes("--counts"));
const started=performance.now(),run=crypto.randomUUID();
const log=data=>console.log(JSON.stringify(data));
const elapsed=()=>Math.round(performance.now()-started);
const instances=[],dirs=[],locations=[tmpdir(),tmpdir(),tmpdir(),"/dev/shm"];
const group=k=>readFileSync("/sys/fs/cgroup/memory."+k,"utf8");
const free=dir=>{const s=statfsSync(dir);return s.bsize*s.bavail;};
function resource() {
  // Include tmpfs, dirty and in-flight disk writes. Track both file LRUs
  // separately, since this diagnostic reads more than the machine's RAM.
  const stats=Object.fromEntries(group("stat").trim().split("\n").map(row=>row.split(" ").map((v,i)=>i?Number(v):v)));
  const current=Number(group("current"));
  const {file,shmem,file_dirty,file_writeback,active_file,inactive_file}=stats;
  const working=current-Math.max(0,file-shmem-file_dirty-file_writeback);
  const memory={current,working,active_file,inactive_file,shmem,file_dirty,file_writeback};
  const disk=free(tmpdir()),shm=free("/dev/shm");
  if(!(working<12*1024**3 && disk>2e9 && shm>1e9)){
    log({interrupted:"resources",memory,disk,shm,ms:elapsed()});
    throw Error("scratch or memory headroom reached");
  }
  assert.ok(elapsed()<1800000,"preparation time exhausted");
  return {disk,shm,memory,ms:elapsed()};
}
const initial=resource();
assert.ok(initial.disk>=19e9 && initial.shm>=7e9 && Number(group("max"))>=16*1024**3);
assert.equal(users,50);
log({initial,users,size,stageIndex,indexedCounts:snapshot && process.argv.includes("--counts"),...(snapshot?{snapshot}:{} )});
let outbound=0;
const objects=Array.from({length:users},(_,user)=>({domain,size,user}));
async function call({signal,...input}){
  const {user,op}=input;
  assert.equal(input.domain,domain);
  const mf=instances[user%4];
  for(let i=0;i<60;i++){
    if(op==="seed" && i%5===0)resource();
    const res=await mf.dispatchFetch("https://synthetic/run",{method:"POST",signal,body:JSON.stringify({stage,...input})});
    assert.equal(res.status,200);
    const result=await res.json();
    if(op!=="seed" || result.done===true)return result;
  }
  throw Error("incomplete seeding");
}
try{
  const code=await modules();
  for(const dir of locations){
    const path=mkdtempSync(join(dir,"mrag-synthetic-"));
    dirs.push(path);
    const mf=new Miniflare(convertV4MiniflareOptions({
      name:"personal",modules:code,cf:false,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
      durableObjects:{STORES:{className:"BenchStore",useSQLite:true},SHARDS:{className:"RetrievalShard",useSQLite:true}},
      resourcePersistencePath:path,bindings:{RUN:run,ALLOW_FULL:"on",...(snapshot?{LOCAL_SNAPSHOT:"on",LOCAL_COUNTS:process.argv.includes("--counts")?"on":"off"}:{})},
      outboundService:()=>{outbound++;return new Response(null,{status:403});},
    }));
    instances.push(mf);
    await mf.ready;
  }
  for(let i=0;i<users;i+=4){
    const batch=objects.slice(i,i+4);
    const rows=await Promise.allSettled(batch.map(o=>call({...o,op:"seed",signal:AbortSignal.timeout(180000)})));
    for(const r of rows){
      if(r.status==="rejected")throw r.reason;
      assert.equal(r.value.cursor,size);
    }
    if(stageIndex){
      // Stage the derivative while the source pages are available. No query
      // is dispatched. Evict before inventory and first-query measurement.
      const start=elapsed();
      const made=await Promise.allSettled(batch.map(o=>call({...o,op:"prepare",signal:AbortSignal.timeout(30000)})));
      for(const r of made) {
        if(r.status==="rejected")throw r.reason;
        assert.ok(r.value.checkpoint && r.value.done);
      }
      await Promise.all(batch.map(o=>instances[o.user%4].unsafeEvictDurableObject("personal","BenchStore",
        {name:JSON.stringify([run,stage,domain,o.user])})));
      log({prepared:batch.length,ms:elapsed()-start});
    }
    log({seed:i+batch.length,...resource()});
  }
  const counts=await Promise.all(instances.map(async m=>(await m.listDurableObjectIds("BenchStore","personal")).length));
  assert.deepEqual(counts,[13,13,12,12]);
  log({counts,...resource()});
  const result=await runLoad({stage,domains:[domain],call,revokeAtEnd:true,maintenanceMs:600000,
    emit:row=>{log({measure:row,...(row.samplesMs?{resource:resource()}:{})});}});
  assert.ok(!result.fullMatrix && !result.complete24h);
  if(!result.ok)process.exitCode=1;
}finally{
  try{
    const results=await Promise.allSettled(objects.filter(o=>instances[o.user%4]).map(o=>
      call({...o,op:"clear",signal:AbortSignal.timeout(30000)})));
    const cleared=results.filter(r=>r.status==="fulfilled" && r.value.ok).length;
    log({cleared,expected:results.length,outbound,ms:elapsed()});
    assert.ok(cleared===results.length && !outbound);
  }finally{
    await Promise.allSettled(instances.map(m=>m.dispose()));
    for(const dir of dirs)rmSync(dir,{recursive:true,force:true});
  }
}
