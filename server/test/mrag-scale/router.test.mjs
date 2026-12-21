import assert from "node:assert/strict";
import test from "node:test";
import {createHash,randomBytes} from "node:crypto";
import {scaleRoute} from "../../demo/scale-router.mjs";

const key=randomBytes(32).toString("base64url"),sha="a".repeat(40);
const template="https://demo.ardelva.com/api/mrag-scale";
const digest=createHash("sha256").update(key).digest("hex");
const verifier=when=>[sha,when,digest].join(".");
const request=(headers={},url=template,body="{}")=>new Request(url,{
  method:"POST",headers:{"x-scale-ticket":key,...headers},body});
const env={SCALE_RELEASE:crypto.randomUUID(),DEMO_SSO:"on",DEMO_REVISION:sha,SCALE_VERIFIER:verifier(Date.now())};
test("Demo route binds revision, origin, credential, size and time before dispatch",async()=>{
  let calls=0;
  const binding={...env,SYNTHETIC:{fetch(){calls++;}}};
  assert.equal(await scaleRoute(new Request("https://demo.ardelva.com/api/health"),binding),null);
  for(const req of [new Request(template),request({"x-scale-ticket":""}),request({"x-scale-ticket":key.split("").reverse().join("")}),
     request({cookie:"fixture"}),request({authorization:"fixture"}),request({origin:"https://demo.ardelva.com"}),
     request({},template+"?x"),request({},template.replace("demo.","")),request({},template,"a".repeat(513))]){
    assert.equal((await scaleRoute(req,binding)).status,404);
  }
  for(const bad of [{SCALE_RELEASE:undefined},{SCALE_RELEASE:"invalid"},{DEMO_REVISION:"other"},{DEMO_SSO:"off"},{SCALE_VERIFIER:verifier(Date.now()-900000)},
    {SCALE_VERIFIER:verifier(Date.now()+90000)},{SCALE_VERIFIER:""},{SYNTHETIC:undefined}]){
    assert.equal((await scaleRoute(request(),{...binding,...bad})).status,404);
  }
  assert.equal(calls,0);
});
test("Demo forwards only a payload, never the ticket, headers or service errors",async()=>{
  let sent;
  const res=await scaleRoute(request({"x-test":"other"}),{...env,SYNTHETIC:{
    fetch(url,init){sent={url,init};return Response.json({ok:true},{headers:{"x-internal":"fixture"}});}
  }});
  assert.deepEqual(sent,{url:"https://synthetic/run",init:{method:"POST",body:"{}",headers:{"x-scale-release":env.SCALE_RELEASE}}});
  assert.equal(res.headers.get("cache-control"),"no-store");
  assert.equal(res.headers.has("x-internal"),false);
  assert.deepEqual(await res.json(),{ok:true});
  for(const [status,fetch] of [[503,()=>{throw Error("internal");}],[502,()=>new Response("internal",{status:403})]]){
    const bad=await scaleRoute(request(),{...env,SYNTHETIC:{fetch}});
    assert.equal(bad.status,status);
    assert.equal(await bad.text(),"");
  }
});

test("A release check only confirms the exact live pair and cannot contact a store",async()=>{
  const binding={...env,SYNTHETIC:{fetch:()=>assert.fail()}};
  const probe=(release,extra={})=>new Request(template,{method:"HEAD",
    headers:{"x-scale-release":release,...extra}});
  const ok=await scaleRoute(probe(env.SCALE_RELEASE),binding);
  assert.equal(ok.status,204);
  assert.equal(ok.headers.get("cache-control"),"no-store");
  assert.equal(ok.headers.has("x-scale-release"),false);
  for(const req of [probe(""),probe(crypto.randomUUID()),probe(env.SCALE_RELEASE,{cookie:"x"}),
    probe(env.SCALE_RELEASE,{"x-scale-ticket":key})]){
    assert.equal((await scaleRoute(req,binding)).status,404);
  }
  assert.equal((await scaleRoute(probe(env.SCALE_RELEASE),{...binding,SCALE_VERIFIER:verifier(Date.now()-900000)})).status,404);
});

