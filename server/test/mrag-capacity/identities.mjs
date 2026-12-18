// 50 isolated UserAgent objects in the local Demo build. This is an isolation
// regression with a tiny corpus and deterministic model doubles, not a load SLA.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes,createHash } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
const cfg=JSON.parse(readFileSync("dist/demo/wrangler.json"));
assert.equal(cfg.name,"ardelva-demo");
const root=dirname(cfg.main);
const chunks=readdirSync(root,{recursive:true}).filter(f=>/\.(?:m?js|wasm)$/.test(f)).map(f=>join(root,f)).filter(p=>p!==cfg.main);
const users=Array.from({length:50},(_,i)=>({
  id:"local-synthetic-"+i, token:randomBytes(32).toString("base64url"), text:"合成青杉交接编号为 TEST"+(10000+i),
}));
const verified=Object.fromEntries(users.map(u=>[createHash("sha256").update(u.token).digest("base64url"),u.id]));
const count={embedding:0,rerank:0,blocked:0};
const worker=new Miniflare(convertV4MiniflareOptions({
  name:cfg.name,compatibilityDate:cfg.compatibility_date,compatibilityFlags:cfg.compatibility_flags,
  modulesRoot:root,modules:[cfg.main,...chunks].map(path=>({type:path.endsWith(".wasm")?"CompiledWasm":"ESModule",path})),
  host:"127.0.0.1",cf:false,
  bindings:{...cfg.vars,OIDC_CLIENT_SECRET:"synthetic",MASTER_KEY:"synthetic",AUTH_TOKEN_DIGESTS:JSON.stringify(verified)},
  durableObjects:Object.fromEntries(cfg.durable_objects.bindings.map(b=>[b.name,{className:b.class_name,useSQLite:true}])),
  r2Buckets:["FILES"],
  async outboundService(req) {
    const body=await req.json();
    if(req.url==="https://tg.ardelva.ai/v1/embeddings"){
      count.embedding++;
      return Response.json({data:body.input.map((_,index)=>({index,embedding:[1,0]}))});
    }
    if(req.url==="https://tg.ardelva.ai/v1/rerank" && body.documents.length===1){
      count.rerank++;
      return Response.json({results:[{index:0,relevance_score:1}]});
    }
    count.blocked++;
    return new Response(null,{status:403});
  },
}));
const api=async (user,path,body)=>{
  const res=await worker.dispatchFetch("https://demo.ardelva.com/api/"+path,{
    method:body?"POST":"GET",headers:{authorization:"Bearer "+user.token,"content-type":"application/json"},
    body:body && JSON.stringify(body),redirect:"error",
  });
  assert.equal(res.status,200);
  return res.json();
};
try {
  for(let i=0;i<50;i+=5) await Promise.all(users.slice(i,i+5).map(async u=>{
    assert.equal((await api(u,"me")).userId,u.id);
    const item=await api(u,"memory",{content:u.text,core:false});
    assert.equal(item.content,u.text);
  }));
  const levels=[];
  for(const n of [1,10,50]){
    const start=performance.now();
    const times=await Promise.all(users.slice(0,n).map(async u=>{
      const {hits,degraded}=await api(u,"memory/search",{query:"合成青杉交接编号",scope:"memories",limit:10});
      assert.ok(!degraded);
      assert.deepEqual(hits.map(h=>h.memory.content),[u.text]);
      assert.ok(hits[0].vector>0 && hits[0].rerank===1);
      return Math.round(performance.now()-start);
    }));
    times.sort((a,b)=>a-b);
    levels.push({users:n,verified:times.length,p50ms:times[Math.ceil(n*.5)-1],p95ms:times[Math.ceil(n*.95)-1]});
  }
  assert.equal(count.blocked,0);
  console.log(JSON.stringify({revision:cfg.vars.DEMO_REVISION,runtime:"local-miniflare",realModels:false,
    factsPerUser:1,users:users.length,count,levels}));
} finally { await worker.dispose(); }
