import {test} from "node:test";
import assert from "node:assert/strict";
import {complete,type AssistDeps} from "../src/assist";
import {EmbeddingClient} from "../src/memory/retrieval";
import {emptyConfig} from "../src/types";

const deps={
  config:()=>({...emptyConfig(),providers:[{id:"m",model:"inkling-2-small",stream:true,
    baseURL:"https://example.org/v1",format:"openai",extraHeaders:"",authStyle:"bearer"}]}),
  secret:async()=>"",
} as AssistDeps;
const question={label:"RAG",system:"企业资料",user:"余额是多少",effort:"low" as const};
const ok=()=>new Response('data: {"choices":[{"delta":{"content":"35"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');

for(const mode of ["timeout","unsupported","revoked","cancelled","explicit"]){
  test("direct lookup fallback: "+mode,async t=>{
    const ac=new AbortController(),out:string[]=[],calls:any[]=[];
    let checks=0;
    const directLookup=async()=>{
      checks++;
      if(mode==="revoked" && checks===2)throw Error("revoked");
    };
    if(mode==="timeout")t.mock.timers.enable({apis:["setTimeout"]});
    t.mock.method(globalThis,"fetch",async (url:string,options:RequestInit)=>{
      calls.push(JSON.parse(options.body as string));
      if(calls.length>1||mode==="explicit")return ok();
      if(mode==="timeout")return new Promise((_,reject)=>{
        options.signal!.addEventListener("abort",()=>reject(options.signal!.reason));
        t.mock.timers.tick(8001);
      });
      if(mode==="cancelled")ac.abort();
      return Response.json({error:{message:"unsupported thinking_token_budget"}},{status:422});
    });
    const current=mode==="explicit"?{...deps,config:()=>{
      const cfg=deps.config();cfg.providers[0].effort="high";return cfg;
    }}:deps;
    const run=complete(current,{...question,directLookup},e=>{if("delta" in e)out.push(e.delta);},ac.signal);
    if(mode==="revoked"||mode==="cancelled"){
      await assert.rejects(run);
      assert.equal(calls.length,1);
      assert.equal(checks,mode==="cancelled"?1:2);
      assert.deepEqual(out,[]);
    }else{
      assert.equal(await run,"35");
      assert.deepEqual(out,["35"]);
      assert.equal(calls.length,mode==="explicit"?1:2);
      assert.equal(checks,calls.length);
      assert.equal(calls.at(-1).reasoning_effort,mode==="explicit"?"high":"low");
      assert.equal(calls.at(-1).thinking_token_budget,undefined);
    }
    if(mode!=="explicit")assert.equal(calls[0].thinking_token_budget,32);
  });
}

test("binary and float embeddings use identical truncation and normalization",async t=>{
  const raw=[3,4,50,60],formats:string[]=[];
  const client=new EmbeddingClient({baseURL:"https://example.org/v1",model:"Qwen3-Embedding-8B",dimensions:2,extraHeaders:""} as any,"");
  t.mock.method(globalThis,"fetch",async (_:string,init:RequestInit)=>{
    const format=JSON.parse(init.body as string).encoding_format;
    formats.push(format);
    if(formats.length===2)return Response.json({error:"unsupported encoding_format"},{status:400});
    const embedding=format==="float"?raw:Buffer.from(Float32Array.from(raw).buffer).toString("base64");
    return Response.json({data:[{embedding,index:0}]});
  });
  const v=await client.embedOne("测试");
  assert.deepEqual(v,Float32Array.of(.6,.8));
  assert.deepEqual(v,await client.embedOne("测试"));
  assert.deepEqual(formats,["base64","base64","float"]);
});