import {ready,pathSample} from "./path.mjs";
test("deployment propagation and diagnostic samples cannot replace queries",async()=>{
  const codes=[204,404,204,204,204];
  const checks=await ready(env.SCALE_RELEASE,async(url,opts)=>{
    assert.equal(url,template);
    assert.equal(opts.method,"HEAD");
    assert.ok(!Object.hasOwn(opts.headers,"x-scale-ticket"));
    return new Response(null,{status:codes.shift()});
  },async()=>{});
  assert.equal(checks,5);
  await assert.rejects(ready(env.SCALE_RELEASE,async()=>new Response(null,{status:404}),async()=>{}));
  let calls=0;
  const data=await pathSample(async p=>{
    assert.equal(p.op,"path");
    assert.equal(p.user,(calls++)%50);
    return {path:true,pad:".".repeat(112)};
  },50,20,100);
  assert.equal(calls,100);
  assert.equal(data.samplesMs.length,100);
  assert.equal(data.p95,data.samplesMs.toSorted((a,b)=>a-b)[94]);
  await assert.rejects(pathSample(async()=>({found:true}),1,1,10));
  await assert.rejects(pathSample(()=>assert.fail(),10,50,100));
});

test("upgraded frames retain their user, order, release, expiry and single in-flight limit",async t=>{
  const sockets=[];
  class TestPair{
    constructor(){
      const handlers=new Map();
      this[0]={};
      this[1]={
        sent:[],closed:false,accept(){},
        addEventListener:(event,fn)=>handlers.set(event,fn),
        receive:value=>handlers.get("message")({data:JSON.stringify(value)}),
        send(data){this.sent.push(JSON.parse(data));},
        close(){this.closed=true;},
      };
      sockets.push(this[1]);
    }
  }
  const NativeResponse=globalThis.Response;
  const original=globalThis.WebSocketPair;
  globalThis.WebSocketPair=TestPair;
  globalThis.Response=class extends NativeResponse {
    constructor(body,init){
      if(init?.status===101){super();this.webSocket=init.webSocket;}
      else super(body,init);
    }
  };
  t.after(()=>{
    globalThis.Response=NativeResponse;
    if(original)globalThis.WebSocketPair=original;
    else delete globalThis.WebSocketPair;
  });
  let calls=0;
  const frame={id:1,input:{user:1,op:"query"}};
  const open=async (changes={})=>{
    const binding={...env,SYNTHETIC:{fetch:async()=>{calls++;return NativeResponse.json({found:true});}},...changes};
    const req=new Request(template,{headers:{"x-scale-ticket":key,"x-scale-user":"1",upgrade:"websocket"}});
    const r=await scaleRoute(req,binding);
    assert.ok(r.webSocket);
    return {ws:sockets.at(-1),binding};
  };
  for(const change of [
    {SCALE_RELEASE:crypto.randomUUID()},
    {DEMO_REVISION:"b".repeat(40)},
    {SCALE_VERIFIER:verifier(Date.now()-900000)},
    {DEMO_SSO:"off"},
  ]){
    const {ws,binding}=await open();
    Object.assign(binding,change);
    await ws.receive(frame);
    assert.ok(ws.closed && !ws.sent.length);
  }
  assert.equal(calls,0);
  const {ws}=await open();
  await ws.receive(frame);
  assert.equal(ws.sent.length,1);
  assert.equal(ws.sent[0].data.found,true);
  await ws.receive(frame);
  assert.ok(ws.closed);
  assert.equal(calls,1);
  const busy=(await open()).ws;
  await Promise.all([busy.receive(frame),busy.receive({...frame,id:2})]);
  assert.ok(busy.closed && !busy.sent.length);
  const revoked=await open({SYNTHETIC:{fetch:async()=>{
    revoked.binding.SCALE_RELEASE=crypto.randomUUID();
    return NativeResponse.json({found:true});
  }}});
  await revoked.ws.receive(frame);
  assert.ok(revoked.ws.closed && !revoked.ws.sent.length);
});
