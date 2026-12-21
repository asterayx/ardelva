// Direct local workerd integration. No public routes, credentials or outbound calls.
import { build } from "esbuild";
import { Miniflare,convertV4MiniflareOptions } from "miniflare";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const {outputFiles}=await build({
  stdin:{resolveDir:fileURLToPath(new URL(".",import.meta.url)),
    contents:`export {BenchStore} from "./store.mjs";
      export {RetrievalShard} from "../../src/rag/retrievalShard.ts";
      export default {fetch(){return new Response(null,{status:404})}};`},
  bundle:true,write:false,platform:"neutral",format:"esm",mainFields:["module","main"],
  external:["cloudflare:*","node:*"],
});
let outbound=0;
const mf=new Miniflare(convertV4MiniflareOptions({
  cf:false,modules:true,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{BENCH:{className:"BenchStore",useSQLite:true},SHARDS:{className:"RetrievalShard",useSQLite:true}},
  script:outputFiles[0].text,outboundService:()=>{outbound++;return new Response(null,{status:403});},
}));
try {
  const ns=await mf.getDurableObjectNamespace("BENCH");
  for(const [domain,user,size] of [["personal",0,400],["personal",1,400],["org",0,3000]]) {
    const stub=ns.get(ns.idFromName(domain+user));
    async function post(op,index=0,actor=user) {
      const response=await stub.fetch("https://local.invalid/",{method:"POST",
        body:JSON.stringify({op,domain,user:actor,index,size})});
      if(!response.ok)throw Error("HTTP "+response.status);
      return response.json();
    }
    async function pages(op,max) {
      for(let i=1;i<=max;i++) {
        const result=await post(op);
        if(result.done===true) return {...result,steps:i};
        assert.equal(result.done,false);
      }
      throw Error("incomplete "+op);
    }
    assert.equal((await pages("seed",20)).cursor,size);
    assert.equal((await post("seed")).cursor,size);
    const prep=await pages("prepare",3);
    assert.equal(prep.steps,domain==="org"?2:1);
    const {count,ok}=await post("verify");
    assert.equal(count,size);
    assert.equal(ok,true);
    for(let i=0;i<3;i++){
      const q=await post("query",i,domain==="org"?i:user);
      assert.ok(q.found && !q.partial && !q.forbidden,JSON.stringify(q));
    }
    const probe=await pages("revoke",3);
    assert.equal(probe.steps,prep.steps);
    assert.ok(probe.before && probe.denied && probe.restored && !probe.forbidden);
    const write=await pages("write",3);
    const rebuild=await pages("rebuild",3);
    assert.ok(write.ok && rebuild.ok);
    assert.equal((await post("verify")).ok,true);
    assert.equal((await post("clear")).ok,true);
    console.log(JSON.stringify({domain,user,count,prepare:prep.steps,queries:3,probe,write,rebuild}));
  }
  assert.equal(outbound,0);
  console.log(JSON.stringify({ok:true,outbound}));
} finally { await mf.dispose(); }
