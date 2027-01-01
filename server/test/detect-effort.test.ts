import {test,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {detectEffort} from '../src/llm/detectEffort';
import {defaultProvider} from '../src/defaults';
const orig=globalThis.fetch;
afterEach(()=>{globalThis.fetch=orig;});
function mock(levels:string[],mode="normal"){
  let calls=0;
  globalThis.fetch=(async (_input:unknown,init:RequestInit)=>{
    calls++;
    const body=JSON.parse(String(init.body));
    assert.equal(body.max_tokens,1);
    assert.equal(init.redirect,"manual");
    assert.deepEqual(body.messages,[{role:"user",content:"Reply OK"}]);
    if(mode==="overload")return new Response("",{status:429});
    if(mode==="broken")return new Response("not json");
    if(mode==="other")return Response.json({error:{message:"invalid messages"}},{status:400});
    if(mode!=="ignore"&&!levels.includes(body.reasoning_effort))
      return Response.json({error:{message:"invalid reasoning_effort"}},{status:422});
    return Response.json({choices:[{message:{role:"assistant",content:"OK"}}]});
  }) as typeof fetch;
  return ()=>calls;
}
test("coalesces concurrent probes and isolates model, endpoint and credential",async()=>{
  const count=mock(["low","medium","xhigh"]);
  const p=defaultProvider("https://example.invalid/v1","one");
  const a=await Promise.all(Array.from({length:16},()=>detectEffort(p,"key",true)));
  assert(a.every(v=>v?.join()==="low,medium,xhigh"));
  assert.equal(count(),8);
  assert.deepEqual(await detectEffort(p,"key",false),a[0]);
  assert.deepEqual(await detectEffort(p,"key",true),a[0]);
  assert.equal(await detectEffort({...p,model:"two"},"key",false),undefined);
  assert.equal(await detectEffort({...p,baseURL:"https://else.invalid/v1"},"key",false),undefined);
  assert.equal(await detectEffort(p,"other",false),undefined);
  assert.equal(count(),8);
});
for (const mode of ["ignore","overload","broken","other","normal"]) test(mode,async()=>{
  const count=mock([],mode),p=defaultProvider("https://example.invalid/v1",mode);
  const result=await detectEffort(p,"k",true);
  assert.deepEqual(result,mode==="ignore"||mode==="normal"?[]:undefined);
  assert.deepEqual(await detectEffort(p,"k",true),result);
  assert.equal(count(),mode==="normal"?8:1);
});
test("refresh on expiry, retain last good result on temporary failure",async()=>{
  const now=Date.now;
  let dt=0;
  Date.now=()=>now()+dt;
  try {
    const p=defaultProvider("https://example.invalid/v1","changing");
    mock(["low"]);assert.deepEqual(await detectEffort(p,"k",true),["low"]);
    dt+=31*60000;
    mock([],"overload");assert.deepEqual(await detectEffort(p,"k",true),["low"]);
    dt+=65000;
    mock(["max"]);assert.deepEqual(await detectEffort(p,"k",true),["max"]);
  }finally{Date.now=now;}
});

test("provider probes respect the same private-host policy as chat", async () => {
  const count = mock(["low"]);
  const p = defaultProvider("http://127.0.0.1:12345/v1", "private");
  assert.equal(await detectEffort(p, "mock", true), undefined);
  assert.equal(count(), 0);
});

test("measured capabilities take precedence over official wire aliases", async () => {
  const { OpenAIClient } = await import("../src/llm/openai");
  const p = defaultProvider("https://api.mistral.ai/v1", "arbitrary");
  mock(["low", "medium"]);
  assert.deepEqual(await detectEffort(p, "mock", true), ["low", "medium"]);
  const sent: string[] = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)).reasoning_effort);
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  };
  await new OpenAIClient(p, "mock").complete({system:"", messages:[], tools:[], noStream:true, effort:"medium"});
  assert.deepEqual(sent, ["medium"]);
});
