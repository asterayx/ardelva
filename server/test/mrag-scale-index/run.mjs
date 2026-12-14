// Offline, synthetic only. Full Float32 vectors are held *outside* ShardIndex
// in this Node oracle, whereas a deployed shard reads selected rows by rowid.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ShardIndex, refine, installShardSimd } from "../../src/rag/shardIndex.ts";

const digest = data=>createHash("sha256").update(data).digest("hex");
const simd=process.argv.includes("--simd");
const binary=simd ? readFileSync(new URL("../../src/rag/shardSimd.wasm",import.meta.url)) : undefined;
if(binary) installShardSimd(new WebAssembly.Module(binary));
const interleaved=process.argv.includes("--interleave");
const seed = 129781;
let randomState=seed;
function random() {
  randomState ^= randomState<<13;
  randomState ^= randomState>>>17;
  randomState ^= randomState<<5;
  return (randomState>>>0)/4294967296;
}

const dimensions=1024, size=50000;
function sample(kind) {
  const v = new Float32Array(dimensions);
  if (kind==="one-hot") v[Math.floor(random()*dimensions)] = 1;
  else for (let i=0; i<dimensions; i++)
    v[i]=random()+random()+random()+random()-2;
  return v;
}
const round=n=>+n.toFixed(4);
function stats(values) {
  const sorted=[...values].sort((a,b)=>a-b);
  const p=q=>round(sorted[Math.ceil(sorted.length*q)-1]);
  return {n:sorted.length,p50:p(.5),p95:p(.95),p99:p(.99)};
}
function memory() {
  global.gc?.();
  global.gc?.();
  const {heapUsed,arrayBuffers,external} = process.memoryUsage();
  // Node reports Wasm linear memory in external but not arrayBuffers.
  return heapUsed+(simd?external:arrayBuffers);
}
// Independent Float32 cosine baseline. No production heap or quantizer.
function exhaustive(q,rows,norms,allowed) {
  const scores=[];
  for (const {rowid,vector} of rows) {
    if (!allowed(rowid)) continue;
    let score=0;
    for (let i=0; i<q.length; i++) score+=q[i]*vector[i];
    scores.push({rowid,score:score/norms[rowid-1]});
  }
  return scores.sort((a,b)=>b.score-a.score||a.rowid-b.rowid).slice(0,10);
}
function bench(kind,rows,queries,provenance={}) {
  const n=rows.length;
  assert(n>256 && n<=50000 && queries.length);
  const norms=rows.map(r=>Math.sqrt(r.vector.reduce((sum,v)=>sum+v*v,0)));
  const before=memory();
  const start=performance.now();
  const index=new ShardIndex(dimensions,n);
  for (const r of rows) index.set(r.rowid,r.vector);
  const buildMs=round(performance.now()-start);
  const retained=memory()-before;
  const summary={kind,...provenance,n,dimensions,exact:index.exact,bytes:index.bytes,
    retainedDelta:global.gc ? retained : null,buildMs};
  if (simd) {
    assert.equal(index.accelerated,!index.exact);
    Object.assign(summary,{accelerated:index.accelerated,wasmSha256:digest(binary)});
  }
  for (const [policy,allowed] of [["all",()=>true],["tenth",id=>id%10===0]]) {
    // Sequential hot calls, no concurrent request or model/network overhead.
    const times=[],cpu=[],precise=[], categories={};
    const results=[], answers=[];
    for (let i=0;i<10;i++) index.candidates(queries[i%queries.length].vector,allowed);
    for (const {id,vector,gold,category="generated"} of queries) {
      const startCpu=process.cpuUsage();
      const t0=performance.now();
      const coarse=index.candidates(vector,allowed);
      const t1=performance.now();
      const diff=process.cpuUsage(startCpu);
      cpu.push((diff.user+diff.system)/1000);
      const top=refine(vector,coarse.map(c=>rows[c.rowid-1]),allowed,10);
      const t2=performance.now();
      times.push(t1-t0); precise.push(t2-t1);
      assert(coarse.every(c=>allowed(c.rowid)));
      answers.push({id,vector,category,gold,top,coarseIds:new Set(coarse.map(r=>r.rowid)),
        oracle:interleaved?exhaustive(vector,rows,norms,allowed):undefined});
    }
    // By default keep allocation and GC from full Float32 sorting out of the timed loop.
    for (const {id,vector,category,gold,top,coarseIds,oracle:precomputed} of answers) {
      const oracle=precomputed??exhaustive(vector,rows,norms,allowed);
      const hit=oracle.filter(r=>coarseIds.has(r.rowid)).length;
      assert.equal(top.filter(r=>oracle.some(o=>o.rowid===r.rowid)).length,hit);
      if (index.exact) assert.deepEqual(top.map(r=>r.rowid),oracle.map(r=>r.rowid));
      const group=categories[category]??={queries:0,found:0,total:0,full:0};
      group.queries++;group.found+=hit;group.total+=oracle.length;
      if (gold && policy==="all") {
        const score=group.relevanceAt8??={gold:0,oracle:0,refined:0};
        const hits=ranking=>ranking.slice(0,8).filter(r=>gold.includes(rows[r.rowid-1].id)).length;
        score.gold+=gold.length;
        score.oracle+=hits(oracle);
        score.refined+=hits(top);
      }
      if (hit===oracle.length) group.full++;
      results.push({id,hit,missing:oracle.filter(r=>!coarseIds.has(r.rowid)).map(r=>r.rowid)});
    }
    const found=results.reduce((n,r)=>n+r.hit,0), total=results.length*10;
    summary[policy]={searchMs:stats(times),cpuMs:stats(cpu),refineMs:stats(precise),found,total,
      coverage:round(found/total),pass:found/total>=.99,categories,misses:results.filter(r=>r.hit<10)};
  }
  console.log(JSON.stringify(summary));
  if (!summary.all.pass || !summary.tenth.pass) process.exitCode=1;
}

