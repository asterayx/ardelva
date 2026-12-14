// Local workerd only. Verify that the static module ABI works in a Worker,
// without compiling Wasm dynamically or enabling outbound access.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {Miniflare,convertV4MiniflareOptions} from "miniflare";

const root=fileURLToPath(new URL("../../src/rag/",import.meta.url));
const moduleName="shardSimd.wasm";
const built=await build({
  stdin:{contents:`
    import simd from "./shardSimd.wasm";
    import {ShardIndex,installShardSimd} from "./shardIndex";
    installShardSimd(simd);
    export default {
      fetch() {
        const index=new ShardIndex(1024);
        const q=Float32Array.from({length:1024},(_,i)=>Math.sin(1+i*17));
        const other=q.map(x=>-x);
        for(let i=1;i<=50000;i++) index.set(i,i%4===0?q:other);
        const allowed=id=>id>49980;
        const first=index.candidates(q,()=>true,3);
        const last=index.candidates(q,allowed,3);
        return Response.json({first,last,accelerated:index.accelerated,exact:index.exact,
          rows:index.size,bytes:index.bytes,denied:index.candidates(q,()=>false).length});
      }
    };
  `,resolveDir:root},
  external:["./"+moduleName], bundle:true,write:false,platform:"neutral",format:"esm",
});
const mf=new Miniflare(convertV4MiniflareOptions({
  modules:[
    {type:"ESModule",path:"index.mjs",contents:built.outputFiles[0].text},
    {type:"CompiledWasm",path:moduleName,contents:readFileSync(root+moduleName)}
  ],cf:false, compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  outboundService:()=>new Response(null,{status:403})
}));
try {
  await mf.ready;
  const res=await mf.dispatchFetch("https://synthetic.invalid/check");
  assert.equal(res.status,200);
  const r=await res.json();
  assert.equal(r.accelerated,true);
  assert.equal(r.exact,false);
  assert.equal(r.rows,50000);
  assert.equal(r.denied,0);
  assert(r.bytes<28*1024*1024);
  assert.deepEqual(r.first.map(h=>h.rowid),[4,8,12]);
  assert.deepEqual(r.last.map(h=>h.rowid),[49984,49988,49992]);
  assert(r.last.every(h=>h.score>.97));
  console.log(JSON.stringify(r));
} finally {await mf.dispose();}
