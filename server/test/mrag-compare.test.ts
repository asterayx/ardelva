import { test } from "node:test";
import assert from "node:assert/strict";
import { compareEvidence, comparisonRequest, relevantPassages } from "../src/rag/compare";
import { MemoryService } from "../src/memory";
import { fakeSql } from "./memory-helpers";
import { emptyConfig } from "../src/types";

const params={personal:"PINE-173", organization:"VIOLET-98", confirm:true};
test("compare requires separate explicit questions and rejects caller-defined scopes",()=>{
  for(const data of [null,{}, {...params,confirm:false}, {...params,personal:" "},
    {...params,scope:"all"},{...params,history:"PINE-173"},{...params,organization:"x".repeat(501)}])
    assert.equal(comparisonRequest(data),null);
  assert.deepEqual(comparisonRequest(params),{personal:params.personal,organization:params.organization});
});
test("local comparison never sends private terms to Org and drops a changed hit before delivery",async()=>{
  const svc=new MemoryService({sql:fakeSql(),config:emptyConfig,secret:()=>{throw Error("unexpected provider");},
    timeZone:()=>"UTC",changed:()=>{}});
  svc.init();
  const item=await svc.add("个人项目 PINE-173","其他",false,null,"合成");
  assert.ok(item);
  const signal=new AbortController().signal;
  const result=await compareEvidence(svc,params,async q=>{
    assert.equal(q,"VIOLET-98");
    await svc.delete(item.id);
    return {sources:[],partial:false};
  },signal);
  assert.deepEqual(result,{personal:[],organization:[],partial:true});
  await assert.rejects(compareEvidence(svc,params,async()=>{throw Error("denied");},signal),/denied/);
});
test("explicit organizational codes never surface unrelated or partial matches",()=>{
  const docs=["VIOLET-987","violet-98","VIOLET-98"].map((text,i)=>
    ({id:String(i),text,title:"采购",room:"采购",part:0,space:"a",rev:1}));
  assert.deepEqual(relevantPassages("VIOLET-98",docs),[docs[2]]);
});
