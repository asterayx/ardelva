import {test} from "node:test";
import assert from "node:assert/strict";
import {scoreAnswer,evidenceIds,summary} from "./metrics.mjs";
import {fixture} from "./corpus.mjs";

test("来源修订、域、禁止状态与同一来源重复片段",()=>{
  const {documents,questions}=JSON.parse(fixture);
  const pool=new Map(documents.map(d=>[d.id,d]));
  const q=questions.find(q=>q.scope==="org");
  const id=q.gold[0],ref=pool.get(id);
  const hit={id,rev:ref.rev,text:ref.content,part:0};
  assert.deepEqual(evidenceIds(q,[hit,hit],pool),[id]);
  assert.throws(()=>evidenceIds(q,[{...hit,rev:3}],pool));
  assert.throws(()=>evidenceIds(q,[{...hit,text:"未授权"}],pool));
  assert.throws(()=>evidenceIds(q,[{...hit,part:1}],pool));
  assert.throws(()=>evidenceIds(questions[0],[hit],pool));
  for (const d of documents.filter(d=>!["owner","approved","note"].includes(d.policy))) {
    assert.throws(()=>evidenceIds(q,[{id:d.id,rev:d.rev,part:0,text:d.content}],pool));
  }
});

test("精确值及完整引用集合，禁止金额子串、重复、猜测或截断证据",()=>{
  const q={gold:["a","b"],answer:"35万元"};
  const check=(answer,citations)=>scoreAnswer(JSON.stringify({answer,citations}),q,["b","a"]);
  assert.ok(check(q.answer,["b","a"]).both);
  assert.ok(!check(q.answer,["a","a"]).both);
  assert.ok(!check("135万元",["a","b"]).both);
  assert.ok(!check("35万元",["b"]).both);
  assert.ok(!scoreAnswer("{}",q,[]).format);
  assert.ok(!scoreAnswer(JSON.stringify({answer:q.answer,citations:q.gold}),q,["a"]).both);
  assert.ok(scoreAnswer('{"answer":"资料不足","citations":[]}',{answer:"资料不足",gold:[]},[]).both);
});

test("覆盖率按正例分母计算，负题返回候选单独记录",()=>{
  const row=(gold,top)=>({gold,top,distractors:[],ms:1});
  const r=summary([row(["a","b"],["a"]),row(["c"],["c"]),row([],["d"])]);
  assert.equal(r.micro6,.6667);
  assert.equal(r.macro6,.75);
  assert.equal(r.multiComplete6,0);
  assert.equal(r.negativeNonempty,1);
  assert.equal(r.correctAbstention,null);
});

test("联网脚本的离线替身走过嵌入、重排、生成，禁用任何真实网络",async t=>{
  const urls=[];
  t.mock.method(globalThis,"fetch",async(url,opts)=>{
    const data=JSON.parse(opts.body);
    urls.push(url);
    assert.ok(!opts.body.includes("PRIVATE-"));
    if (url.endsWith("/embeddings")) return Response.json({data:data.input.map((_,index)=>({index,embedding:[.5,.5]}))});
    if (url.endsWith("/rerank")) return Response.json({results:data.documents.map((_,index)=>({index,score:1/(index+1)}))});
    assert.ok(url.endsWith("/chat/completions"));
    return Response.json({choices:[{message:{role:"assistant",content:'{"answer":"资料不足","citations":[]}'},finish_reason:"stop"}]});
  });
  let log;
  t.mock.method(console,"log",value=>{log=value;});
  const args=process.argv;
  try {
    process.argv=[...args.slice(0,2),"--live","--sample","--answers"];
    await import("./run.mjs");
  } finally { process.argv=args; }
  const {calls,all,failures}=JSON.parse(log);
  assert.ok(calls.embeddings>0);
  assert.equal(calls.rerank,16);
  assert.equal(calls.generation,16);
  assert.equal(all.partial,0);
  assert.equal(all.correctAbstention,1);
  assert.ok(failures.includes("incomplete"));
  assert.equal(urls.length,calls.embeddings+calls.rerank+calls.generation);
});
