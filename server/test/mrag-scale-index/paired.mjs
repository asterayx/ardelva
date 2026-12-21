// Alternate order per question to limit CPU-load and warm-cache bias.
// Ground truth lives in run.mjs. No full vectors are retained in this test.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {ShardIndex,installShardSimd} from "../../src/rag/shardIndex.ts";

const seed=129781, rows=50000;
let state=seed;
function random(){
  state^=state<<13;
  state^=state>>>17;
  state^=state<<5;
  return (state>>>0)/4294967296;
}
function vector(){
  const v=new Float32Array(1024);
  for(let i=0;i<1024;i++) v[i]=random()+random()+random()+random()-2;
  return v;
}
const scalar=new ShardIndex(1024);
installShardSimd(new WebAssembly.Module(readFileSync(new URL("../../src/rag/shardSimd.wasm",import.meta.url))));
const simd=new ShardIndex(1024);
for(let id=1;id<=rows;id++){
  const v=vector();
  scalar.set(id,v);
  simd.set(id,v);
}
assert(!scalar.accelerated && simd.accelerated);
const queries=Array.from({length:100},vector);
const ms=x=>+x.toFixed(4);
function stats(values){
  const sorted=values.slice().sort((a,b)=>a-b);
  return {n:sorted.length,p50:ms(sorted[149]),p95:ms(sorted[284]),p99:ms(sorted[296]),
    mean:ms(values.reduce((a,b)=>a+b,0)/values.length)};
}
for(const [policy,allowed] of [["all",()=>true],["tenth",id=>id%10===0]]) {
  const measure=index=>({index,cpu:[],elapsed:[]});
  const ts=measure(scalar), wasm=measure(simd);
  for(let i=0;i<20;i++) for(const {index} of [ts,wasm]) index.candidates(queries[i],allowed);
  for(let i=0;i<300;i++){
    const q=queries[i%100];
    for(const {index,cpu,elapsed} of i%2?[ts,wasm]:[wasm,ts]) {
      const start=process.cpuUsage(), t=performance.now();
      const hits=index.candidates(q,allowed);
      elapsed.push(performance.now()-t);
      const diff=process.cpuUsage(start);
      cpu.push((diff.user+diff.system)/1000);
      assert.equal(hits.length,256);
      assert(hits.every(h=>allowed(h.rowid)));
    }
  }
  const summary=sample=>({elapsedMs:stats(sample.elapsed),cpuMs:stats(sample.cpu)});
  console.log(JSON.stringify({seed,rows,policy,scalar:summary(ts),simd:summary(wasm),
    speedupMeanCpu:ms(stats(ts.cpu).mean/stats(wasm.cpu).mean)}));
}
