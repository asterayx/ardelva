// Local SQLite Durable Object only. Static Wasm binding; no remote host.
import { build } from "esbuild";
import { Miniflare,convertV4MiniflareOptions } from "miniflare";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const size=Number(process.argv[2]??50000), samples=Number(process.argv[3]??20);
assert.ok(Number.isInteger(size) && size>=1000 && size<=50000 && size%500===0);
assert.ok(Number.isInteger(samples) && samples>=4 && samples<=100);
const moduleName="personalSimd.wasm";
const {outputFiles} = await build({
  stdin:{
    resolveDir:fileURLToPath(new URL(".",import.meta.url)),
    contents:`
      import { DurableObject } from "cloudflare:workers";
      import mod from "./personalSimd.wasm";
      import { point,query } from "./personal-vectors.mjs";
      import { installPersonalSimd, personalSimd } from "../../src/memory/personalSimd.ts";
      import { ChunkCandidates } from "../../src/memory/candidates.ts";
      const sig="synthetic-1024";
      export class Store extends DurableObject {
        async fetch(req) {
          const params=new URL(req.url).searchParams;
          const sql=this.ctx.storage.sql;
          if (params.has("start")) {
            const start=Number(params.get("start"));
            this.ctx.storage.transactionSync(()=>{
              if (!start) sql.exec("CREATE TABLE memory_chunks(source TEXT,conv_id TEXT,embed_sig TEXT,embedding BLOB); CREATE INDEX conv ON memory_chunks(conv_id);");
              for (let i=start;i<start+500;i++) {
                const conv=i%5<2;
                sql.exec("INSERT INTO memory_chunks VALUES(?,?,?,?)",
                  conv ? "conversation" : i%5===2 ? "document" : "note",
                  conv ? i%5===0?"A":"B" : null,sig,point(i).buffer);
              }
            });
            return Response.json({bytes:sql.databaseSize});
          }
          const mode=params.get("mode");
          const i=Number(params.get("i"));
          const scope=["all","documents","conversations","all"][i%4];
          const exclude=i%4===2?"A":null;
          this.tested ??= new ChunkCandidates(sql);
          this.reference ??= new ChunkCandidates(sql);
          const active=installPersonalSimd(mode==="simd"?mod:undefined);
          let projected=0;
          if (active) {
            const kernel=personalSimd(), original=kernel.project.bind(kernel);
            kernel.project=(codes,scales,allowed,count)=>{
              projected+=count;
              return original(codes,scales,allowed,count);
            };
          }
          const lexical = new Map([[17,-1],[34,-1],[411,-1]]);
          const result=(mode==="reference"?this.reference:this.tested)
            .vectors(query(i),sig,scope,exclude,mode!=="reference",lexical);
          return Response.json({result,lexical:[...lexical],projected,scope,exclude,active});
        }
      }
      export default {fetch(req,env){return env.STORE.getByName("synthetic").fetch(req)}};
    `,
  },
  bundle:true,write:false,platform:"neutral",format:"esm",mainFields:["module","main"],
  external:["cloudflare:*","node:*","./"+moduleName],
});
const mf = new Miniflare(convertV4MiniflareOptions({
  modules:[
    {type:"ESModule",path:"worker.mjs",contents:outputFiles[0].text},
    {type:"CompiledWasm",path:moduleName,contents:readFileSync(new URL("../../src/memory/"+moduleName,import.meta.url))},
  ],cf:false,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{STORE:{className:"Store",useSQLite:true}},
  outboundService:()=>new Response("disabled",{status:403}),
}));
const round = n=>+n.toFixed(2);
async function call(query) {
  const start=performance.now();
  const res=await mf.dispatchFetch("http://localhost/?"+query);
  if (!res.ok) throw Error((await res.text()).slice(0,500));
  const body=await res.json();
  return {...body,ms:round(performance.now()-start)};
}
const emit=value=>console.log(JSON.stringify(value));
try {
  let bytes;
  for(let i=0;i<size;i+=500) ({bytes}=await call("start="+i));
  const first=await call("mode=simd&i=101");
  assert.ok(first.active && first.projected===size*3/5);
  emit({phase:"first",runtime:"local-workerd",size,samples,bytes,ms:first.ms});
  const times={reference:[],js:[],simd:[]};
  let exact=0,faster=0;
  for(let i=0;i<samples;i++) {
    const pair={};
    for (const mode of i%2?["simd","js","reference"]:["reference","js","simd"]) {
      pair[mode]=await call("i="+i+"&mode="+mode);
      times[mode].push(pair[mode].ms);
    }
    const {reference,js,simd}=pair;
    const {scope,exclude,projected}=simd;
    assert.equal(simd.active,true);
    assert.equal(js.active,false);
    assert.equal(projected,[size,size*3/5,size/5,size][i%4]);
    assert.deepEqual(simd.result,reference.result);
    assert.deepEqual(js.result,reference.result);
    assert.deepEqual(simd.lexical,reference.lexical);
    assert.deepEqual(js.lexical,reference.lexical);
    exact++;
    if (simd.ms<js.ms) faster++;
    emit({phase:"hot",i,scope,exclude,projected,top:simd.result.length,reference:reference.ms,js:js.ms,simd:simd.ms});
  }
  const timing={};
  for (const [key,v] of Object.entries(times)) {
    v.sort((a,b)=>a-b);
    const q=p=>v[Math.ceil(v.length*p)-1];
    timing[key]={p50:q(.5),p95:q(.95),p99:q(.99)};
  }
  emit({phase:"summary",samples,exact,faster,timing});
} finally { await mf.dispose(); }
