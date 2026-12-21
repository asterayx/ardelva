// Public Demo APIs only. Never print tokens, prompts, replies, account IDs or exceptions.
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {gatewayCalls} from "./gateway.mjs";
import {readAnswer} from "./stream.mjs";

const root="https://demo.ardelva.com/api/";
const data=readFileSync(new URL("synthetic.json",import.meta.url));
const facts=JSON.parse(data);
const digest=(value,encoding="hex")=>createHash("sha256").update(value).digest(encoding);
const models=["Qwen3-Embedding-8B","Qwen3-Reranker-4B","inkling-2-small"];
const round=v=>Math.round(v*1000)/1000;
const check=ok=>{if(!ok)throw Error("live check");};
const now=()=>performance.now();
const validId=id=>typeof id==="string" && /^[0-9a-f]{8}$/.test(id);
const empty=d=>d.memories.length===0 && d.documents.length===0 && d.conversationChunks===0;
const owned=(item,f)=>item?.kind==="personal" && validId(item.id) && item.content===f.content;

function provider({config:c,org}) {
  check(!org && c.providers.length===1);
  const [p]=c.providers;
  const [e,r]=["openaiEmbedding","rerankAPI"].map(kind=>{
    const list=c.services.filter(s=>s.kind===kind);
    check(list.length===1);
    return list[0];
  });
  for(const [i,m] of [e,r,p].entries())check(m.id && m.model===models[i] &&
    m.baseURL==="https://tg.ardelva.ai/v1" && !m.extraHeaders && !m.managedBy);
  check(e.dimensions===1024 && e.qwenTemplate && r.qwenTemplate &&
    p.id===c.selectedProviderID && p.stream===true && p.format==="openai" && !p.serverWebSearch && !p.refusalFallback);
  return p.id;
}

