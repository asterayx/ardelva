// Disposable, read-only indices per partition. No text, credentials or grants in
// the cache. SQLite remains authoritative, including across a rollback.
import kernel from "./vector-kernel.mjs";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

// Access order in the Map is LRU. Each partition charges full allocated
// blocks (including tail capacity), with an allowance for IDs and metadata.
const cache=new Map();
const {memory,dot8}=new WebAssembly.Instance(new WebAssembly.Module(kernel)).exports;
const queries=new Float64Array(memory.buffer,0,8192*8);
const scores=new Float64Array(memory.buffer,queries.byteLength,8);
const scratch=new Float32Array(memory.buffer,queries.byteLength+scores.byteLength,262144);
let used=0;
function drop(index){
  const entry=cache.get(index);
  if(entry){
    used-=entry.bytes;
    cache.delete(index);
  }
}
function cancelled(job){
  return Atomics.load(job.cancel,0)!==0 || Date.now()>job.deadline;
}
function build(job,reuse,jobs) {
  const {file,stamp,signature,query,source}=job;
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  try {
    db.exec("PRAGMA busy_timeout=3000; BEGIN");
    const epoch=db.prepare(`SELECT nonce||':'||version stamp FROM team_generation
      JOIN team_metadata_epoch USING(singleton) WHERE singleton=1`).get();
    if(epoch?.stamp!==stamp)return;
    const width=query.length;
    const chunkRows=Math.min(256,Math.floor(scratch.length/width));
    const chunks=[], rooms=new Map();
    const rowBytes=4*width+192;
    const maxRows=Math.min(250000,Math.floor(workerData.bytes/rowBytes));
    let n=0, bytes=0, block;
    for(const row of db.prepare(source).iterate(signature,workerData.count,workerData.shard)){
      const i=n%chunkRows;
      if(!i && jobs.every(cancelled))return;
      if(n>=maxRows)return {oversize:true};
      if(!i){
        const capacity=Math.min(chunkRows,maxRows-n);
        bytes+=capacity*rowBytes;
        while(cache.size && used+bytes>workerData.bytes)drop(cache.keys().next().value);
        // Reuse immutable blocks only after eviction, while this worker
        // has exclusive ownership. Invalid rows always have rowid zero.
        const previous=reuse?.[chunks.length]?.vectors;
        const vectors=previous?.length===capacity*width ? previous : new Float32Array(capacity*width);
        block={vectors,ids:[],rooms:[],rows:[]};
        chunks.push(block);
      }
      n++;
      if(!rooms.has(row.space))rooms.set(row.space,row.space);
      block.ids.push(row.id);
      block.rooms.push(rooms.get(row.space));
      if(row.vector?.byteLength!==width*4){
        block.rows.push(0);
        continue;
      }
      const blob=row.vector;
      const data=blob.byteOffset%4 ? Uint8Array.from(blob) : blob;
      block.vectors.set(new Float32Array(data.buffer,data.byteOffset,width),i*width);
      block.rows.push(row.rowid);
    }
    if(!jobs.every(cancelled))return {file,bytes,chunks};
  } finally { db.close(); }
}

// Min-heap with the worst retained hit first, including deterministic
// rowid ties. The coordinator orders the final union of all partitions.
function worse(a,b) {
  return a.score<b.score || (a.score===b.score && a.rowid>b.rowid);
}
function offer(state,rowid,score){
  const hits=state.hits;
  if(!Number.isFinite(score)){state.exact=false;return;}
  if(hits.length<36){
    let i=hits.length;
    const hit={score,rowid};
    while(i>0){
      const parent=(i-1)>>1;
      if(!worse(hit,hits[parent]))break;
      hits[i]=hits[parent];
      i=parent;
    }
    hits[i]=hit;
    return;
  }
  const hit=hits[0];
  if(score<=hit.score)return;
  hit.score=score;
  hit.rowid=rowid;
  let i=0;
  while(i*2+1<hits.length){
    let child=i*2+1;
    if(child+1<hits.length && worse(hits[child+1],hits[child]))child++;
    if(!worse(hits[child],hit))break;
    hits[i]=hits[child];
    i=child;
  }
  hits[i]=hit;
}

function dot(vectors,offset,x){
  let score=0;
  for(let j=0;j<x.length;j++)score+=x[j]*vectors[offset+j];
  return score;
}

function search(jobs) {
  const job=jobs[0];
  const {file,index,query}=job;
  let entry=cache.get(index);
  if(entry){
    cache.delete(index);
  }else{
    let reuse;
    for(const [key,value] of cache)if(value.file===file){
      reuse=value.chunks;
      drop(key);
    }
    entry=build(job,reuse,jobs);
    if(!entry || entry.oversize)return jobs.map(()=>entry??null);
    if(cache.size>=32)drop(cache.keys().next().value);
    used+=entry.bytes;
    if(workerData.shard===0 && entry.bytes>workerData.bytes*0.8)
      console.warn("Vector partition above 80% of cache budget",entry.bytes,workerData.bytes);
  }
  cache.set(index,entry);
  const rooms=new Set(job.rooms),denied=new Set(job.denied);
  const states=jobs.map(()=>({hits:[],exact:true}));
  const width=query.length;
  const batched=jobs.length>=3;
  if(batched){
    for(let j=0;j<jobs.length;j++){
      const q=jobs[j].query;
      for(let i=0;i<width;i++)queries[i*8+j]=q[i];
    }
  }
  for(const {rows,ids,rooms:spaces,vectors} of entry.chunks){
    const live=[];
    for(let k=0;k<jobs.length;k++)if(!cancelled(jobs[k]))live.push(k);
    if(!live.length)break;
    if(batched)scratch.set(vectors);
    for(let i=0;i<rows.length;i++){
      if(!rooms.has(spaces[i]) || denied.has(ids[i]))continue;
      const rowid=rows[i];
      if(!rowid){for(const state of states)state.exact=false;continue;}
      const offset=i*width;
      if(batched){
        const start=scratch.byteOffset+offset*4;
        dot8(start,start+width*4);
        for(const k of live)offer(states[k],rowid,scores[k]);
      }else{
        for(const k of live)offer(states[k],rowid,dot(vectors,offset,jobs[k].query));
      }
    }
  }
  return states;
}

parentPort.on("message",message=>{
  if(message.drop){drop(message.drop);return;}
  const jobs=message.batch??[message];
  let results;
  try { if(!jobs.every(cancelled))results=search(jobs); }
  catch { drop(jobs[0].index); }
  finally {
    if(jobs.length>=3){
      queries.fill(0,0,jobs[0].query.length*8);
      scores.fill(0);
      scratch.fill(0);
    }
  }
  jobs.forEach((job,i)=>parentPort.postMessage({id:job.id,result:cancelled(job)?null:results?.[i]??null}));
});
