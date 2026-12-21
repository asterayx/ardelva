// Standalone, non-routable Demo benchmark worker. Never import the synthetic
// embedding adapter into the application Worker (it patches a prototype).
export {BenchStore} from "./store.mjs";
export {RetrievalShard} from "../../src/rag/retrievalShard.ts";
const stages={smoke:[1,1000,5000],isolation:[50,1000,5000],pilot:[10,10000,50000],full:[50,50000,500000]};
export function createWorker(probe) {
  return {async fetch(req,env) {
    if(req.method!=="POST" || new URL(req.url).pathname!=="/run" || !env.RUN)
      return new Response(null,{status:404});
    if(env.PURPOSE==="mrag-demo-synthetic-v1" && req.headers.get("x-scale-release")!==env.RUN)
      return new Response(null,{status:409});
    const {stage,domain,user=0,index=0,phase,op,size}=await req.json();
    if(op==="path" && probe && Number.isSafeInteger(user) && user>=0 && user<50){
      // Diagnostic response only. Never shaped like a successful query.
      return Response.json({path:true,pad:".".repeat(112)});
    }
    if(probe && op==="abi")return Response.json({ok:probe(),denseRows:512});
    if(!Object.hasOwn(stages,stage) || (stage==="full" && env.ALLOW_FULL!=="on"))
      return new Response(null,{status:403});
    const [n,personal,org]=stages[stage];
    if (!["seed","verify","prepare","query","revoke","clear","write","rebuild"].includes(op) ||
        !Number.isInteger(user) || user<0 || user>=n || !Number.isSafeInteger(index) || index<0 ||
        !["personal","org"].includes(domain) || size!==(domain==="org"?org:personal))
      return new Response(null,{status:400});
    const key=JSON.stringify([env.RUN,stage,domain,domain==="org"?0:user]);
    const store=env.STORES.getByName(key);
    if(op==="query"){
      const start=performance.now();
      const result=await store.measure({domain,user,index,size});
      return Response.json({...result,objectMs:performance.now()-start});
    }
    const body=JSON.stringify({domain,user,index,phase,op,size});
    // Bound each subrequest and keep query requests one-to-one.
    for(let i=0;i<5;i++) {
      const res=await store.fetch("https://store/run",{method:"POST",body});
      if (!res.ok || i===4 || !["seed","prepare","revoke","write","rebuild"].includes(op))return res;
      const data=await res.json();
      if(data.done!==false)return Response.json(data);
    }
    throw Error("invalid stage");
  }};
}
export default createWorker();