export async function run({tokens,renew,revision,issued,request=fetch,emit,emitGateway}){
  const diagnostics = new Map();
  // Use one monotonic deadline for the whole run. Reserve a cleanup window
  // inside the final six-minute credential window. Each secret remains
  // short-lived. The second window opens four minutes after the first.
  const start=now(),age=Date.now()-issued;
  const rotation=renew===undefined?0:240000;
  const stop=start+300000+rotation-age,cleanupStop=start+354000+rotation-age;
  const clients=[];
  let stage="input",queries=0,cleared=0,attempted=0;
  function signal(until,cap=15000){
    const ms=Math.floor(Math.min(cap,until-now()));
    check(ms>0);
    return AbortSignal.timeout(ms);
  }
  async function health(){
    const r=await request(root+"health?live="+Date.now(),{redirect:"error",cache:"no-store",signal:signal(stop)});
    const body=await r.json();
    check(r.status===200 && body.revision===revision && body.demoSSO===true && body.login==="oidc");
  }
  function client(token,user){
    const c={facts:facts[user].map(f=>({...f})),attempted:false};
    c.api=async(path,method="GET",body,deadline=signal(stop),missing=false)=>{
      const key=rotation && now()-start+age>=300000 ? renew[user] : token;
      const headers={authorization:"Bearer "+key};
      if(body)headers["content-type"]="application/json";
      const res=await request(root+path,{method,headers,redirect:"error",cache:"no-store",signal:deadline,
        body:body && JSON.stringify(body)});
      if(res.status!==(missing?404:200) || res.redirected){
        await res.body?.cancel();
        throw Error("unexpected response");
      }
      if(path==="ask")return res;
      const result=await res.json();
      if(missing)check(["没有这条记忆","No such memory"].includes(result.error));
      return result;
    };
    c.prepare=async()=>{
      check((await c.api("me")).userId==="mrag-smoke-"+digest(token).slice(0,20));
      c.provider=provider(await c.api("config"));
      check(empty(await c.api("memory")));
      c.attempted=true;
      attempted++;
      for(const f of c.facts){
        f.attempted=true;
        const item=await c.api("memory","POST",{content:f.content,core:false});
        check(owned(item,f));
        f.id=item.id;
      }
      check(c.facts[0].id!==c.facts[1].id);
    };
    c.cleanup=async()=>{
      const clean=(path,method,missing)=>c.api(path,method,undefined,signal(cleanupStop,9000),missing);
      // Reconcile a lost write acknowledgement using only the expected fixture.
      let ok=true;
      for(const f of c.facts.filter(f=>f.attempted)){
        try{
          if(!f.id){
            const found=(await clean("memory")).memories.filter(m=>owned(m,f));
            check(found.length===1);
            f.id=found[0].id;
          }
          const path="memory/"+f.id;
          check((await clean(path,"DELETE")).ok===true);
          await clean(path,"GET",true);
        }catch{ok=false;}
      }
      check(empty(await clean("memory")) && ok);
      cleared++;
    };
    return c;
  }
  async function query(row,at){
    let error="search",search;
    try{
      const c=clients[row.user],f=c.facts[Math.floor(row.index/50)%2];
      const {hits,degraded,timing,gateway}=await c.api("memory/search","POST",
        {query:f.query,scope:"memories",limit:2},signal(Math.min(stop,at+4000)));
      error="scope";
      check(Array.isArray(hits) && hits.length>=1 && hits.length<=2);
      for(const h of hits)check(h.kind==="memory" && c.facts.some(v=>owned(h.memory,v) &&
        h.memory.id===v.id && h.text===v.content));
      check(new Set(hits.map(h=>h.memory.id)).size===hits.length);
      error="rank";
      const h=hits[0];
      check(h.memory.id===f.id && !degraded && Number.isFinite(h.vector) && h.vector> -1 && Number.isFinite(h.rerank));
      error="spans";
      const {embedMs,rerankMs,searchMs}=timing;
      check([embedMs,rerankMs,searchMs].every(v=>Number.isFinite(v) && v>=0) && searchMs>=embedMs+rerankMs);
      error="gateway";
      const spans=emitGateway ? gatewayCalls(gateway,["embedding","rerank"]) : [];
      const askAt=now();
      search={embedMs,rerankMs,searchMs,retrievalMs:round(askAt-at)};
      error="deadline";
      check(askAt-at<4000);
      error="ask";
      const res=await c.api("ask","POST",{providerId:c.provider,
        prompt:"只根据下面的合成个人记忆回答问题。只输出编号或口令本身，不加引号、标点或解释。\n个人记忆："+h.text+"\n问题："+f.query},
        signal(Math.min(stop,at+30000),30000));
      error="answer";
      const {firstAt,doneAt,gateway:generation}=await readAnswer(res,f.answer,!!emitGateway);
      if(emitGateway){
        error="gateway";
        const calls=spans.concat(generation);
        check(calls.length<=24);
        diagnostics.set(row.index,{index:row.index,calls});
      }
      check(doneAt-at<30000);
      return {...row,ok:true,embedMs,rerankMs,searchMs,retrievalMs:round(askAt-at),
        firstMs:round(firstAt-at),doneMs:round(doneAt-at),askMs:round(doneAt-askAt)};
    }catch{
      const failedAt=now();
      if(failedAt>=stop-2)error="run-budget";
      else if(error==="search" && failedAt-at>=3998)error="retrieval-timeout";
      else if((error==="ask" || error==="answer") && failedAt-at>=29998)error="answer-timeout";
      return {...row,ok:false,error,...search,elapsedMs:round(failedAt-at)};
    }
  }
  try{
    check(typeof revision==="string" && /^[0-9a-f]{40}$/.test(revision));
    check(Number.isSafeInteger(issued) && age>=0 && age<120000);
    check(tokens.length===50 && new Set(tokens).size===50 && tokens.every(t=>typeof t==="string" && /^[A-Za-z0-9_-]{43}$/.test(t)));
    if(rotation)check(Array.isArray(renew) && renew.length===50 && new Set([...tokens,...renew]).size===100 &&
      renew.every(t=>typeof t==="string" && /^[A-Za-z0-9_-]{43}$/.test(t)));
    check(facts.length===50 && facts.every(pair=>pair.length===2) &&
      new Set(facts.flat().map(f=>f.answer)).size===100);
    emit({event:"setup",contract:"live-v1",revision,fixture:digest(data),users:50,models});
    stage="health";
    await health();
    stage="prepare";
    for(let i=0;i<50;i+=10){
      const batch=tokens.slice(i,i+10).map((t,j)=>client(t,i+j));
      clients.push(...batch);
      const prepared=await Promise.allSettled(batch.map(c=>c.prepare()));
      const failed=prepared.find(r=>r.status==="rejected");
      if(failed)throw failed.reason;
    }
    emit({event:"ready",users:50,facts:100});
    stage="measure";
    for(const [i,level] of [1,10,20,50,10].entries()){
      for(let offset=0;offset<100;offset+=level){
        check(now()<stop);
        const at=now();
        const batch=await Promise.all(Array.from({length:level},(_,k)=>{
          const index=queries+k;
          return query({event:"query",phase:i===4?"recovery":"hot",level,index,user:index%50},at);
        }));
        for(const row of batch){
          emit(row);
          if(emitGateway && row.ok)emitGateway(diagnostics.get(row.index));
          diagnostics.delete(row.index);
        }
        queries+=batch.length;
        check(batch.every(q=>q.ok));
      }
    }
    stage="version";
    await health();
    stage="cleanup";
  } catch { /* Fail closed. Never propagate remote content. */ }
  finally{
    await Promise.allSettled(clients.filter(c=>c.attempted).map(c=>c.cleanup()));
  }
  const ok=stage==="cleanup" && attempted===50 && cleared===50 && queries===500;
  emit({event:"end",ok,queries,attempted,cleared,revision,...(ok?{}:{stage})});
  return ok;
}

if(import.meta.main){
  const emit=row=>console.log("MRAG_LIVE "+JSON.stringify(row));
  try{
    const {tokens,renew}=JSON.parse(readFileSync(0,"utf8"));
    const emitGateway=row=>console.log("MRAG_GATEWAY "+JSON.stringify(row));
    const ok=await run({tokens,renew,revision:process.env.GITHUB_SHA,issued:Number(process.env.PROBE_ISSUED),emit,emitGateway});
    if(!ok)process.exitCode=1;
  }catch{process.exitCode=1;}
}
