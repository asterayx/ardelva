// Opt-in: NO_PROXY=localhost,127.0.0.1 node --use-env-proxy test/live-rag.mjs
// Ephemeral Worker and synthetic membership codes. No external accounts.
import {startDevServer} from "./embed/host.mjs";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {checkAnswer} from "./rag-review/answer-check.mjs";
const cross = process.argv.includes("--cross-review");
assert.ok(!cross || process.env.RAG_MIXED !== "1", "cross-review requires fixed JSON format");
const spaceMemory = process.argv.includes("--space-memory");
const members=Array.from({length:10},(_,i)=>"reader"+i);
const extra=Number(process.env.RAG_EXTRA??0),rounds=Number(process.env.RAG_ROUNDS??1);
assert.ok(Number.isInteger(extra)&&extra>=0&&extra<=22&&Number.isInteger(rounds)&&rounds>=1&&rounds<=10);
const formats=process.env.RAG_MIXED==="1"?[
  "用表格展示。","仅给出单号和余额。","给财务写一段核对说明。","按采购、审计、立项的顺序列出。",
  "列出计算步骤。","按立项、采购、审计的顺序展示。","先给余额，再列单号。",
  "请用项目符号列出。","给出一份简短的审计总结。","以一段话说明，附文档标题。",
]:[];
const dev=await startDevServer(19039,"owner",Object.fromEntries(members.map(k=>[k,k])),
  "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=local\n");