const file=process.argv[2];
if (file && !["one-hot","dense"].includes(file)) {
  const raw=readFileSync(file);
  const {digest:sourceDigest,model,notes,queries}=JSON.parse(raw);
  assert.equal(sourceDigest,"f3f9d7582d930751852e4fec636c627f2cc4cc99c6c5ee6db9dd33ce3b8e2f39");
  assert.equal(notes.length,1600);
  assert.equal(queries.length,800);
  assert.equal(model,"Qwen3-Embedding-8B");
  const rows=notes.map(({id,vector},i)=>({id,rowid:i+1,vector:Float32Array.from(vector)}));
  const questions=queries.map(({id,vector,category,gold})=>({id,vector:Float32Array.from(vector),category,gold}));
  const source={fileDigest:digest(raw),sourceDigest,model};
  if (process.argv.includes("--clusters")) {
    // Stress near ties: keep each original and add 30-31 nearby vectors.
    // No gold labels exist for perturbed vectors, so measure only index loss.
    const noise=.05;
    for (let i=notes.length;i<size;i++) {
      const vector=rows[i%notes.length].vector.map(x=>x+(2*random()-1)*noise*Math.sqrt(3/dimensions));
      rows.push({rowid:i+1,vector});
    }
    bench("perturbed-clusters",rows,questions.map(({id,vector,category})=>({id,vector,category})),
      {...source,noise,seed,originals:notes.length});
  } else bench("synthetic-embeddings",rows,questions,source);
} else {
  for (const kind of file?[file]:["one-hot","dense"]) {
    randomState=seed;
    const rows=Array.from({length:size},(_,i)=>({rowid:i+1,vector:sample(kind)}));
    const queries=Array.from({length:100},(_,id)=>({id,vector:sample(kind)}));
    bench(kind,rows,queries,{seed});
  }
}
