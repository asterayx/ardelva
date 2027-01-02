import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";

// One bounded queue per host. Each search runs on all partitions in parallel.
// Keep waiting jobs here, not in unbounded worker mailboxes, so cancellation
// immediately frees the slot and expired work never starts a rebuild.
export function vectorSearch(bytes, count=Math.max(1,Math.min(3,availableParallelism()))) {
  const threads=new Set(), jobs=new Map(), oversized=new Set();
  let active, idle, stopping, closed=false, sequence=0;
  function finish(job,result){
    if(jobs.get(job.key)!==job)return;
    jobs.delete(job.key);
    clearTimeout(job.timer);
    if(!result)Atomics.store(job.message.cancel,0,1);
    for(const listener of job.listeners)listener(result);
    job.listeners.clear();
  }
  function stop(){
    if(stopping)return stopping;
    clearTimeout(idle);
    clearTimeout(active?.watchdog);
    active=undefined;
    const previous=[...threads];
    threads.clear();
    for(const job of jobs.values())finish(job,null);
    stopping=Promise.allSettled(previous.map(thread=>thread.terminate())).finally(()=>{stopping=undefined;});
    return stopping;
  }
  function receive({id,result}){
    const job=active?.batch.find(item=>item.message.id===id);
    if(!job || job.message.id!==id)return;
    job.parts.push(result);
    if(job.parts.length<count)return;
    if(--active.remaining===0){
      clearTimeout(active.watchdog);
      active=undefined;
    }
    if(job.parts.some(p=>p?.oversize)){
      if(!oversized.has(job.message.index))console.warn("Vector partition over budget; using partial retrieval");
      // A single oversized partition makes the entire index unusable.
      // Drop all its shards and remember only a bounded negative entry.
      const index=job.message.index;
      if(oversized.size>=32)oversized.delete(oversized.values().next().value);
      oversized.add(index);
      try { for(const thread of threads)thread.postMessage({drop:index}); }catch{stop();return;}
      for(const other of jobs.values())if(other.message.index===index)finish(other,null);
    }else if(job.parts.includes(null)){
      finish(job,null);
    }else{
      const hits=job.parts.flatMap(p=>p.hits)
        .sort((a,b)=>b.score-a.score || a.rowid-b.rowid).slice(0,36);
      finish(job,{hits,exact:job.parts.every(p=>p.exact)});
    }
    dispatch();
  }
  function start(){
    for(let shard=0;shard<count;shard++){
      const thread=new Worker(new URL("./vector-worker.mjs",import.meta.url),{
        workerData:{bytes:bytes/count,count,shard},env:{},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:192},
      });
      threads.add(thread);
      thread.on("message",message=>{if(threads.has(thread))receive(message);});
      const failed=()=>{if(threads.has(thread))stop();};
      thread.on("error",failed);
      thread.on("exit",failed);
    }
  }
  function dispatch(){
    if(active || closed || stopping)return;
    clearTimeout(idle);
    const batch=[];
    const now=Date.now();
    for(const job of jobs.values()){
      if(now>=job.message.deadline){finish(job,null);continue;}
      // Keep FIFO ordering and isolate rooms and denied IDs. One scan
      // answers up to eight independent queries over the identical scope.
      if(batch.length && batch[0].scope!==job.scope)break;
      batch.push(job);
      if(batch.length===8)break;
    }
    if(!batch.length){
      if(threads.size)idle=setTimeout(stop,120000).unref();
      return;
    }
    active={batch,remaining:batch.length};
    try {
      if(!threads.size)start();
      // Only an unresponsive partition warrants retiring the pool. Normal
      // expiry and abort set the flag; workers still acknowledge the message.
      active.watchdog=setTimeout(stop,16000).unref();
      const message=batch.length===1 ? batch[0].message : {batch:batch.map(j=>j.message)};
      for(const thread of threads)thread.postMessage(message);
    }catch{stop();}
  }
  return {
    async search(file,{query,rooms,denied,signature,stamp,source,signal}){
      while(stopping)await stopping;
      signal.throwIfAborted();
      if(closed || !bytes || !query.length || query.length>8192)return null;
      const index=JSON.stringify([file,stamp,signature,query.length]);
      if(oversized.has(index))return null;
      const scope=JSON.stringify([index,rooms,denied]);
      if(scope.length>1024*1024)return null;
      const key=createHash("sha256").update(scope).update(query).digest("hex");
      let job=jobs.get(key);
      if(!job){
        if(jobs.size>=256)return null;
        const cancel=new Int32Array(new SharedArrayBuffer(4));
        const message={id:++sequence,index,file,rooms,denied,query,stamp,signature,source,cancel,deadline:Date.now()+11000};
        job={key,scope,message,listeners:new Set(),parts:[]};
        job.timer=setTimeout(()=>finish(job,null),12000).unref();
        jobs.set(key,job);
      }
      return new Promise((resolve,reject)=>{
        const done=result=>{
          signal.removeEventListener("abort",abort);
          resolve(result);
        };
        const abort=()=>{
          job.listeners.delete(done);
          if(!job.listeners.size)finish(job,null);
          reject(signal.reason);
        };
        job.listeners.add(done);
        signal.addEventListener("abort",abort,{once:true});
        dispatch();
      });
    },
    async close(){closed=true;await stop();}
  };
}
