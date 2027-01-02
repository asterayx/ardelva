// Linux, Node 24. Run from server/ after both production builds and SANDBOX=off selfhost:prepare.
import { spawn,execFileSync } from "node:child_process";
import { randomBytes,randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readdirSync,mkdtempSync,writeFileSync,readFileSync,rmSync,appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { on, once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import assert from "node:assert/strict";

const port=Number(process.env.PORT||19862), base="http://127.0.0.1:"+port;
const rounds=Number(process.env.ROUNDS||3), out=process.env.OUT||"dist/bench.jsonl";
const levels=(process.env.LEVELS||"10,50,100,200").split(",").map(Number);
const pageSize=Number(execFileSync("getconf",["PAGESIZE"]));
const hz=Number(execFileSync("getconf",["CLK_TCK"]));
const percentile=(a,p)=>a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*p)-1];
const round=x=>Math.round(x*10)/10;
const uuid=()=>randomUUID().toUpperCase();
const now=()=>performance.now();
const mock=createServer(async(req,res)=>{
  let body="";
  for await(const chunk of req) body+=chunk;
  const stream=JSON.parse(body).stream;
  await sleep(20);
  if(stream) {
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"BenchOK"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  } else res.end('{"choices":[{"message":{"role":"assistant","content":"[]"},"finish_reason":"stop"}]}');
});
// Include proxy, Miniflare, workerd and all descendants. CPU from Linux process counters.
function tree(pid) {
  const children=new Map();
  for(const file of readdirSync("/proc")) if(/^\d+$/.test(file)) {
    try {
      const stat=readFileSync("/proc/"+file+"/stat","utf8");
      const parent=Number(stat.slice(stat.lastIndexOf(") ")+2).split(" ")[1]);
      if(!children.has(parent)) children.set(parent,[]);
      children.get(parent).push(Number(file));
    } catch {}
  }
  const walk=id=>[id,...(children.get(id)||[]).flatMap(walk)];
  return walk(pid);
}
function sample(pids) {
  let ticks=0,rss=0;
  const seen=new Set();
  function visit(id) {
    if(seen.has(id)) return;
    seen.add(id);
    try {
      const raw=readFileSync("/proc/"+id+"/stat","utf8");
      const row=raw.slice(raw.lastIndexOf(") ")+2).split(" ");
      ticks+=Number(row[11])+Number(row[12]);
      rss+=Number(row[21])*pageSize;
    } catch {}
  }
  pids.forEach(visit);
  return {ticks,rss:rss/2**20,processes:seen.size};
}
async function request(token,path,method="GET",data) {
  const response=await fetch(base+"/api/"+path,{method,headers:{"content-type":"application/json",authorization:"Bearer "+token},
    body:JSON.stringify(data),signal:AbortSignal.timeout(120000)});
  const text=await response.text();
  if(!response.ok) throw Error(path+" "+response.status+" "+text.slice(0,110));
  return JSON.parse(text);
}
async function socket(u) {
  const ws=u.ws=new WebSocket(base.replace("http","ws")+"/api/ws?token="+u.token);
  ws.on("error",()=>{});
  await once(ws,"open",{signal:AbortSignal.timeout(60000)});
  const frames=on(ws,"message",{signal:AbortSignal.timeout(60000),close:["close"]});
  ws.send(JSON.stringify({type:"hello",lastSeq:0}));
  // Background indexing can notify this device before the handshake returns.
  for await (const [raw] of frames) {
    const {type}=JSON.parse(raw);
    if(type==="memory_changed") continue;
    assert.equal(type,"hello_ack");
    return;
  }
  throw new Error("WebSocket closed before hello_ack");
}
async function chat(u) {
  const convId=uuid();
  const signal=AbortSignal.timeout(120000);
  let first;
  const listener=raw=>{
    const e=JSON.parse(raw);
    if(e.convId!==convId) return;
    if(e.type==="delta") first??=now();
    if(e.type==="run" && e.run===null) u.ws.emit("done");
  };
  u.ws.on("message",listener);
  try {
    await Promise.all([once(u.ws,"done",{signal}),u.api("conversations/"+convId+"/send","POST",{message:{
      id:uuid(),role:"user",text:"测量响应",toolCalls:[],isError:false,isNote:false,createdAt:Date.now()}})]);
    assert.ok(first,"no streamed text");
    return first;
  } finally {u.ws.off("message",listener);}
}
async function run(runtime,n) {
  assert.ok(["node","workerd"].includes(runtime));
  const dir=mkdtempSync(join(tmpdir(),"ardelva-bench-"));
  const users=Array.from({length:n},(_,i)=>{
    const token=randomBytes(20).toString("hex");
    return {id:"b"+i,token,api:request.bind(null,token),revision:0};
  });
  const auth=Object.fromEntries(users.map(u=>[u.token,u.id]));
  writeFileSync(join(dir,"ardelva.env"),["PUBLIC_URL="+base,"MASTER_KEY="+randomBytes(32).toString("base64"),
    "DEFAULT_SEARCH_MCP=off","PERSONAL_STORAGE=sync","PUBLIC_RATE_PER_MIN=0","ALLOW_PRIVATE_HOSTS=127.0.0.1",
    "ORG_SERVICE_MODE=separate","ORG_CREATE=off","DEFAULT_ORG=Bench","DEFAULT_ORG_OWNER=b0","ORG_SINGLE=on",
    "AUTH_TOKENS="+JSON.stringify(auth)].join("\n"));
  const profile=process.env.PROFILE_SQL==="1" && runtime==="node";
  const flags=profile?["--import","./runtime/node/bench/profile.mjs"]:[];
  const child=spawn(process.execPath,[...flags,runtime==="node"?"dist/vps/server.mjs":"selfhost/server.mjs"],{
    env:{...process.env,SANDBOX:"off",SANDBOX_SOCKET:"",DATA_DIR:dir,PORT:String(port),HOST:"127.0.0.1",SELFHOST_RUNTIME:"miniflare",
      ENV_FILE:join(dir,"ardelva.env"),WRANGLER_SEND_METRICS:"false"},stdio:["ignore","pipe","pipe",...(profile?["ipc"]:[])],detached:true});
  let log="";
  for(const stream of [child.stdout,child.stderr]) stream.on("data",chunk=>log=(log+chunk).slice(-1400));
  const closed=once(child,"exit");
  async function probe(message) {
    if(!profile) return;
    const response=once(child,"message",{signal:AbortSignal.timeout(15000)});
    child.send(message);
    return (await response)[0];
  }
  async function measure(name,count,fn) {
    const times=[],first=[],errors=[],waves=[];
    const pids=tree(child.pid);
    if(runtime==="workerd") assert.ok(pids.some(pid=>readFileSync("/proc/"+pid+"/comm","utf8").trim()==="workerd"),"missing workerd process");
    await probe("start");
    const before=sample(pids);
    let peak=before.rss;
    const snapshot=()=>{peak=Math.max(peak,sample(pids).rss);};
    const timer=setInterval(snapshot,200);
    try {
      for(let wave=0;wave<count;wave++){
        const start=now();
        await Promise.all(users.map(async u=>{
          try {
            const delta=await fn(u,wave);
            times.push(now()-start);
            if(name==="chat") first.push(delta-start);
          } catch(e){errors.push(e.message.slice(0,150));}
        }));
        waves.push(now()-start);
        snapshot();
      }
    } finally {clearInterval(timer);}
    const after=sample(pids);
    const ms=waves.reduce((a,b)=>a+b);
    const row={runtime,n,name,profile:await probe("stop"),ok:times.length,errors:errors.length,example:errors[0],p50:round(percentile(times,.5)),
      p95:round(percentile(times,.95)),first95:first.length?round(percentile(first,.95)):undefined,
      ops:round(times.length*1000/ms),cpu:round((after.ticks-before.ticks)*100000/hz/ms),
      rss:round(peak),processes:after.processes,waves:waves.map(round),latencies:times.map(round),first:first.map(round)};
    appendFileSync(out,JSON.stringify(row)+"\n");
    console.log(runtime,n,name,row.ok,row.errors,row.p95,row.ops,row.cpu,row.rss,row.example||"");
    if(errors.length) process.exitCode=1;
  }
  const content="季度评审：记录采购、方案、里程碑和负责人。".repeat(32);
  const save=async(u,k)=>{
    u.text="benchmarker "+u.id+" "+k+"\n"+content;
    const r=await u.api("notes/file","PUT",{path:"plan.md",content:u.text,baseRev:u.revision});
    const rev=r.note?.rev??r.rev;
    assert.ok(rev>u.revision);
    u.revision=rev;
  };
  const read=async u=>assert.ok((await u.api("notes/file?path=plan.md")).content===u.text);
  const search=async u=>assert.ok((await u.api("notes/search?q=benchmarker")).some(h=>h.note.path==="plan.md"));
  const table=async u=>assert.equal((await u.api("tables/"+u.table+"/query","POST",{})).rows.length,20);
  const im=async u=>assert.ok((await u.api(u.channel+"/messages","POST",{content:"测试消息",clientMsgId:uuid()})).message.id);
  try {
    for(let i=0;;i++){
      if(child.exitCode!==null||i>400) throw Error("server not ready");
      try{if((await (await fetch(base+"/api/health")).json()).ok) break;}catch{}
      await sleep(150);
    }
    await measure("cold",1,async u=>assert.equal((await u.api("me")).userId,u.id));
    console.log("seeding",runtime,n);
    const org=(await users[0].api("orgs")).orgs[0].id;
    for(let i=0;i<n;i+=10) await Promise.all(users.slice(i,i+10).map(async u=>{
      await u.api("orgs");
      const ch=await u.api("o/"+org+"/im/channels","POST",{kind:"dm",peerUserId:u.id});
      u.channel="o/"+org+"/im/channels/"+ch.channel.id;
      const id=uuid();
      await u.api("config","PUT",{config:{providers:[{id,name:"Mock",format:"openai",baseURL:"http://127.0.0.1:"+mock.address().port+"/v1",
        model:"bench",maxTokens:1000,stream:true,extraHeaders:"",authStyle:"xApiKey"}],selectedProviderID:id,
        settings:{systemPrompt:"",maxSteps:4,disabledBuiltins:[],timeZone:"Asia/Shanghai"},services:[],activeServiceIDs:{},customTools:[],mcpServers:[],clientTools:[]},
        secrets:{["provider."+id]:"sk-test"}});
      await save(u,-1);
      u.table=(await u.api("tables","POST",{name:"项目",columns:[{name:"名称",type:"text"}]})).id;
      await u.api("tables/"+u.table+"/rows","POST",{rows:Array.from({length:20},(_,j)=>({名称:"测试"+j}))});
      await read(u);await table(u);await im(u);
    }));
    for(let i=0;i<3;i++){
      const pending=await Promise.allSettled(users.map(search));
      if(pending.every(x=>x.status==="fulfilled")) break;
      if(i===2) throw Error("index did not warm");
      await sleep(500);
    }
    await sleep(500);
    await measure("health",rounds,async u=>assert.ok((await u.api("health")).ok));
    await measure("read",rounds,read);
    await measure("search",rounds,search);
    await measure("table",rounds,table);
    await measure("write",rounds,save);
    await measure("sync",rounds,async u=>assert.ok((await u.api("notes?since=0&limit=100")).changes.some(c=>c.path==="plan.md")));
    await measure("im",rounds,im);
    await measure("ws",1,socket);
    await measure("chat",rounds,chat);
    await Promise.all(users.map(read));
  } catch(e) {console.error(log);throw e;}
  finally {
    for(const u of users) u.ws?.terminate();
    if(child.exitCode===null) child.kill("SIGTERM");
    const timer=setTimeout(()=>{try{process.kill(-child.pid,"SIGKILL");}catch{}},35000);
    await closed;
    clearTimeout(timer);
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
  }
}
mock.listen(0,"127.0.0.1");
await once(mock,"listening");
try{
  for(const [i,n] of levels.entries()){
    const modes=(process.env.MODES||"workerd,node").split(",");
    for(const runtime of i%2?modes.reverse():modes) await run(runtime,n);
  }
}finally{mock.close();mock.closeAllConnections();}
