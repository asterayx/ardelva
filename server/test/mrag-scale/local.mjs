import {Miniflare,convertV4MiniflareOptions} from "miniflare";
import {bundle} from "./bundle.mjs";
import {drive} from "./drive.mjs";
const mf=new Miniflare(convertV4MiniflareOptions({
  modules:true,cf:false,compatibilityDate:"2026-11-01",compatibilityFlags:["nodejs_compat"],
  durableObjects:{STORES:{className:"BenchStore",useSQLite:true},SHARDS:{className:"RetrievalShard",useSQLite:true}},
  bindings:{RUN:crypto.randomUUID(),ALLOW_FULL:"on"},script:await bundle(),
  outboundService:()=>new Response(null,{status:403}),
}));
try {
  await mf.ready;
  const result=await drive(async (body,signal)=>{
    const res=await mf.dispatchFetch("https://synthetic/run",{method:"POST",body:JSON.stringify(body),signal});
    if(!res.ok)throw Error("local stage "+body.op+" "+res.status+" "+(await res.text()).slice(0,220));
    return res.json();
  },process.argv[2],(event,data)=>console.log(JSON.stringify({event,data})));
  if(!result.ok)process.exitCode=1;
}finally{await mf.dispose();}
