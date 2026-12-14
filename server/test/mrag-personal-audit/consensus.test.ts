import assert from "node:assert/strict";
import test from "node:test";
import {orderPersonalHits} from "../../src/memory/rerank";
import type {SearchHit} from "../../src/memory/model";
import {MemoryService} from "../../src/memory";
import {EmbeddingClient,RerankClient} from "../../src/memory/retrieval";
import {emptyConfig} from "../../src/types";
import {fakeSql} from "../memory-helpers";

function entry(id:string,kw:number,score:number,sourceID=id):SearchHit{
  return {
    id,kind:"chunk",keyword:kw,vector:.6,rerank:score,score,fused:kw,text:id,
    chunk:{id,sourceID,source:"note",convID:null,title:id,content:id,context:"",ord:0,created:1}
  };
}
const repeated=()=>Array.from({length:35},(_,i)=>entry("template-"+i,.3,.99-i/1000));
const order=(pool:SearchHit[],enabled=true)=>orderPersonalHits(pool,()=>0,enabled);

test("two independent high-confidence sources survive template competition without replacing the leading three",()=>{
  const docs=repeated();
  const a=entry("chapter-one",.75,.95),b=entry("chapter-two",.67,.955);
  const pool=[a,b,...docs];
  const ranked=order(Object.freeze([...pool]) as SearchHit[]);
  assert.deepEqual(ranked.slice(0,3),docs.slice(0,3));
  assert.deepEqual(ranked.slice(3,5),[b,a]);
  assert.equal(new Set(ranked).size,pool.length);
  assert.ok(ranked.every(h=>pool.includes(h)&&h.score===h.rerank));
});

test("a weak, semantic-only or missing score cannot claim a consensus position",()=>{
  for(const delta of [{vector:-1},{vector:.1},{keyword:0},{keyword:.3},{rerank:null},{rerank:.4},{rerank:.92}]){
    const candidate={...entry("candidate",.8,.95),...delta};
    const pool=[candidate,...repeated()];
    assert.deepEqual(order(pool).slice(0,6),pool.slice(1,7));
  }
});

test("the same note never consumes two reserved slots, including sources already in the head",()=>{
  const left=entry("part-1",.8,.95,"guide"),right=entry("part-2",.7,.95,"guide");
  const pool=[left,right,...repeated()];
  assert.deepEqual(order(pool).slice(3,5),[left,pool[5]]);
  pool[2].chunk!.sourceID="guide";
  assert.deepEqual(order(pool).slice(0,6),pool.slice(2,8));
});

test("unrecognized providers or exact codes retain original priority",()=>{
  const pool=[entry("one",.8,.95),entry("two",.7,.95),...repeated()];
  assert.deepEqual(order(pool,false).slice(0,6),pool.slice(2,8));
  const code=pool.at(-1)!;
  const ranked=orderPersonalHits(pool,(a,b)=>Number(b===code)-Number(a===code),false);
  assert.equal(ranked[0],code);
  assert.deepEqual(ranked.slice(1,7),pool.slice(2,8));
});

test("preserve the unique semantic winner above the document floor even without shared words",()=>{
  const translation={...entry("translation",0,.7),vector:.93};
  const pool=[entry("one",.8,.95),entry("two",.7,.95),...repeated(),translation];
  assert.deepEqual(order(pool).slice(3,6).map(h=>h.id),["one","two","translation"]);
  assert.equal(order(pool).length,pool.length);
  assert.ok(!order([...pool.slice(0,-1),{...translation,rerank:.1}]).slice(0,6).some(h=>h.id==="translation"));
  assert.ok(!order([...pool,{...entry("tie",0,.4),vector:.93}]).slice(0,6).includes(translation));
});

test("a version deleted during reranking cannot return via the new ordering",async t=>{
  const cfg=emptyConfig();
  const service=new MemoryService({sql:fakeSql(),config:()=>cfg,secret:async()=>"",
    complete:async()=>{throw Error("generation disabled")},timeZone:()=>"UTC",
    readText:async()=>null,note(){},changed(){}});
  service.init();
  const doc="SYNTHETIC_TARGET";
  await service.indexNote("wanted","refund.md",doc+" 采购终止后的保证金退回流程");
  for(let n=0;n<49;n++)await service.indexNote("noise-"+n,"流程"+n+".md","采购服务常见问题 "+n);
  cfg.services=[
    {id:"e",name:"e",baseURL:"https://example.invalid",kind:"openaiEmbedding",model:"synthetic",language:"",extraHeaders:""},
    {id:"r",name:"r",baseURL:"https://example.invalid",kind:"rerankAPI",model:"Qwen3-Reranker-4B",
      language:"",extraHeaders:"",qwenTemplate:true}
  ];
  t.mock.method(EmbeddingClient.prototype,"embed",async(texts:string[],query=false)=>texts.map(text=>
    query||text.includes(doc)?Float32Array.of(1,0):Float32Array.of(.6,.8)));
  await service.rebuildIndex();
  const calls:string[][]=[];
  t.mock.method(RerankClient.prototype,"rerank",async(_query:string,batch:string[])=>{
    calls.push(batch);
    if(calls.length===2)await service.deleteNote("wanted");
    return batch.map((text,index)=>({index,score:text.includes(doc) ? .97 : .99}));
  });
  const lookup=()=>service.search("采购保证金退回",{scope:"documents",limit:6});
  const before=await lookup();
  const after=await lookup();
  assert.equal(calls.length,2);
  assert.equal(calls[0].length,40);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(before.hits[3].chunk?.sourceID,"wanted");
  assert.ok(after.hits.every(h=>!h.text.includes(doc)));
  assert.equal(after.hits.length,6);
});