const post=(path,body)=>dev.api("POST",path,body);
const calls=[],markers=new Set();
const reasonLengths=[],durations=[],toModel=[],firstText=[],batches=[];
const firstUpstream=[],modelStart=new Map(),delivery=[],retrieval={query:[],documents:[],rerank:[]};
let started;
function latency(samples) {
  const sorted=samples.slice().sort((a,b)=>a-b);
  const percentile=p=>sorted[Math.ceil(p*sorted.length)-1];
  return {count:samples.length,p50:percentile(.5),p95:percentile(.95)};
}
const relay=createServer(async(req,res)=>{
  if(req.method!=="POST"||!/^\/v1\/(chat\/completions|embeddings|rerank)$/.test(req.url))return res.writeHead(404).end();
  let raw="";
  for await(const chunk of req)raw+=chunk;
  if(raw.includes("HIDDEN-421") || raw.includes("DRAFT-987")){calls.push("unauthorized");return res.writeHead(403).end()}
  if(req.url.endsWith("/completions")){
    const ids=raw.match(/TESTID-\d+/g)??[];
    if(new Set(ids).size!==1){calls.push("mixed");return res.writeHead(400).end()}
    markers.add(ids[0]);
    toModel.push(Date.now()-started);
    modelStart.set(ids[0],Date.now());
  }
  try{
    const sent=Date.now();
    const x=await fetch("https://tg.ardelva.ai"+req.url,{method:"POST",headers:{"content-type":"application/json"},body:raw,redirect:"error",signal:AbortSignal.timeout(180000)});
    const payload=JSON.parse(raw);
    if(req.url.endsWith("/completions")&&raw.includes("TESTID-0"))console.log("effort",payload.reasoning_effort,"prompt chars",raw.length);
    calls.push([req.url.endsWith("/embeddings")
      ? (JSON.stringify(payload.input).includes("TESTID-")?"query":"documents")
      : req.url.split("/").pop(),x.status]);
    res.writeHead(x.status,{"content-type":x.headers.get("content-type")??"application/json"});
    const chat=req.url.endsWith("/completions");
    const id=raw.match(/TESTID-\d+/)?.[0];
    const decoder=new TextDecoder();
    let buf="",observed=false,reason=0;
    for await(const chunk of x.body){
      res.write(chunk);
      if(!chat||observed)continue;
      buf+=decoder.decode(chunk,{stream:true});
      const lines=buf.split("\n");
      buf=lines.pop();
      for(const line of lines){
        if(!line.startsWith("data:")||line.includes("[DONE]"))continue;
        const delta=JSON.parse(line.slice(5)).choices?.[0]?.delta;
        reason+=(delta?.reasoning_content??delta?.reasoning??"").length;
        if(delta?.content?.trim()){
          const now=Date.now();
          reasonLengths.push(reason);
          firstUpstream.push(now-modelStart.get(id));
          modelStart.set(id,now);
          observed=true;
          break;
        }
      }
    }
    if(!chat)retrieval[req.url.endsWith("/rerank")?"rerank":id?"query":"documents"].push(Date.now()-sent);
    res.end();
  }catch(e){if(!res.headersSent)res.writeHead(502);res.end()}
});
try{
  await new Promise(r=>relay.listen(0,"127.0.0.1",r));
  const baseURL="http://127.0.0.1:"+relay.address().port+"/v1";
  const {org}=await post("/orgs",{name:"多篇检索验收"}),o="/o/"+org.id;
  const provider={id:"MODEL",name:"Inkling",model:"inkling-2-small",baseURL,maxTokens:0,stream:true,format:"openai",extraHeaders:"",authStyle:"xApiKey"};
  const ops=[{op:"put",coll:"providers",item:provider},...["openaiEmbedding","rerankAPI"].map((kind,i)=>({op:"put",coll:"services",item:{id:["EMBED","RERANK"][i],name:kind,model:["Qwen3-Embedding-8B","Qwen3-Reranker-4B"][i],kind,baseURL,extraHeaders:"",qwenTemplate:true,...(i?{}:{dimensions:1024})}}))];
  await post("/config/ops",{ops:[...ops,{op:"select",providerID:"MODEL"}]});
  await post(o+"/initialize",{groups:["采购"],about:"验收",services:["providers:MODEL","services:EMBED","services:RERANK"],docs:[]});
  const c=(await dev.api("GET",o+"/spaces")).spaces.find(r=>r.category==="common"),base=o+"/spaces/"+c.id;
  const create=(title,text)=>post(base+"/create",{kind:"note",title,text});
  const plan = await create("松露立项","松露计划审批号 SL-4837，预算上限 83 万元。");
  const purchase = await create("松露采购","松露计划采购单编号 YD-91X，已花费 36 万元。");
  const auditText = "松露计划审计凭证 AX-624，额外冻结 12 万元。";
  let audit, draft;
  if (spaceMemory) {
    audit = await post(base + "/create", { kind: "memory", title: "松露审计", text: auditText });
    await post(base + "/approve/" + audit.id, { rev: 1 });
    draft = await post(base + "/create", {
      kind: "memory", title: "松露审计草案", text: "松露计划审计凭证 DRAFT-987，额外冻结 31 万元。",
    });
  } else {
    audit = await create("松露审计", auditText);
  }
  await create("松塔立项","松塔计划审批号 OS-7746，预算为 990 万元。");
  for(let i=0;i<extra;i++)await create("独立项目归档 "+i,"无关项目 "+i+" 的会议材料。".repeat(35));
  const hidden=await create("松露例外密档","松露计划另有例外授权 HIDDEN-421。");
  await post(base+"/documentAccess/"+hidden.id,{inherit:false,version:0,rules:[]});
  const {code}=await post(o+"/invite-links",{role:"member",maxUses:10,days:1});
  async function member(token,path,body){
    const stream=path.includes("/knowledge/")&&process.env.RAG_JSON!=="1";
    const start=Date.now();
    const r=await fetch(dev.base+"/api"+path,{method:"POST",headers:{accept:stream?"application/x-ndjson":"application/json",authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body)});
    if(stream && r.ok){
      assert.match(r.headers.get("content-type"),/ndjson/);
      let buf="",count=0,meta,visible="",generating=false;
      for await(const chunk of r.body.pipeThrough(new TextDecoderStream())){
        buf+=chunk;
        const lines=buf.split("\n");
        buf=lines.pop();
        for(const line of lines){
          const e=JSON.parse(line);
          if(e.error)throw Error(e.error);
          if(e.phase==="generating")generating=true;
          if(e.delta){
            assert.ok(generating);
            visible+=e.delta;
            if(!count&&visible.trim()){
              firstText.push(Date.now()-start);
              delivery.push(Date.now()-modelStart.get("TESTID-"+members.indexOf(token)));
            }
            if(visible.trim())count++;
            assert.doesNotMatch(visible,/HIDDEN-421/);
          }
          if(e.meta)meta=e.meta;
          if(e.done){
            assert.ok(meta&&count>0&&e.text.startsWith(visible));
            batches.push(count);
            return {...meta,answer:e.text};
          }
        }
      }
      throw Error("stream interrupted");
    }
    const data=await r.json();
    assert.ok(r.ok,token+" "+r.status+" "+data.error);
    return data;
  }
  for(const token of members)await member(token,"/orgs/join",{code});
  // No search is needed to start indexing. Include the updated membership
  // directories and wait for durable completion, before resetting phase timers.
  const queued=Date.now();
  let state;
  do {
    state=await dev.api("GET",o+"/index-status");
    if(!state.pending || state.failed)break;
    await new Promise(resolve=>setTimeout(resolve,300));
  }while(Date.now()-queued<120000);
  console.log(JSON.stringify({index:state,waitMs:Date.now()-queued,backfill:retrieval.documents}));
  assert.ok(state.ready===state.total && state.ready>=extra+4 && !state.failed && state.lexical===1);
  assert.ok(!calls.includes("unauthorized") && !calls.some(c=>c[0]==="completions"));
  for(let round=1;round<=rounds;round++){
    for(const list of [calls,reasonLengths,durations,toModel,firstText,batches,firstUpstream,delivery,...Object.values(retrieval)])list.length=0;
    markers.clear();
    modelStart.clear();
    started=Date.now();
    const checked=await Promise.allSettled(members.map(async(token,i)=>{
      const requestStart=Date.now();
      const result=await member(token,base+"/knowledge/"+c.id,{scope:"current",rooms:[],
        text:"任务 TESTID-"+i+"。依据松露立项、采购、审计三篇文档，分别列出三个单号，计算可支配余额（预算减去已花费及冻结），用阿拉伯数字和万元表示。"+(cross
          ? '只输出 JSON 对象，键为“立项”“采购”“审计”“余额万元”。前三项填对应单号字符串，最后一项填数值。'
          : formats[i]??"")});
      durations.push(Date.now()-requestStart);
      assert.deepEqual(result.methods,["全文","向量","重排"]);
      assert.ok(!result.partial&&!result.sources.some(s=>s.id===hidden.id));
      if (spaceMemory) {
        assert.ok(result.sources.some(s => s.id === audit.id && s.rev === 2));
        assert.ok(!result.sources.some(s => s.id === draft.id));
        assert.doesNotMatch(result.answer, /DRAFT-987/);
      }
      if (cross) {
        assert.doesNotMatch(result.answer, /HIDDEN-421/);
        const expected = [["立项",plan.id,1],["采购",purchase.id,1],["审计",audit.id,spaceMemory?2:1]];
        return {reader:i,...checkAnswer(result,expected),ms:Date.now()-requestStart};
      }
      for(const word of ["SL-4837","YD-91X","AX-624"])assert.ok(result.answer.includes(word),word+" missing");
      assert.match(result.answer.replace(/[\s*]/g,""),/35(?:\.0+)?万元/);
      assert.doesNotMatch(result.answer,/HIDDEN-421/);
    }));
    if (cross) console.log(JSON.stringify({round,spaceMemory,checks:checked.map((r,i)=>
      r.status==="fulfilled" ? r.value : {reader:i,failed:true})}));
    console.log({passed:checked.filter(x=>x.status==="fulfilled").length,identities:markers.size,calls:calls.length});
    console.log(JSON.stringify({round,extra,reasoningChars:latency(reasonLengths),upstreamTextMs:latency(firstUpstream),deliveryMs:latency(delivery),
      queryMs:latency(retrieval.query),documentsMs:latency(retrieval.documents),rerankMs:latency(retrieval.rerank),elapsedMs:Date.now()-started,toModelMs:latency(toModel),answerMs:latency(durations),firstTextMs:latency(firstText),batches,
      requests:Object.fromEntries(["documents","query","rerank","completions"].map(k=>[k,calls.filter(c=>c[0]===k).length]))}));
    for(const r of checked)if(r.status==="rejected")console.error(r.reason.message.slice(0,140));
    assert.ok(!calls.includes("unauthorized")&&!calls.includes("mixed"));
    assert.equal(markers.size,10);
    assert.equal(retrieval.documents.length,0,"questions must not trigger document embedding");
    assert.equal(retrieval.query.length,10);
    assert.ok(checked.every(r=>r.status==="fulfilled"));
  }
}finally{dev.stop();relay.closeAllConnections();relay.close()}
