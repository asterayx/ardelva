import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash,randomBytes} from "node:crypto";
import {run} from "./run.mjs";
import {inspect} from "./report.mjs";
const revision="a".repeat(40),tokens=Array.from({length:50},()=>randomBytes(32).toString("base64url"));
const models=["Qwen3-Embedding-8B","Qwen3-Reranker-4B","inkling-2-small"];
const common={baseURL:"https://tg.ardelva.ai/v1"};
const config={providers:[{...common,id:"p",model:models[2],format:"openai",stream:true}],
  selectedProviderID:"p",services:[
    {...common,id:"e",kind:"openaiEmbedding",model:models[0],dimensions:1024,qwenTemplate:true},
    {...common,id:"r",kind:"rerankAPI",model:models[1],qwenTemplate:true},
  ]};
async function simulate(fault){
  const events=[],db=tokens.map(()=>[]);
  let ask=0,posts=0,peak=0,inflight=0;
  const request=async(url,{headers,body,method,signal,redirect})=>{
    assert.ok(url.startsWith("https://demo.ardelva.com/api/") && signal instanceof AbortSignal && redirect==="error");
    const path=new URL(url).pathname;
    if(path==="/api/health")return Response.json({revision,demoSSO:true,login:"oidc"});
    const user=tokens.indexOf(headers.authorization.slice(7)),rows=db[user];
    assert.ok(user>=0);
    if(path==="/api/me")return Response.json({userId:"mrag-smoke-"+createHash("sha256").update(tokens[user]).digest("hex").slice(0,20)});
    if(path==="/api/config")return Response.json({config,org:fault==="org"?{}:null});
    if(path==="/api/memory"){
      if(method==="GET")return Response.json({memories:rows,conversationChunks:0,documents:[]});
      posts++;
      const item={id:String(user*2+rows.length).padStart(8,"0"),kind:"personal",content:JSON.parse(body).content};
      rows.push(item);
      if(!user && fault==="lost")throw Error(tokens[0]+item.content);
      return Response.json(item);
    }
    if(path==="/api/memory/search"){
      peak=Math.max(peak,++inflight);
      await Promise.resolve();
      inflight--;
      const query=JSON.parse(body).query;
      const m=(fault==="foreign"?db[1]:rows).find(m=>m.content.startsWith(query.split("是")[0]));
      return Response.json({hits:[{memory:m,text:m.content,kind:"memory",vector:0.8,rerank:fault==="missing"?null:0.92}],
        timing:fault==="spans"?undefined:{embedMs:1,rerankMs:2,searchMs:3},degraded:fault==="degraded"?"failed":null});
    }
    if(path==="/api/ask"){
      ask++;
      const code=JSON.parse(body).prompt.match(/(?:QS|YS)[A-F0-9]{8}/)[0];
      const text=fault==="answer"?"WRONG":code;
      return new Response(JSON.stringify({delta:text})+"\n"+JSON.stringify({done:true,text})+"\n",
        {headers:{"content-type":"application/x-ndjson"}});
    }
    const i=rows.findIndex(r=>r.id===path.split("/").at(-1));
    if(method==="DELETE" && i!==-1){
      if(fault!=="cleanup")rows.splice(i,1);
      return Response.json({ok:true});
    }
    return i===-1?Response.json({error:"No such memory"},{status:404}):Response.json(rows[i]);
  };
  const ok=await run({tokens,revision,request,issued:Date.now(),emit:r=>events.push(r)});
  const raw=JSON.stringify(events);
  assert.ok(!tokens.some(t=>raw.includes(t)) && !raw.includes("合成样本"));
  if(fault!=="cleanup")assert.ok(db.every(rows=>!rows.length));
  return {ok,ask,posts,events,peak};
}
test("all five stages cover every slot, two facts and the full response",async()=>{
  const {ok,events,ask,posts,peak}=await simulate();
  assert.ok(ok && inspect(events).liveChain);
  assert.deepEqual([ask,posts,peak],[500,100,50]);
});
for(const fault of ["org","lost","foreign","missing","spans","degraded","answer","cleanup"]){
  test("fail closed and account for attempted writes: "+fault,async()=>{
    const {ok,ask,posts,events}=await simulate(fault);
    assert.equal(ok,false);
    assert.throws(()=>inspect(events));
    assert.equal(ask,fault==="answer"?1:fault==="cleanup"?500:0);
    if(fault==="org")assert.equal(posts,0);
    if(fault==="lost")assert.equal(events.at(-1).cleared,10);
    if(fault==="cleanup")assert.equal(events.at(-1).cleared,0);
  });
}
