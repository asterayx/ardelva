import WebSocket from "ws";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const uid = () => randomUUID().toUpperCase();
const token = () => randomBytes(32).toString("hex");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("deployment services probe independently and preserve existing personal selections and secrets", async t => {
  const dir = mkdtempSync(join(tmpdir(),"ardelva-personal-api-"));
  const alice = token(), bob = token(), master = token();
  const calls = [];
  const base = port => "http://127.0.0.1:"+port;
  const paths = {
    "/v1/chat/completions":"chat", "/v1/audio/transcriptions":"speech", "/v1/audio/speech":"tts",
    "/v1/embeddings":"embedding", "/v1/rerank":"rerank", "/search":"search", "/extract":"extract"
  };
  const keys = Object.fromEntries(Object.values(paths).map(role=>[role,token()]));
  let broken;
  const gateway=createServer(async(req,res)=>{
    const role=paths[req.url];
    let data="";
    for await(const part of req) data+=part;
    calls.push([role,req.headers.authorization]);
    if(!role || role===broken) return res.writeHead(400).end("redact this");
    if(role==="tts") return res.writeHead(200,{"content-type":"audio/mpeg"}).end("audio");
    if(role==="chat" && JSON.parse(data).stream) {
      res.writeHead(200,{"content-type":"text/event-stream"});
      return res.end('data: {"choices":[{"delta":{"role":"assistant","content":"OK"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    const results={
      chat:{choices:[{message:{role:"assistant",content:"OK"},finish_reason:"stop"}]},
      speech:{text:"Testing speech"},embedding:{data:[{index:0,embedding:[1,2]}]},
      rerank:{results:[{index:0,relevance_score:1},{index:1,relevance_score:0}]},
      search:{results:[{url:"https://example.com",title:"Example",content:"OK"}]},
      extract:{results:[{raw_content:"Example"}]}
    };
    res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(results[role]));
  });
  t.after(()=>gateway.close());
  const origin=base(await listen(gateway));
  const service=model=>({baseURL:origin+"/v1",model});
  const plan={chat:service("default"),speech:service("speech"),tts:service("tts"),
    embedding:{...service("embedding"),dimensions:2},rerank:service("rerank"),
    search:{kind:"tavily",baseURL:origin},extract:{kind:"tavilyExtract",baseURL:origin}};
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve=>probe.close(resolve));
  let proc;
  const stop = async () => {
    if (proc?.exitCode === null && !proc.signalCode) {
      const exit = once(proc,"exit");
      proc.kill();
      await exit;
    }
  };
  t.after(async()=>{await stop(); rmSync(dir,{recursive:true,force:true});});
  async function start(plan,extra=[]) {
    writeFileSync(join(dir,"ardelva.env"),[
      "MASTER_KEY="+master, "AUTH_TOKENS="+JSON.stringify({[alice]:"alice",[bob]:"bob"}),
      "PUBLIC_URL="+base(port), "ALLOW_PRIVATE_HOSTS=127.0.0.1", "SERVER_DEFAULT_ADMINS=alice", "SERVER_OIDC_ISSUER="+origin+"/oidc",
      "SERVER_DEFAULTS="+JSON.stringify(plan),
      ...extra, ...Object.entries(keys).map(([role,key])=>"SERVER_"+role.toUpperCase()+"_API_KEY="+key)
    ].join("\n"),{mode:0o600});
    proc = spawn(process.execPath,["dist/vps/server.mjs"],{
      env:{...process.env,HOST:"127.0.0.1",PORT:String(port),DATA_DIR:dir,ENV_FILE:join(dir,"ardelva.env")}, stdio:"ignore"});
    for (let i=0;i<100;i++) {
      if (await fetch(base(port)+"/api/health").then(r=>r.ok,()=>false)) return;
      await sleep(100);
    }
    assert.fail("VPS did not start");
  }
  async function api(who,path="config",data,status=200) {
    const r=await fetch(base(port)+"/api/"+path,{headers:{authorization:"Bearer "+who,"content-type":"application/json"},
      method:data ? path==="config" ? "PUT" : "POST" : "GET",body:JSON.stringify(data)});
    assert.equal(r.status,status,path);
    return r.json();
  }
  async function chat(who) {
    const path="conversations/"+uid();
    await api(who,path+"/send",{message:{id:uid(),role:"user",text:"Hello",toolCalls:[],isError:false,isNote:false,createdAt:Date.now()}});
    for(let i=0;i<80;i++){
      await sleep(100);
      const c=await api(who,path);
      if(!c.run && c.messages.some(m=>m.role==="assistant" && m.text==="OK")) return;
    }
    assert.fail("chat timed out");
  }
  await start(plan);
  const admin = await api(alice,"me"), memberAccess = await api(bob,"me");
  assert.equal(admin.runtime,"node");
  assert.equal(admin.serverAdmin,true);
  assert.equal(admin.capabilities.serverAdmin,true);
  assert.equal(admin.capabilities.dynamicSSO,true);
  assert.equal(admin.capabilities.telemetry,false);
  assert.equal(memberAccess.serverAdmin,undefined);
  assert.equal(memberAccess.capabilities.serverAdmin,false);
  assert.equal(memberAccess.capabilities.dynamicSSO,false);
  await api(bob,"server",undefined,403);
  await api(bob,"server/issue",{name:"x"},403);
  await api(alice,"config/sso",{client:"old",secret:"invalid"},404);
  const state=await api(alice,"server");
  await api(alice,"server/block",{version:state.version,id:"alice",blocked:true},400);
  const issued=await api(alice,"server/issue",{version:state.version,name:"new member"});
  const member=(await api(issued.token,"me")).userId;
  assert.ok(!JSON.stringify(await api(alice,"server")).includes(issued.token));
  await api(issued.token,"server",undefined,403);
  await api(alice,"server/tokens",{version:state.version,enabled:false},409);
  const disabled=await api(alice,"server/tokens",{version:issued.version,enabled:false});
  await api(issued.token,"me",undefined,403);
  const enabled=await api(alice,"server/tokens",{version:disabled.version,enabled:true});
  await api(issued.token,"me");
  const revoked=await api(alice,"server/revoke",{version:enabled.version,id:member});
  assert.ok(revoked.users.find(x=>x.id===member).revoked);
  const renewed=await api(alice,"server/renew",{version:revoked.version,id:member});
  assert.equal((await api(renewed.token,"me")).userId,member);
  await api(issued.token,"me",undefined,401);
  const snapshot=await api(alice);
  const {config:c}=snapshot;
  assert.equal(snapshot.deployment.canTest,true);
  assert.equal(snapshot.deployment.summary.chat.name,snapshot.config.providers.find(p=>p.serverDefault).name);
  assert.equal((await api(bob)).deployment.summary,undefined);
  assert.equal(c.services.filter(s=>s.serverDefault).length,6);
  for(const key of Object.values(keys)) assert.ok(!JSON.stringify(snapshot).includes(key));
  const check="config/test-default/";
  await api(bob,check+"chat",{},403);
  await api(alice,check+"unknown",{},404);
  for(const role of Object.keys(keys)) {
    const result=role==="speech" ? await fetch(base(port)+"/api/"+check+role,{
      method:"POST",headers:{authorization:"Bearer "+alice,"content-type":"audio/wav"},body:"test"
    }).then(r=>r.json()) : await api(alice,check+role,{});
    assert.equal(result.ok,true,role);
    assert.deepEqual(calls.at(-1),[role,"Bearer "+keys[role]]);
  }
  broken="search";
  const bad=await api(alice,check+"search",{});
  assert.equal(bad.ok,false);
  assert.ok(!JSON.stringify(bad).includes("redact this"));
  assert.ok((await api(alice,check+"embedding",{})).ok);
  const ops=(ops,secrets,status)=>api(alice,"config/ops",{ops,secrets},status);
  const p=c.providers[0];
  await api(bob,"config/models",{id:p.id,baseURL:p.baseURL},403);
  const legacy=structuredClone(c);
  for(const x of [...legacy.providers,...legacy.services]) delete x.serverDefault;
  await api(alice,"config",{config:legacy});
  assert.equal((await api(alice)).config.providers[0].serverDefault,true);
  const put=item=>({op:"put",coll:"providers",item});
  await ops([put({...p,model:"override"})],undefined,403);
  await ops([],{["provider."+p.id]:token()},403);
  await ops([put({...p,id:uid()})],undefined,403);
  const mine={...p,name:"Personal",id:uid(),model:"user"};
  delete mine.serverDefault;
  const personal=token(), slot="provider."+mine.id;
  await ops([put(mine),{op:"select",providerID:mine.id}],{[slot]:personal});
  await chat(alice);
  assert.deepEqual(calls.findLast(([role])=>role==="chat"),["chat","Bearer "+personal]);
  await api(alice,check+"chat",{});
  assert.deepEqual(calls.findLast(([role])=>role==="chat"),["chat","Bearer "+keys.chat]);
  await stop();
  await start({chat:{...service("new"),allowPersonal:false},search:{kind:"free"}});
  await api(issued.token,"me",undefined,401);
  const locked=await api(alice);
  assert.equal(locked.config.providers.length,1);
  assert.equal(locked.config.selectedProviderID,p.id);
  assert.equal(locked.config.providers[0].model,"new");
  assert.equal(locked.config.mcpServers.filter(x=>x.enabled && x.defaultSearch).length,2);
  assert.ok(!locked.secretKeys.includes(slot));
  await ops([put(mine)],undefined,403);
  await ops([],{[slot]:token()},403);
  await api(alice,"config",{config:locked.config});
  await stop();
  await start({chat:service("final")});
  const restored=await api(alice);
  assert.equal(restored.config.selectedProviderID,mine.id);
  assert.equal(restored.config.providers[0].id,p.id);
  assert.ok(restored.secretKeys.includes(slot));
  assert.equal(restored.config.services.filter(x=>x.serverDefault).length,0);
  assert.equal(restored.config.mcpServers.filter(x=>x.defaultSearch).length,0);
  await chat(alice);
  assert.deepEqual(calls.findLast(([role])=>role==="chat"),["chat","Bearer "+personal]);
  const edit="config/defaults/";
  const original=await api(alice,edit+"chat");
  assert.equal(original.hasKey,true);
  assert.ok(!JSON.stringify(original).includes(keys.chat));
  const updated=token();
  const draft={version:original.version,config:service("hot"),key:updated};
  await api(bob,edit+"chat",undefined,403);
  for(const action of ["test","save"]) await api(bob,edit+"chat/"+action,draft,403);
  await api(alice,edit+"chat/save",{...draft,config:{model:"bad"}},400);
  assert.ok((await api(alice,edit+"chat/test",draft)).ok);
  assert.deepEqual(calls.at(-1),["chat","Bearer "+updated]);
  assert.equal((await api(bob)).config.providers[0].model,"final");
  assert.ok((await api(alice,edit+"chat/test",{...draft,key:null,config:{...service("other"),baseURL:origin+"/v1/"}})).ok);
  assert.deepEqual(calls.at(-1),["chat",undefined]);
  const search=await api(alice,edit+"search");
  const changed=await api(alice,edit+"chat/save",draft);
  assert.equal(changed.hasKey,true);
  assert.ok(!JSON.stringify(changed).includes(updated));
  await api(alice,edit+"chat/save",draft,409);
  assert.equal((await api(bob)).config.providers[0].model,"hot");
  assert.equal((await api(alice)).config.selectedProviderID,mine.id);
  await api(alice,edit+"search/save",{version:search.version,config:{kind:"free"}});
  assert.equal((await api(bob)).config.mcpServers.filter(x=>x.defaultSearch).length,2);
  assert.equal((await api(bob)).config.providers[0].model,"hot");
  await api(alice,edit+"chat/save",{version:changed.version,config:{...draft.config,allowPersonal:false}});
  assert.equal((await api(alice)).config.providers.length,1);
  await stop();
  await start(plan);
  assert.equal((await api(bob)).config.providers[0].model,"hot");
  assert.equal((await api(bob)).deployment.freeSearch,true);
  await api(alice,check+"chat",{});
  assert.deepEqual(calls.at(-1),["chat","Bearer "+updated]);
  const saved=await api(alice,edit+"chat");
  await api(alice,edit+"chat/save",{version:saved.version,config:null});
  assert.equal((await api(bob)).config.providers.length,0);
  assert.equal((await api(alice)).config.selectedProviderID,mine.id);
  assert.equal((await api(alice,edit+"chat")).hasKey,false);
  await api(alice,check+"chat",{},404);

  await stop();
  await start(plan,["ORG_SERVICE_MODE=managed","DEFAULT_ORG=Restricted","DEFAULT_ORG_OWNER=alice"]);
  const org=(await api(alice,"orgs")).orgs[0].id;
  assert.equal((await api(alice)).org.restricted,true);
  assert.equal((await api(alice)).deployment.canEdit,true);
  assert.equal((await api(alice,"me")).capabilities.serverAdmin,true);
  await api(alice,edit+"chat");
  await api(bob,edit+"chat",undefined,403);
  await api(renewed.token,"orgs");
  async function disconnect(action,body){
    const sockets=await Promise.all(["ws","o/"+org+"/ws"].map(async path=>{
      const ws=new WebSocket(base(port).replace("http:","ws:")+"/api/"+path,{headers:{authorization:"Bearer "+renewed.token}});
      await once(ws,"open");
      return ws;
    }));
    try {
      const closed=sockets.map(ws=>once(ws,"close",{signal:AbortSignal.timeout(4000)}));
      await api(alice,"server/"+action,{version:(await api(alice,"server")).version,...body});
      for(const [code] of await Promise.all(closed)) assert.equal(code,1008,action);
    } finally { for(const ws of sockets)ws.terminate(); }
  }
  await disconnect("block",{id:member,blocked:true});
  await api(alice,"server/block",{version:(await api(alice,"server")).version,id:member,blocked:false});
  await disconnect("tokens",{enabled:false});
  await api(alice,"server/tokens",{version:(await api(alice,"server")).version,enabled:true});
  await disconnect("revoke",{id:member});
});
