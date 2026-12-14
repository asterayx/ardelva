// Deterministic offline comparison. All embeddings are synthetic and generated
// locally. A dense model name here selects the candidate path, not a provider.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { open } from "./sql.mjs";
import { ChunkCandidates } from "../../src/memory/candidates.ts";
import { VectorMath } from "../../src/memory/retrieval.ts";

const n = 50_000, dim = 1024, signature = "synthetic-1024", seed = 71933;
globalThis.fetch = async () => { throw Error("network disabled"); };
assert.ok(global.gc,"run with --expose-gc");
const dir = mkdtempSync(join(tmpdir(),"mrag-personal-index-"));
const file = join(dir,"vectors.db");
const {db,sql,stats} = open(file);
const write = event => console.log(JSON.stringify(event));
const round = x => +x.toFixed(2);
const retained = () => {
  global.gc();
  global.gc();
  const m=process.memoryUsage();
  return m.heapUsed+m.arrayBuffers;
};

function noise(i) {
  let state = (seed ^ Math.imul(i+1,0x9e3779b9)) >>> 0;
  const v = new Float32Array(dim);
  for (let j=0;j<dim;j++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    v[j]=state / 0x80000000;
  }
  return VectorMath.normalized(v);
}

// 128 clusters of dense vectors with independent noise. Every other centroid
// has its dominant component in the second half of the vector.
const centers = Array.from({length:128},(_,i)=>{
  const v = noise(i);
  if (i%2) v[700+i]=1;
  return VectorMath.normalized(v);
});
function point(i) {
  const center = centers[i%centers.length];
  const v = noise(1024+i);
  for(let j=0;j<dim;j++) v[j]+=center[j];
  return VectorMath.normalized(v);
}
const query = i => {
  const v = noise(100_000+i);
  for(let j=0;j<dim;j++) v[j]=v[j]*0.25+centers[i][j];
  return VectorMath.normalized(v);
};

try {
  const start = performance.now();
  db.exec(`CREATE TABLE memory_chunks(source TEXT,conv_id TEXT,embed_sig TEXT,embedding BLOB);
    CREATE INDEX conv ON memory_chunks(conv_id);`);
  const insert = db.prepare("INSERT INTO memory_chunks VALUES(?,?,?,?)");
  db.exec("BEGIN");
  for (let i=0;i<n;i++) {
    const conv=i%5<2;
    insert.run(conv ? "conversation" : i%5===2 ? "document" : "note",
      conv ? i%5===0?"A":"B" : null,signature,new Uint8Array(point(i).buffer));
  }
  db.exec("COMMIT");
  write({phase:"setup",runtime:process.version,sqlite:process.versions.sqlite,n,dim,seed,
    generation:"dense-normalized-synthetic",bytes:statSync(file).size,ms:round(performance.now()-start)});

  const reference = new ChunkCandidates(sql), tested = new ChunkCandidates(sql);
  const rows = [];
  let vectorReads = 0;
  const exec = sql.exec;
  sql.exec = (q,...args) => {
    const result = exec(q,...args);
    if (!q.startsWith("SELECT rowid AS row,embedding")) return result;
    function *counted() {
      for (const row of result) {
        vectorReads++;
        yield row;
      }
    }
    return {[Symbol.iterator]:counted, toArray:()=>[...counted()]};
  };
  function run(candidate,q,scope,exclude,experimental) {
    const start=performance.now(), before=stats.deliveredRows, startVectors=vectorReads;
    const cpu=process.cpuUsage();
    const result=candidate.vectors(q,signature,scope,exclude,experimental);
    const usage=process.cpuUsage(cpu);
    return {result,ms:round(performance.now()-start),cpu:round((usage.user+usage.system)/1000),
      rows:stats.deliveredRows-before,vectors:vectorReads-startVectors};
  }

  const before=retained();
  const cold=run(tested,query(42),"all",null,true);
  write({phase:"cold",ms:cold.ms,cpu:cold.cpu,rows:cold.rows,retainedMiB:round((retained()-before)/2**20)});
  let found=0,total=0;
  for(let i=0;i<100;i++) {
    const scope=["all","documents","conversations"][i%3];
    const exclude=i%4===2?"A":null;
    const q=query(i);
    const truth=run(reference,q,scope,exclude,false);
    const hot=run(tested,q,scope,exclude,true);
    const keys=new Set(hot.result.map(x=>x.row));
    const covered=truth.result.slice(0,10).filter(x=>keys.has(x.row)).length;
    assert.equal(truth.result.slice(0,10).length,10);
    assert.deepEqual(hot.result,truth.result);
    total+=10;
    found+=covered;
    rows.push(hot.ms);
    write({phase:"hot",i,scope,exclude,tailDominant:!!(i%2),top:truth.result.length,covered,
      exactMs:truth.ms,exactCpu:truth.cpu,exactRows:truth.rows,ms:hot.ms,cpu:hot.cpu,rows:hot.rows,vectors:hot.vectors});
  }
  // Same ID, no cold scan. A newly winning row must be returned.
  const q = query(41);
  db.prepare("UPDATE memory_chunks SET embedding=? WHERE rowid=?").run(new Uint8Array(q.buffer),n);
  const changed=run(tested,q,"all",null,true);
  assert.equal(changed.result[0].row,n);
  assert.ok(changed.rows<3000);
  db.prepare("DELETE FROM memory_chunks WHERE rowid=?").run(n);
  const deleted=run(tested,q,"all",null,true);
  assert.deepEqual(deleted.result,run(reference,q,"all",null,false).result);
  assert.ok(deleted.rows<3000);
  write({phase:"mutation",changedMs:changed.ms,changedRows:changed.rows,deletedMs:deleted.ms,deletedRows:deleted.rows});
  rows.sort((a,b)=>a-b);
  const pct=p=>rows[Math.ceil(p*rows.length)-1];
  write({phase:"summary",found,total,coverage:found/total,exactRanking:true,
    p50:pct(.5),p95:pct(.95),p99:pct(.99),peakRssMiB:round(process.resourceUsage().maxRSS/1024)});
  assert.ok(found/total>=.99);
} finally {
  db.close();
  rmSync(dir,{recursive:true,force:true});
}
