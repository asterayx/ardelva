// Local runtime check only. No API keys, no wrangler deploy, no remote host.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const size = Number(process.argv[2] || 1000);
const question = process.argv.includes("--question");
assert.ok(size >= 100 && size <= 50000 && size % 100 === 0);
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    contents: `
      import { DurableObject } from 'cloudflare:workers';
      import { createQuery, seed } from './fixture.mjs';
      export class Test extends DurableObject {
        async fetch(req) {
          const url = new URL(req.url);
          const domain = url.pathname.slice(1);
          const sql = this.ctx.storage.sql;
          if (url.searchParams.has('start')) {
            const start = +url.searchParams.get('start');
            this.ctx.storage.transactionSync(()=>seed(sql,domain,start,100));
            return Response.json({bytes:sql.databaseSize});
          }
          this.query ??= createQuery(sql,domain,${size},false,false,${question});
          return Response.json(await this.query(+url.searchParams.get('i')));
        }
      }
      export default {fetch(req,env){return env.TEST.getByName(new URL(req.url).pathname).fetch(req)}};
    `,
  },
  bundle: true, write:false, platform:"neutral", format:"esm", mainFields:["module","main"],
  external:["cloudflare:*","node:*"],
});
const mf = new Miniflare(convertV4MiniflareOptions({
  cf:false, modules:true, compatibilityDate:"2026-11-01", compatibilityFlags:["nodejs_compat"],
  durableObjects:{TEST:{ className:"Test",useSQLite:true }},script:outputFiles[0].text,
  outboundService:()=>new Response("disabled",{status:403}),
}));
try {
  for(const domain of ["personal","org"]) {
    const call = async query => {
      const res=await mf.dispatchFetch("http://localhost/"+domain+"?"+query);
      if(!res.ok)throw Error((await res.text()).slice(0,500));
      return res.json();
    };
    let bytes;
    for(let start=0;start<size;start+=100) ({bytes}=await call("start="+start));
    const start=performance.now();
    const first=await call("i=0");
    const firstMs=performance.now()-start;
    const levels=[];
    let offset=1;
    for(const n of [1,10,50]){
      const began=performance.now();
      const batch=await Promise.all(Array.from({length:n},async()=>{
        const result=await call("i="+offset++);
        return {...result,ms:Math.round(performance.now()-began)};
      }));
      const sorted=batch.map(r=>r.ms).sort((a,b)=>a-b);
      levels.push({n,missed:batch.filter(r=>!r.found).length,partial:batch.filter(r=>r.partial).length,
        p50:sorted[Math.ceil(n*.5)-1],p95:sorted[Math.ceil(n*.95)-1],p99:sorted[Math.ceil(n*.99)-1]});
    }
    console.log(JSON.stringify({runtime:"local-miniflare",domain,size,bytes,first,...(question ? {question} : {}),
      firstMs:Math.round(firstMs),levels}));
    if(!first.found || first.partial || levels.some(s=>s.missed || s.partial))process.exitCode=1;
  }
}finally{ await mf.dispose(); }
