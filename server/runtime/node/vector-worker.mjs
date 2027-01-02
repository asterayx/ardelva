// Disposable, read-only indices per partition. No text, credentials or grants in
// the cache. SQLite remains authoritative, including across a rollback.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

// Access order in the Map is LRU. Each partition charges full allocated
// blocks (including tail capacity), with an allowance for IDs and metadata.
const cache=new Map(), chunkRows=256;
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
function build(job) {
  const {file,stamp,signature,query,source}=job;
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  try {
    db.exec("PRAGMA busy_timeout=3000; BEGIN");
    const epoch=db.prepare(`SELECT nonce||':'||version stamp FROM team_generation
      JOIN team_metadata_epoch USING(singleton) WHERE singleton=1`).get();
    if(epoch?.stamp!==stamp)return;
    const width=query.length;
    const chunks=[], rooms=new Map();
    const rowBytes=4*width+192;
    const maxRows=Math.min(250000,Math.floor(workerData.bytes/rowBytes));
    let n=0, bytes=0, block;
    for(const row of db.prepare(source).iterate(signature,workerData.count,workerData.shard)){
      const i=n%chunkRows;
      if(!i && cancelled(job))return;
      if(n>=maxRows)return {oversize:true};
      if(!i){
        const capacity=Math.min(chunkRows,maxRows-n);
        bytes+=capacity*rowBytes;
        while(cache.size && used+bytes>workerData.bytes)drop(cache.keys().next().value);
        block={vectors:new Float32Array(capacity*width),ids:[],rooms:[],rows:[]};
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
    if(!cancelled(job))return {file,bytes,chunks};
  } finally { db.close(); }
}

function search(job) {
  if(cancelled(job))return null;
  const {file,index,query}=job;
  let entry=cache.get(index);
  if(entry){
    cache.delete(index);
  }else{
    // Retire old generations/models for this organization only.
    for(const [key,value] of cache)if(value.file===file)drop(key);
    entry=build(job);
    if(!entry)return null;
    if(entry.oversize)return entry;
    if(cache.size>=32)drop(cache.keys().next().value);
    used+=entry.bytes;
  }
  cache.set(index,entry);
  const rooms=new Set(job.rooms),denied=new Set(job.denied);
  const hits=[];
  let exact=true;
  // Return enough hits to replace any overlap with all 24 lexical candidates.
  const limit=36;
  for(const {rows,ids,rooms:spaces,vectors} of entry.chunks){
    if(cancelled(job))return null;
    for(let i=0;i<rows.length;i++){
      if(!rooms.has(spaces[i]) || denied.has(ids[i]))continue;
      const rowid=rows[i];
      if(!rowid){exact=false;continue;}
      let score=0;
      const offset=i*query.length;
      for(let j=0;j<query.length;j++)score+=query[j]*vectors[offset+j];
      if(!Number.isFinite(score)){exact=false;continue;}
      if(hits.length===limit && score<=hits[limit-1].score)continue;
      let pos=hits.length;
      while(pos>0 && hits[pos-1].score<score)pos--;
      hits.splice(pos,0,{rowid,score});
      if(hits.length>limit)hits.pop();
    }
  }
  return {hits,exact};
}

parentPort.on("message",job=>{
  if(job.drop){drop(job.drop);return;}
  try { parentPort.postMessage({id:job.id,result:search(job)}); }
  catch { drop(job.index); parentPort.postMessage({id:job.id,result:null}); }
});
