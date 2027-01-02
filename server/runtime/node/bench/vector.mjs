// Synthetic full-sized corpus. Measures the Node vector service, not LLM latency.
// TMPDIR should have at least 1 GiB free. No deployment database is used.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { vectorSearch } from "../vector-search.mjs";
import assert from "node:assert/strict";

const ordered=process.argv.includes("--ordered");
const dir=mkdtempSync(join(tmpdir(),"vps-vector-bench-")),file=join(dir,"bench.db");
const db=new DatabaseSync(file),pool=vectorSearch(640*1024**2,Number(process.argv[2]??3));
const delay=monitorEventLoopDelay({resolution:10});
let sequence=0;
const stamp=()=>db.prepare("SELECT nonce||':'||version value FROM team_generation JOIN team_metadata_epoch USING(singleton)").get().value;
const source="SELECT rowid,id,space,CASE WHEN signature=? THEN vector END vector FROM team_passages WHERE rowid % ? = ? ORDER BY rowid";
const signal=new AbortController().signal;
function query(){
  const q=new Float32Array(1024);
  q[0]=++sequence;
  return pool.search(file,{query:q,rooms:["a"],denied:[],signature:"s",stamp:stamp(),source,signal});
}
async function run(label,count){
  delay.reset();
  const times=[];
  let partial=0;
  const start=performance.now();
  await Promise.all(Array.from({length:count},async()=>{
    const result=await query();
    times.push(performance.now()-start);
    if(!result?.exact)partial++;
    else assert.equal(result.hits[0].rowid,142778);
  }));
  times.sort((a,b)=>a-b);
  console.log({label,count,partial,p50:Math.round(times[Math.ceil(count*.5)-1]),p95:Math.round(times[Math.ceil(count*.95)-1]),
    eventLoopMaxMs:Math.ceil(delay.max/1e6),rssMiB:Math.round(process.memoryUsage.rss()/2**20),peakMiB:Math.round(process.resourceUsage().maxRSS/1024)});
}
try{
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE team_generation(singleton INTEGER,version INTEGER);
    CREATE TABLE team_metadata_epoch(singleton INTEGER,nonce TEXT);
    INSERT INTO team_generation VALUES(1,1);
    INSERT INTO team_metadata_epoch VALUES(1,'bench');
    CREATE TABLE team_passages(id TEXT,space TEXT,signature TEXT,vector BLOB);
    BEGIN`);
  const add=db.prepare("INSERT INTO team_passages VALUES(?,'a','s',?)");
  const vector=new Float32Array(1024);
  for(let i=1;i<=142778;i++){
    // By default the top-k changes infrequently as in a real corpus.
    // --ordered exercises the adversarial case of one insertion per row.
    vector[0]=ordered || i===142778 ? i : (i*7907)%142778;
    add.run("d"+(i%11443),vector);
  }
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  delay.enable();
  await run("cold",1);
  for(const n of [10,50,100,200])await run("hot",n);
  db.exec("UPDATE team_generation SET version=version+1");
  await run("rebuild",1);
}finally{
  delay.disable();
  await pool.close();
  db.close();
  rmSync(dir,{recursive:true,force:true});
}
