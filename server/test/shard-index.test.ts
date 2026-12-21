import assert from "node:assert/strict";
import test from "node:test";
import { ShardIndex, refine } from "../src/rag/shardIndex";

const all=()=>true;
const dense=(n:number,phase=0)=>Float32Array.from({length:n},(_,i)=>Math.sin(i+phase));
const basis=(d:number,i:number,x=1)=>{
  const v=new Float32Array(d); v[i]=x; return v;
};
test("authorized before cutoff, stable ties, positive safe rowids",()=>{
  const shard = new ShardIndex(1024);
  const query=basis(1024,1001);
  for(let i=1000;i>0;i--) shard.set(i,query);
  const tail=2**40;
  shard.set(tail,basis(1024,1001,-1));
  assert.deepEqual(shard.candidates(query,id=>id===tail,1),[{rowid:tail,score:-1}]);
  assert.deepEqual(shard.candidates(query,id=>id%2===0,3).map(h=>h.rowid),[2,4,6]);
  assert.deepEqual(shard.candidates(query,()=>false),[]);
  assert.throws(()=>shard.candidates(query,()=>{throw Error("revoked");}),/revoked/);
  assert.equal(shard.exact,true);
  const denied={rowid:1,get vector():Float32Array{throw Error("should not load");}};
  assert.deepEqual(refine(query,[denied],()=>false),[]);
});

test("sparse scores agree with an independent cosine oracle after deletion and updates",()=>{
  const shard=new ShardIndex(1024);
  const vectors=new Map<number,Float32Array>();
  const q=dense(1024);
  function cosine(v:Float32Array){
    const dot=(a:Float32Array,b:Float32Array)=>a.reduce((n,x,i)=>n+x*b[i],0);
    return dot(q,v)/Math.sqrt(dot(q,q)*dot(v,v));
  }
  for (let i=1;i<=510;i++) {
    const v=new Float32Array(1024);
    for(let j=0;j<85;j++) v[(i+j*13)%1024]=(i+j)%23-11;
    vectors.set(i,v);
    shard.set(i,v);
  }
  for(let i=1;i<510;i+=10) {
    assert(shard.delete(i));
    assert.equal(shard.delete(i),false);
    vectors.delete(i);
  }
  const allowed=(id:number)=>id%7!==0;
  const actual=shard.candidates(q,allowed,64);
  const sorted=Array.from(vectors,([rowid,v])=>({rowid,score:cosine(v)})).filter(r=>allowed(r.rowid))
    .sort((a,b)=>b.score-a.score||a.rowid-b.rowid).slice(0,64);
  assert.deepEqual(actual.map(r=>r.rowid),sorted.map(r=>r.rowid));
  assert.ok(actual.every((r,i)=>Math.abs(r.score-sorted[i].score)<1e-10));
  assert(shard.exact);
});

test("odd dense dimensions, mixed modes, replacement, mutation and slot reuse",()=>{
  const shard=new ShardIndex(513,2);
  const q=dense(513);
  const source=dense(513);
  shard.set(100,source);
  source.fill(0);
  shard.set(99,basis(513,512));
  assert.equal(shard.exact,false);
  assert.ok(shard.candidates(q,all,1)[0].score>.98);
  assert.throws(()=>shard.set(5,q),RangeError);
  shard.set(100,basis(513,2));
  assert(shard.exact);
  shard.delete(99);
  shard.set(888,dense(513,1));
  assert.equal(shard.size,2);
  assert.deepEqual(shard.candidates(q,all).map(r=>r.rowid),[888,100]);
  shard.delete(888);
  assert(shard.exact);
  assert.deepEqual(shard.candidates(q,all).map(r=>r.rowid),[100]);
});

test("bad vectors never replace the previous indexed row",()=>{
  assert.throws(()=>new ShardIndex(0),RangeError);
  assert.throws(()=>new ShardIndex(4096),RangeError);
  const s=new ShardIndex(16);
  const v=basis(16,0);
  s.set(1,v);
  for(const bad of [new Float32Array(16),basis(16,1,NaN),basis(16,0,Infinity),dense(15)]){
    assert.throws(()=>s.set(1,bad),RangeError);
    assert.throws(()=>s.candidates(bad,all),RangeError);
    assert.throws(()=>refine(v,[{rowid:1,vector:bad}],all),RangeError);
  }
  for(const id of [0,-1,Number.MAX_SAFE_INTEGER+1,1.5]) assert.throws(()=>s.set(id,v),RangeError);
  assert.deepEqual(s.candidates(v,all),[{rowid:1,score:1}]);
});

test("Float32 refinement recovers a close match from coarse ties",()=>{
  const query=dense(1024);
  const other=query.slice();
  other[47]+=1e-4;
  const rows=[{rowid:1,vector:other},{rowid:2,vector:query}];
  const s=new ShardIndex(1024);
  for(const {rowid,vector} of rows)s.set(rowid,vector);
  assert.equal(s.candidates(query,all)[0].rowid,1);
  assert.equal(refine(query,rows,all,1)[0].rowid,2);
});
