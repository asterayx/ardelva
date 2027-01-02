// Diagnostic preload, never used in release builds or baseline measurements.
// Instrument synchronous SQLite calls only in the benchmark child.
import { DatabaseSync,StatementSync } from "node:sqlite";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { readFileSync } from "node:fs";
if(!process.send) throw Error("Run with PROFILE_SQL=1 through compare.mjs");
const loop=monitorEventLoopDelay({resolution:5});
loop.enable();
const io=()=>Number(readFileSync("/proc/self/io","utf8").match(/^write_bytes: (\d+)/m)?.[1]);
let start,bytes,stats;
process.on("message",message=>{
  if(message==="start"){
    start=performance.now();
    bytes=io();
    stats={};
    loop.reset();
    process.send("ok");
  } else {
    const elapsed=performance.now()-start;
    process.send({elapsed,wal:process.env.BENCH_WAL_NORMAL==="1"?"normal":"full",writeBytes:io()-bytes,loopMax:loop.max/1e6,sql:stats});
    stats=null;
  }
});
function wrap(target,method) {
  const fn=target[method];
  target[method]=function(...args) {
    // Counterfactual only for disposable benchmark databases. Never set
    // synchronous=NORMAL on user data; it changes power-loss durability.
    if(method==="exec" && process.env.BENCH_WAL_NORMAL==="1" &&
       process.env.DATA_DIR?.includes("/ardelva-bench-") && typeof args[0]==="string" &&
       args[0].startsWith("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;"))
      args[0]=args[0].replace("synchronous=FULL","synchronous=NORMAL");
    if(!stats) return fn.apply(this,args);
    const text=target===DatabaseSync.prototype?args[0]:this.sourceSQL;
    const key=method==="prepare"?method:method+" "+(text.trim().split(/\s+/,1)[0]||"?").toUpperCase().slice(0,12);
    const row=stats[key]??={count:0,ms:0};
    row.count++;
    const t=performance.now();
    try{return fn.apply(this,args);}
    finally{row.ms+=performance.now()-t;}
  };
}
for(const method of ["prepare","exec"]) wrap(DatabaseSync.prototype,method);
for(const method of ["get","all","run"]) wrap(StatementSync.prototype,method);
