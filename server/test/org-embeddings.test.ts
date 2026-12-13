import test from "node:test";
import assert from "node:assert/strict";
import { DocumentEmbeddings, type Passage } from "../src/org/knowledge";

const doc: Passage = {id:"a", rev:1, part:0, title:"预算", text:"83 万元", room:"全员", space:"s"};
const other = {...doc, id:"b", text:"36 万元"};

test("同组织同版本并发只计算一次文档向量，完成后不缓存",async()=>{
  const pending = new DocumentEmbeddings();
  let calls = 0;
  const client = {async embed(texts:string[]) {
    calls++;
    assert.deepEqual(texts,["预算\n83 万元"]);
    return [new Float32Array([0,1])];
  }};
  const run = () => pending.run(1,"model",[{...doc}],client);
  const results = await Promise.all(Array.from({length:10},run));
  assert.equal(calls,1);
  assert.equal(new Set(results).size,1);
  await run();
  assert.equal(calls,2);
});

test("不同组织、授权文档、顺序、版本、模型或配置不可复用在途请求",async()=>{
  const pending = new DocumentEmbeddings();
  let calls = 0;
  const client = {async embed(texts:string[]) {
    calls++;
    return texts.map(()=>new Float32Array([1]));
  }};
  const run = (docs:Passage[]) => pending.run(1,"model",docs,client);
  await Promise.all([
    run([doc]), run([doc,other]), run([other,doc]), run([{...doc,rev:2}]),
    run([{...doc,space:"another"}]), run([{...doc,part:1}]), run([{...doc,title:"调整"}]),
    pending.run(2,"model",[doc],client),pending.run(1,"new-model",[doc],client),
    new DocumentEmbeddings().run(1,"model",[doc],client),run([]),
  ]);
  assert.equal(calls,10);
});

test("上游失败后允许重试，不将失败或空批次作为成功结果持久化", async()=>{
  const pending = new DocumentEmbeddings();
  let calls = 0;
  const client = {async embed() {
    if (++calls === 1) throw Error("busy");
    return [new Float32Array([1])];
  }};
  const run = () => pending.run(1,"model",[doc],client);
  const results = await Promise.allSettled([run(),run()]);
  assert.ok(results.every(r=>r.status==="rejected"));
  assert.equal((await run()).vectors.length,1);
  assert.equal(calls,2);
});
