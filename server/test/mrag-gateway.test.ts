import { test } from "node:test";
import assert from "node:assert/strict";
import { installApiTracking, withApiLabel, withApiSink, type ApiCall } from "../src/apilog";
import { probeGatewayFetch, withProbeGateway } from "../src/probeGateway";

const root = "https://tg.ardelva.ai/v1";
const path = root + "/embeddings";
const post = { method: "POST" };
const secret = "private-material";
const headers = (origin = "34", status = "200", region = "HKG") => ({
  "x-gw-origin-ttfb-ms":origin, "x-gw-origin-status":status, "x-gw-cf-colo":region,
  "x-secret":secret,
});

test("gateway observes header arrival only within its own async scope", async () => {
  const reply = async () => new Response(secret, { headers:headers() });
  assert.equal(probeGatewayFetch(reply),reply);
  const result = await Promise.all(["embeddings","rerank","chat/completions"].map(route =>
    withProbeGateway(async snapshot => {
      assert.deepEqual(snapshot(),[]);
      const request = new Request(root + "/" + route,{ ...post,headers:{ authorization:secret },body:secret });
      const response = await probeGatewayFetch(reply)(request);
      assert.equal(response.bodyUsed,false);
      assert.equal(request.bodyUsed,false);
      assert.equal(snapshot().length,1);
      const [s] = snapshot();
      assert.ok(Number.isSafeInteger(s.ttfbMs) && s.ttfbMs >= 0);
      assert.deepEqual(s,{kind:s.kind,ttfbMs:s.ttfbMs,originMs:34,colo:"HKG",ok:true});
      assert.equal(await response.text(),secret);
      s.ok=false;
      assert.equal(snapshot()[0].ok,true);
      assert.ok(!JSON.stringify(snapshot()).includes(secret));
      return s.kind;
    })));
  assert.deepEqual(result,["embedding","rerank","llm"]);
});

test("only exact private model HTTPS POST endpoints count", async () => {
  let reads=0;
  const fake = async () => {
    const response = new Response();
    Object.defineProperty(response,"headers",{get(){ reads++;return new Headers(headers()); }});
    return response;
  };
  await probeGatewayFetch(fake)(path,post);
  const scoped = withProbeGateway(() => probeGatewayFetch(fake));
  await scoped(path,post);
  await withProbeGateway(async snapshot => {
    await scoped(path,post);
    const send = probeGatewayFetch(fake);
    for (const url of [path+"?",path+"?secret",path+"#fragment",path+"/",root+"/messages",
      path.replace("https:","http:"),path.replace(".ai/",".ai.example/"),
      path.replace(".ai/",".ai:8080/"),path.replace("//","//user@")]) await send(url,post);
    await send(path);
    await send(new Request(path,post),{method:"PUT"});
    await probeGatewayFetch(fake,"llm")(path,post);
    assert.deepEqual(snapshot(),[]);
    assert.equal(reads,0);
  });
});

test("only bounded decimal times, matching statuses and three-letter uppercase colos survive",async () => {
  await withProbeGateway(async snapshot => {
    async function sample(origin:string,status:string,colo:string){
      const response = new Response(null,{status:200,headers:headers(origin,status,colo)});
      await probeGatewayFetch(async()=>response)(new URL(path),post);
      return snapshot().at(-1)!;
    }
    for(const s of ["","-1","+1","01","123.0","2e2","60001","9999999","a","1, 2"]){
      assert.equal((await sample(s,"200","HKG")).originMs,null);
    }
    for(const status of ["","0200","201","200 OK","200, 200"]) {
      assert.equal((await sample("30",status,"HKG")).originMs,null);
    }
    for(const colo of ["","IAD,MIA","CM","iad","GC4","ABCD","X-H"]) {
      assert.equal((await sample("30","200",colo)).colo,null);
    }
    for(const n of [0,1,60000]) assert.equal((await sample(String(n),"200","CMH")).originMs,n);
    for(const redirect of [false,true]){
      const r = new Response(null,redirect ? {headers:headers()} : {});
      if(redirect) Object.defineProperty(r,"redirected",{value:true});
      await probeGatewayFetch(async()=>r)(path,post);
      const s=snapshot().at(-1)!;
      assert.equal(s.originMs,null);
      assert.equal(s.colo,null);
      assert.equal(s.ok,!redirect);
    }
  });
});

test("API log records attempts normally without retaining any gateway fields",async () => {
  const prior=globalThis.fetch;
  const calls: ApiCall[]=[];
  const failure=Error(secret);
  let attempt=0;
  globalThis.fetch=async()=>{
    if(++attempt===1)throw failure;
    const status=attempt===2 ? 429 : 200;
    return new Response(null,{status,headers:headers("23",String(status),"LAX")});
  };
  try{
    installApiTracking();
    await withApiSink({record:c=>calls.push(c)},()=>withProbeGateway(async snapshot=>{
      await assert.rejects(fetch(path,post),e=>e===failure);
      await withApiLabel({kind:"rerank"},()=>fetch(root+"/rerank",post));
      await withApiLabel({kind:"llm"},()=>fetch(root+"/chat/completions",post));
      const timings=snapshot();
      assert.deepEqual(timings.map(({ttfbMs,...s})=>s),[
        {kind:"embedding",originMs:null,colo:null,ok:false},
        {kind:"rerank",originMs:23,colo:"LAX",ok:false},
        {kind:"llm",originMs:23,colo:"LAX",ok:true},
      ]);
      assert.deepEqual(calls.map(c=>c.status),[0,429,200]);
      assert.doesNotMatch(JSON.stringify(calls),/originMs|colo|LAX|x-gw-|private-material/);
    }));
  }finally{globalThis.fetch=prior;}
});
