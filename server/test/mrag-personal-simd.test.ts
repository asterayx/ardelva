import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { PersonalSimd, installPersonalSimd, personalSimd } from "../src/memory/personalSimd";
import { VectorMath } from "../src/memory/retrieval";
import { MemoryDB } from "../src/memory/db";
import { fakeSql } from "./memory-helpers";

const moduleBytes=readFileSync(new URL("../src/memory/personalSimd.wasm",import.meta.url));
// Node test fixture only. The worker obtains a CompiledWasm binding instead.
const mod = new WebAssembly.Module(moduleBytes);

test("静态 SIMD 覆盖尾部、强负分量、微量坐标及非连续的第 256 行，投影误差受限",()=>{
  assert.equal(personalSimd(),undefined);
  const simd = new PersonalSimd(mod);
  const codes=new Uint8Array(256*512);
  const scales=new Uint8Array(256*64);
  const steps=Float64Array.from({length:256},(_,i)=>i?(i/255)**2*(1.001/7):1);
  const eligible=Uint8Array.of(0,1,5,77,166,255);
  // Ineligible rows contain maximal bytes. They may never enter scratch.
  codes.fill(255);
  scales.fill(255);
  for (const i of eligible) {
    for (let j=0;j<512;j++) codes[512*i+j]=((i*3+j*7)%15)*16+(i+j*5)%15;
    for (let j=0;j<64;j++) scales[64*i+j]=10+(i+j)%61;
  }
  for (const v of [
    Float32Array.from({length:1024},(_,i)=>i===1023?-1:0),
    Float32Array.from({length:1024},(_,i)=>i===0?1:2**-43),
    Float32Array.from({length:1024},(_,i)=>Math.cos(i*19+0.4)),
  ]) {
    const q=VectorMath.normalized(v);
    simd.prepare(q,steps);
    const dots=simd.project(codes,scales,eligible,eligible.length);
    for(let j=0;j<eligible.length;j++) {
      const i=eligible[j];
      let truth=0;
      for (let k=0;k<1024;k++) {
        const byte=codes[512*i+(k>>1)], code=(k&1 ? byte>>4 : byte&15)-7;
        truth+=code*q[k]*steps[scales[64*i+(k>>4)]];
      }
      assert.ok(Math.abs(dots[j]-truth)<8e-12);
    }
    const page=new Uint8Array(dots.buffer);
    assert.equal(page.subarray(16384).includes(255),false);
    simd.clear();
    assert.equal(page.some(Boolean),false);
  }
});

test("静态模块未安装、无效、运行时陷阱均保持全维真值，词法独有分数相同",t=>{
  const db=new MemoryDB(fakeSql());
  db.init();
  const rows=Array.from({length:600},(_,i)=>({
    id:"c"+i,source:i%3===0?"conversation" as const:"note" as const,
    sourceID:"s"+i,convID:i%3===0?"excluded":null,title:"",content:"样本",context:"",ord:0,created:i,
  }));
  const vectors=rows.map((_,i)=>VectorMath.normalized(Float32Array.from({length:1024},(_,j)=>
    j===900 ? 1 : Math.cos((i+9)*j)*0.02)));
  db.insertChunks(rows,vectors,"fixture");
  const find=(flag:boolean)=>{
    const lexical=new Map([[1,-1],[2,-1],[599,-1]]);
    const result=db.candidates.vectors(vectors[1],"fixture","all","excluded",flag,lexical);
    assert.equal(lexical.get(1),-1);
    return {result,lexical};
  };
  const truth=find(false);
  assert.equal(truth.result.length,256);
  assert.deepEqual(find(true),truth);
  assert.equal(installPersonalSimd({} as WebAssembly.Module),false);
  assert.deepEqual(find(true),truth);
  try {
    assert.equal(installPersonalSimd(mod),true);
    assert.deepEqual(find(true),truth);
    const trap=t.mock.method(personalSimd()!,"project",()=>{throw Error("synthetic trap");});
    assert.deepEqual(find(true),truth);
    assert.equal(trap.mock.callCount(),1);
  } finally {installPersonalSimd(undefined);}
});
