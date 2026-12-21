// Local-only DO rotation. Exercise the same Chinese question pattern across
// independent owners and count full reads, including accidental cache churn.
import { build } from "esbuild";
import { Miniflare,convertV4MiniflareOptions } from "miniflare";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const users=10, size=Number(process.argv[2]??1000), samples=100;
assert.ok(Number.isInteger(size) && size>=1000 && size<=10000 && size%200===0);
const {outputFiles} = await build({
  stdin:{
    resolveDir:fileURLToPath(new URL(".",import.meta.url)),
    contents:`
      import { DurableObject } from "cloudflare:workers";
      import { seed } from "./fixture.mjs";
      import { MemoryDB } from "../../src/memory/db.ts";
      import { MemoryService } from "../../src/memory/service.ts";
      import { emptyConfig } from "../../src/types.ts";
      const config=emptyConfig();
      config.services=[{id:"fixture",model:"Qwen3-Embedding-8B",kind:"openaiEmbedding",
        name:"local",extraHeaders:"",baseURL:"https://example.invalid",dimensions:1024}];
      export class Store extends DurableObject {
        scans=0;
        async fetch(req) {
          const url=new URL(req.url);
          const sql=this.ctx.storage.sql;
          const base=Number(url.pathname.slice(1))*100000;
          if (url.searchParams.has("start")) {
            const start=Number(url.searchParams.get("start"));
            this.ctx.storage.transactionSync(()=>{
              if (!start) new MemoryDB(sql).init();
              seed(sql,"personal",base+start,200);
            });
            return Response.json({done:true});
          }
          const target=base+(Number(url.searchParams.get("i"))*7919+17)%${size};
          if (!this.reader) {
            this.reader=new MemoryService({
              sql:{exec:(query,...args)=>{
                if (query.includes("rowid>? AND embed_sig=") && args[0]===0) this.scans++;
                return sql.exec(query,...args);
              }},experimentalQwenIndex:true,config:()=>config,secret:async()=>"",
              timeZone:()=>"UTC",changed(){},note(){},
            });
            this.reader.init();
          }
          const before=this.scans;
          const query="MRC"+String(target).padStart(7,"0")+" 对应的验收回款节点是什么？";
          const {hits,degraded}=await this.reader.search(query,{useRerank:false,limit:6});
          const valid=hits.every(h=>{
            const key=Number(h.chunk?.id.slice(1));
            return key>=base && key<base+${size};
          });
          const found=hits.some(h=>h.chunk?.id==="c"+target && h.vector>0.99);
          return Response.json({ok:valid && found && !degraded,scans:this.scans-before});
        }
      }
      export default {fetch(req,env){return env.STORE.getByName(new URL(req.url).pathname).fetch(req)}};
    `,
  },
  bundle:true,write:false,platform:"neutral",format:"esm",mainFields:["module","main"],
  external:["cloudflare:*","node:*"],
});
const mf = new Miniflare(convertV4MiniflareOptions({
  modules:true,cf:false,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{STORE:{className:"Store",useSQLite:true}},script:outputFiles[0].text,
  outboundService:()=>new Response("disabled",{status:403}),
}));
async function call(user,query) {
  const res=await mf.dispatchFetch("http://localhost/"+user+"?"+query);
  if (!res.ok) throw Error((await res.text()).slice(0,500));
  return res.json();
}
try {
  for (let user=0;user<users;user++) {
    for (let i=0;i<size;i+=200) assert.ok((await call(user,"start="+i)).done);
  }
  for (const [phase,n] of [["first",users],["hot",samples]]) {
    const times=[];
    let scans=0, failures=0;
    for (let i=0;i<n;i++) {
      const start=performance.now();
      const result=await call(i%users,"i="+(phase==="hot"?i+users:i));
      times.push(performance.now()-start);
      scans+=result.scans;
      if (!result.ok) failures++;
    }
    times.sort((a,b)=>a-b);
    const pct=p=>+times[Math.ceil(n*p)-1].toFixed(2);
    console.log(JSON.stringify({phase,users,size,n,scans,failures,p50:pct(.5),p95:pct(.95),p99:pct(.99)}));
    assert.equal(failures,0);
    assert.equal(scans,phase==="first"?users:0);
  }
} finally { await mf.dispose(); }
