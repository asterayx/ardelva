// Offline rehearsal. Real built Worker, disposable stores, no Internet egress.
// Do not export the events as live evidence.
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {dirname,join} from "node:path";
import {randomBytes,createHash} from "node:crypto";
import {Miniflare,convertV4MiniflareOptions} from "miniflare";
import {run} from "./run.mjs";
import {inspect} from "./report.mjs";

// Optional read-only gateway checkout. Import the exact bytes audited here.
// Always replace the origin transport. No credentials or cloud bindings.
const source=process.argv[2] && readFileSync(process.argv[2]);
if(source)assert.equal(createHash("sha256").update(source).digest("hex"),
  "7e1aedc59fcb7061f0f7b148ea4e50a88a101569f1fcf69535c3ab05253fa041");
const proxy=source && (await import("data:text/javascript;base64,"+source.toString("base64"))).handleRequest;
const cfg=JSON.parse(readFileSync("dist/demo/wrangler.json"));
assert.equal(cfg.name,"ardelva-demo");
const root=dirname(cfg.main),revision=cfg.vars.DEMO_REVISION;
const chunks=readdirSync(root,{recursive:true}).filter(f=>/\.(?:m?js|wasm)$/.test(f)).map(f=>join(root,f)).filter(p=>p!==cfg.main);
const tokens=Array.from({length:50},()=>randomBytes(32).toString("base64url"));
const issued=Date.now();
const hashes=tokens.map(token=>createHash("sha256").update(token).digest("base64url"));
const counts={embed:0,rerank:0,ask:0,blocked:0};
const topic=s=>s.includes("青杉实验盒");
const worker=new Miniflare(convertV4MiniflareOptions({
  name:cfg.name,compatibilityDate:cfg.compatibility_date,compatibilityFlags:cfg.compatibility_flags,
  modulesRoot:root,modules:[cfg.main,...chunks].map(path=>({type:path.endsWith(".wasm")?"CompiledWasm":"ESModule",path})),
  host:"127.0.0.1",cf:false,
  bindings:{...cfg.vars,OIDC_CLIENT_SECRET:"synthetic",MASTER_KEY:"synthetic",
    DEMO_PROBE:[revision,issued,hashes.join(",")].join(".")},
  durableObjects:Object.fromEntries(cfg.durable_objects.bindings.map(b=>[b.name,{className:b.class_name,useSQLite:true}])),
  r2Buckets:["FILES"],
  async outboundService(req){
    if(!proxy)return synthetic(req);
    const url=new URL(req.url);
    assert.equal(url.origin,"https://tg.ardelva.ai");
    const copy=new Request(req.url,{method:req.method,body:await req.text(),headers:req.headers});
    Object.defineProperty(copy,"cf",{value:{colo:"TST"}});
    return proxy(copy,{}, {}, {fetch:async(target,init)=>{
      assert.equal(target,"https://t.asteraix.com"+url.pathname);
      return synthetic(new Request(req.url,init));
    }});
  }
}));
async function synthetic(req){
    const text=await req.text();
    if(req.method==="POST" && text.includes("合成样本") && !tokens.some(t=>text.includes(t))){
      const body=JSON.parse(text);
      if(req.url==="https://tg.ardelva.ai/v1/embeddings"){
        counts.embed++;
        return Response.json({data:body.input.map((s,index)=>({index,embedding:topic(s)?[1,0]:[0,1]}))});
      }
      if(req.url==="https://tg.ardelva.ai/v1/rerank"){
        counts.rerank++;
        return Response.json({results:body.documents.map((s,index)=>({index,relevance_score:topic(body.query)===topic(s)?1:0}))});
      }
      if(req.url==="https://tg.ardelva.ai/v1/chat/completions" && !body.tools?.length){
        counts.ask++;
        const content=text.match(/(?:QS|YS)[A-F0-9]{8}/)?.[0];
        const chunk={choices:[{delta:{content},finish_reason:"stop"}]};
        return new Response("data: "+JSON.stringify(chunk)+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
      }
    }
    counts.blocked++;
    return new Response(null,{status:403});
}
try{
  const events=[],gateway=[];
  const ok=await run({tokens,issued,revision,request:(url,opts)=>worker.dispatchFetch(url,opts),emit:r=>events.push(r),emitGateway:r=>gateway.push(r)});
  console.log(JSON.stringify({offline:true,withGateway:!!proxy,counts,diagnosticRows:gateway.length,firstFailure:events.find(e=>e.ok===false),end:events.at(-1)}));
  assert.ok(ok);
  inspect(events);
  assert.equal(gateway.length,500);
  for(const [index,row] of gateway.entries()){
    assert.equal(row.index,index);
    assert.deepEqual(row.calls.map(c=>c.kind),["embedding","rerank","llm"]);
    assert.ok(row.calls.every(c=>c.ok && (proxy ? c.colo==="TST" && c.originMs!==null : c.colo===null && c.originMs===null)));
  }
  assert.equal(counts.ask,500);
  assert.equal(counts.rerank,500);
  assert.ok(counts.embed>=600);
  assert.equal(counts.blocked,0);
}finally{await worker.dispose();}
