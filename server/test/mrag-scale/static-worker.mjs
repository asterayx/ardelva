// The benchmark alone imports the compiled modules. No mutable URL, dynamic
// compilation, customer data or deployment-wide change to the default engine.
import shard from "./shardSimd.wasm";
import personal from "./personalSimd.wasm";
import {installShardSimd, ShardIndex} from "../../src/rag/shardIndex.ts";
import {installPersonalSimd,personalSimd} from "../../src/memory/personalSimd.ts";
import {createWorker} from "./worker.mjs";
export {BenchStore,RetrievalShard} from "./worker.mjs";
installShardSimd(shard);
const installed=installPersonalSimd(personal);

// Test the loaded ABIs, including pre-filtering. This functional check uses
// nontrivial dense vectors and fixed synthetic input, not a timing sample.
function probe(){
  const simd=personalSimd();
  if(!installed || !simd)return false;
  const q=Float32Array.from({length:1024},(_,i)=>(i%2?-1:1)/32);
  const rows=new ShardIndex(1024,512);
  for(let i=1;i<=512;i++)rows.set(i,i%2===0?q:q.map(x=>-x));
  const nearest=rows.candidates(q,id=>id>500,3);
  if(!rows.accelerated || rows.exact || nearest.length!==3 ||
    !nearest.every((r,i)=>r.rowid===502+2*i && r.score>.99) || rows.candidates(q,()=>false,3).length)return false;
  try {
    // Packed coefficients +1,-1 at scale 1/32 give an exact dot of 1.
    const packed=new Uint8Array(3*512).fill(0x68,512,1024);
    simd.prepare(q,new Float64Array(256).fill(1/32));
    const dots=simd.project(packed,new Uint8Array(3*64),Uint8Array.of(1),1);
    return Math.abs(dots[0]-1)<1e-9;
  } finally {simd.clear();}
}
export default createWorker(probe);
