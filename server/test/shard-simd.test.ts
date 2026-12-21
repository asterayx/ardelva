import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {ShardIndex,installShardSimd,refine} from "../src/rag/shardIndex";

const module=new WebAssembly.Module(readFileSync(new URL("../src/rag/shardSimd.wasm",import.meta.url)));
const all=()=>true;
const sample=(i:number)=>Float32Array.from({length:1024},(_,j)=>Math.sin(i+j*19)+Math.sin(i*17-j*71));
const basis=(i:number)=>{
  const v=new Float32Array(1024);
  v[i]=1;
  return v;
};

// Independent integer reference. All arithmetic is bounded to signed i32.
function reference(q:Float32Array,v:Float32Array) {
  const peak=(x:Float32Array)=>x.reduce((p,a)=>Math.max(p,Math.abs(a)),0);
  const a=127/peak(q), b=15/peak(v);
  let sum=0, q2=0, v2=0;
  for(let j=0;j<1024;j++) {
    const x=Math.round(a*q[j]);
    const levels=[0,1,2,3,5,7,10,15];
    const target=Math.abs(v[j]*b);
    const y=Math.sign(v[j])*levels.reduce((k,n)=>Math.abs(k-target)<Math.abs(n-target)?k:n,0);
    sum+=x*y;
    q2+=x*x;
    v2+=y*y;
  }
  return sum/Math.sqrt(q2*v2);
}

test("Wasm SIMD is opt-in, independently bound, dense only and dimension specific",()=>{
  installShardSimd(undefined);
  const scalar=new ShardIndex(1024);
  installShardSimd(module);
  const simd=new ShardIndex(1024);
  const other=new ShardIndex(512);
  installShardSimd(undefined);
  scalar.set(1,sample(1));
  simd.set(1,basis(17));
  other.set(1,sample(1).slice(0,512));
  assert.equal(scalar.accelerated,false);
  assert.equal(simd.accelerated,false);
  assert.equal(simd.bytes,950000);
  assert.equal(other.accelerated,false);
  simd.set(1,sample(1));
  assert.equal(simd.accelerated,true);
  assert.equal(simd.exact,false);
});

test("SIMD matches scalar integer reference across page growth, signs and ties",()=>{
  installShardSimd(module);
  const index=new ShardIndex(1024,1057);
  installShardSimd(undefined);
  const rows=Array.from({length:1057},(_,i)=>sample(i));
  rows[128].fill(-1);
  rows[129].fill(1);
  rows.forEach((v,i)=>index.set(i+1,v));
  for(const q of [sample(13),basis(1023),new Float32Array(1024).fill(-1)]){
    const hits=index.candidates(q,all,1057);
    assert.equal(hits.length,1057);
    for(const {rowid,score} of hits)
      assert(Math.abs(reference(q,rows[rowid-1])-score)<1e-12);
  }
  const hits=index.candidates(sample(513),all);
  const rank=refine(sample(513),hits.map(({rowid})=>({rowid,vector:rows[rowid-1]})),all);
  assert.equal(rank[0].rowid,514);
});

test("authorization precedes dense scoring, mixed slot reuse and failures clear scratch",()=>{
  installShardSimd(module);
  const index=new ShardIndex(1024,512);
  installShardSimd(undefined);
  const q=sample(99),reverse=q.map(x=>-x);
  for(let i=1;i<=510;i++) index.set(i,q);
  index.set(511,reverse);
  index.set(512,reverse);
  const allowed=(id:number)=>id>510;
  assert.deepEqual(index.candidates(q,allowed,1).map(x=>x.rowid),[511]);
  assert.deepEqual(index.candidates(q,()=>false),[]);
  assert.throws(()=>index.candidates(q,id=>{if (id===270) throw Error("revoked");return true;}),/revoked/);
  assert.throws(()=>index.candidates(q,()=>index.delete(511)),/in use/);
  assert.throws(()=>index.candidates(q,()=>!!index.candidates(q,all)),/in use/);
  assert.equal(index.candidates(q,allowed,1)[0].rowid,511);
  assert(index.delete(511));
  index.set(999,basis(21));
  const sparse=basis(21);
  sparse[500]=2;
  index.set(512,sparse);
  assert.deepEqual(index.candidates(basis(21),allowed).map(x=>x.rowid),[999,512]);
  index.set(999,q);
  assert.equal(index.candidates(q,allowed,1)[0].rowid,999);
  index.set(999,basis(4));
  for(let i=1;i<=510;i++) index.delete(i);
  assert.equal(index.exact,true);
  assert.equal(index.accelerated,false);
});
