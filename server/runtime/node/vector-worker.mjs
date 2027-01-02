// One disposable, read-only index per host. No text, credentials or grants in
// the cache. SQLite remains authoritative, including across a rollback.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

let cache;
const chunkRows=256;
function build({file,stamp,signature,query,source}) {
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  try {
    db.exec("PRAGMA busy_timeout=3000; BEGIN");
    const epoch=db.prepare(`SELECT nonce||':'||version stamp FROM team_generation
      JOIN team_metadata_epoch USING(singleton) WHERE singleton=1`).get();
    if(epoch?.stamp!==stamp)return;
    const width=query.length;
    const chunks=[];
    const maxRows=Math.min(250000,Math.floor(workerData.bytes/(4*width+128)));
    let n=0, block;
    for(const row of db.prepare(source).iterate(signature,workerData.count,workerData.shard)){
      if(n>=maxRows)return {file,stamp,signature,width,oversize:true};
      const i=n++%chunkRows;
      if(!i){
        block={vectors:new Float32Array(chunkRows*width),ids:[],rooms:[],rows:[]};
        chunks.push(block);
      }
      block.ids.push(row.id);
      block.rooms.push(row.space);
      if(row.vector?.byteLength!==width*4){
        block.rows.push(0);
        continue;
      }
      const blob=row.vector;
      const data=blob.byteOffset%4 ? Uint8Array.from(blob) : blob;
      block.vectors.set(new Float32Array(data.buffer,data.byteOffset,width),i*width);
      block.rows.push(row.rowid);
    }
    return {file,stamp,signature,width,chunks};
  } finally { db.close(); }
}

function search(job) {
  const {file,stamp,signature,query,deadline,cancel}=job;
  if(Atomics.load(cancel,0) || Date.now()>deadline)return null;
  if(cache?.file!==file || cache.stamp!==stamp || cache.signature!==signature || cache.width!==query.length){
    cache=undefined;
    cache=build(job);
    if(!cache)return null;
  }
  if(cache.oversize)return null;
  const rooms=new Set(job.rooms),denied=new Set(job.denied);
  const hits=[];
  let exact=true;
  // Return enough hits to replace any overlap with all 24 lexical candidates.
  const limit=36;
  for(const {rows,ids,rooms:spaces,vectors} of cache.chunks){
    if(Atomics.load(cancel,0) || Date.now()>deadline)return null;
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
  try { parentPort.postMessage({id:job.id,result:search(job)}); }
  catch { cache=undefined; parentPort.postMessage({id:job.id,result:null}); }
});
