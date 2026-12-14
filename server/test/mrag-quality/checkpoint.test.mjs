import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {checkpoints} from "./checkpoint.mjs";
test("preserve incorrect completions, isolate by revision, model and prompt, exclude HTTP failures",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"mrag-unit-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cfg={sha:"a".repeat(40),model:"synthetic",system:"rules"};
  const store=checkpoints(dir,cfg);
  const input={q:"synthetic",evidence:["a","b"]};
  const wrong="unparseable model reply";
  assert.equal(await store.answer(input,async()=>wrong),wrong);
  const again=checkpoints(dir,cfg);
  assert.equal(await again.answer(input,assert.fail),wrong);
  assert.equal(again.cached.generation,1);
  for(const change of [{sha:"b".repeat(40)},{model:"other"},{system:"other"}])
    assert.equal(await checkpoints(dir,{...cfg,...change}).answer(input,()=>"new"),"new");
  assert.equal(await store.answer({...input,evidence:["b","a"]},()=>"reordered"),"reordered");
  const body=JSON.stringify({documents:["synthetic"]});
  const miss=await store.request("rerank",body,()=>new Response(null,{status:530}));
  assert.equal(miss.status,530);
  await store.request("rerank",body,()=>Response.json({results:[{index:0,score:.2}],private:"test"}));
  const answer=await again.request("rerank",body,assert.fail);
  assert.deepEqual(await answer.json(),{results:[{index:0,score:.2}]});
});
