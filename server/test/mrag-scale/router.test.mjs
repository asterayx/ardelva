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
const env={DEMO_SSO:"on",DEMO_REVISION:sha,SCALE_VERIFIER:verifier(Date.now())};
test("Demo route binds revision, origin, credential, size and time before dispatch",async()=>{
  let calls=0;
  const binding={...env,SYNTHETIC:{fetch(){calls++;}}};
  assert.equal(await scaleRoute(new Request("https://demo.ardelva.com/api/health"),binding),null);
  for(const req of [new Request(template),request({"x-scale-ticket":""}),request({"x-scale-ticket":key.split("").reverse().join("")}),
     request({cookie:"fixture"}),request({authorization:"fixture"}),request({origin:"https://demo.ardelva.com"}),
     request({},template+"?x"),request({},template.replace("demo.","")),request({},template,"a".repeat(513))]){
    assert.equal((await scaleRoute(req,binding)).status,404);
  }
  for(const bad of [{DEMO_REVISION:"other"},{DEMO_SSO:"off"},{SCALE_VERIFIER:verifier(Date.now()-900000)},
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
  assert.deepEqual(sent,{url:"https://synthetic/run",init:{method:"POST",body:"{}"}});
  assert.equal(res.headers.get("cache-control"),"no-store");
  assert.equal(res.headers.has("x-internal"),false);
  assert.deepEqual(await res.json(),{ok:true});
  for(const [status,fetch] of [[503,()=>{throw Error("internal");}],[502,()=>new Response("internal",{status:403})]]){
    const bad=await scaleRoute(request(),{...env,SYNTHETIC:{fetch}});
    assert.equal(bad.status,status);
    assert.equal(await bad.text(),"");
  }
});
