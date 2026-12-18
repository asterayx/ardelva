// Local Demo artifact, real private models, fresh Miniflare DOs. No hosted data.
// npm run build && GITHUB_SHA=$(git rev-parse HEAD) node demo/build.mjs
// NO_PROXY=127.0.0.1,localhost node --use-env-proxy test/mrag-demo-workerd.mjs --live
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes,createHash } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { smoke } from "../demo/mrag-smoke.mjs";

assert.deepEqual(process.argv.slice(2),["--live"]);
const cfg=JSON.parse(readFileSync("dist/demo/wrangler.json"));
assert.equal(cfg.name,"ardelva-demo");
assert.equal(cfg.vars.DEMO_SSO,"on");
const revision=cfg.vars.DEMO_REVISION;
assert.match(revision,/^[a-f0-9]{40}$/);
const root=dirname(cfg.main);
const chunks=readdirSync(root,{recursive:true}).filter(f=>/\.(?:m?js|wasm)$/.test(f)).map(f=>join(root,f)).filter(p=>p!==cfg.main);
const token=randomBytes(32).toString("base64url");
const digest=createHash("sha256").update(token).digest("base64url");
const calls=[];
const worker=new Miniflare(convertV4MiniflareOptions({
  name:cfg.name,compatibilityDate:cfg.compatibility_date,compatibilityFlags:cfg.compatibility_flags,
  modulesRoot:root,modules:[cfg.main,...chunks].map(path=>({type:path.endsWith(".wasm")?"CompiledWasm":"ESModule",path})),
  host:"127.0.0.1",cf:false,
  bindings:{...cfg.vars,OIDC_CLIENT_SECRET:"synthetic",MASTER_KEY:"synthetic",
    DEMO_PROBE:[revision,Date.now(),digest].join(".")},
  durableObjects:Object.fromEntries(cfg.durable_objects.bindings.map(b=>[b.name,{className:b.class_name,useSQLite:true}])),
  r2Buckets:["FILES"],
  async outboundService(req) {
    const body=await req.text();
    if (req.method!=="POST" || !/^https:\/\/tg\.ardelva\.ai\/v1\/(embeddings|rerank|chat\/completions)$/.test(req.url)
        || body.includes(token) || !body.includes("青杉实验盒")) return new Response(null,{status:403});
    calls.push(new URL(req.url).pathname);
    const upstream=await fetch(req.url,{method:"POST",headers:{"content-type":"application/json"},body,
      redirect:"error",signal:AbortSignal.timeout(60000)});
    return new Response(upstream.body,{status:upstream.status,headers:{"content-type":upstream.headers.get("content-type")}});
  },
}));
const api=(url,opts)=>worker.dispatchFetch(url,opts);
try {
  for (const url of ["https://app.ardelva.com/api/me","https://demo.ardelva.com/api/orgs"]) {
    const res=await api(url,{headers:{authorization:"Bearer "+token}});
    assert.equal(res.status,401);
  }
  const status=[];
  const result=await smoke(token,revision,async(url,options)=>{
    const res=await api(url,options);
    status.push(res.status);
    return res;
  });
  console.log(JSON.stringify({local:true,revision,status,calls,result}));
  assert.ok(result.ok);
} finally { await worker.dispose(); }
