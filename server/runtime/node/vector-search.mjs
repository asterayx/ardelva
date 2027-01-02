import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";

// Shard by SQLite rowid. A fixed number of workers and a single total budget
// per installation, never one copy of the corpus per user or per thread.
export function vectorSearch(bytes, count=Math.max(1,Math.min(3,availableParallelism()-1))) {
  const threads=new Set(), jobs=new Map();
  let idle,closed=false;
  function finish(id,result){
    const job=jobs.get(id);
    if(!job)return;
    jobs.delete(id);
    clearTimeout(job.timer);
    for(const listener of job.listeners)listener(result);
    if(!jobs.size && threads.size)idle=setTimeout(stop,120000).unref();
  }
  function stop(){
    clearTimeout(idle);
    const previous=[...threads];
    threads.clear();
    for(const id of jobs.keys())finish(id,null);
    return Promise.all(previous.map(thread=>thread.terminate()));
  }
  function start(){
    for(let shard=0;shard<count;shard++){
      const thread=new Worker(new URL("./vector-worker.mjs",import.meta.url),{
        workerData:{bytes:bytes/count,count,shard},env:{},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:192},
      });
      threads.add(thread);
      thread.on("message",({id,result})=>{
        const job=jobs.get(id);
        if(!threads.has(thread) || !job)return;
        job.parts.push(result);
        if(job.parts.length<count)return;
        // Never treat a subset of successful partitions as complete.
        if(job.parts.includes(null))return finish(id,null);
        const hits=job.parts.flatMap(p=>p.hits)
          .sort((a,b)=>b.score-a.score || a.rowid-b.rowid).slice(0,36);
        finish(id,{hits,exact:job.parts.every(p=>p.exact)});
      });
      const failed=()=>{if(threads.has(thread))stop();};
      thread.on("error",failed);
      thread.on("exit",failed);
    }
  }
  return {
    async search(file,{query,rooms,denied,signature,stamp,source,signal}){
      signal.throwIfAborted();
      if(closed || !bytes || !query.length || query.length>8192)return null;
      // Only identical in-flight work is shared. Each caller independently
      // rechecks generation and authorizes the references returned by the Org.
      const scope=JSON.stringify([file,rooms,denied,signature,stamp]);
      if(scope.length>1024*1024)return null;
      const id=createHash("sha256").update(scope).update(query).digest("hex");
      let job=jobs.get(id);
      if(!job){
        if(jobs.size>=256)throw Error("Vector queue full");
        clearTimeout(idle);
        const cancel=new Int32Array(new SharedArrayBuffer(4));
        try {
          if(!threads.size)start();
          const msg={id,file,rooms,denied,query,stamp,signature,source,cancel,deadline:Date.now()+11000};
          for(const thread of threads)thread.postMessage(msg);
        } catch {
          await stop();
          return null;
        }
        job={listeners:new Set(),parts:[],cancel,timer:setTimeout(stop,12000)};
        jobs.set(id,job);
      }
      return new Promise((resolve,reject)=>{
        const done=result=>{
          signal.removeEventListener("abort",abort);
          resolve(result);
        };
        const abort=()=>{
          job.listeners.delete(done);
          if(!job.listeners.size)Atomics.store(job.cancel,0,1);
          reject(signal.reason);
        };
        job.listeners.add(done);
        signal.addEventListener("abort",abort,{once:true});
      });
    },
    async close(){closed=true;await stop();}
  };
}
