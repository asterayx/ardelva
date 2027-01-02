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

test("local defaults are immutable, personal providers and API keys stay account-scoped", async t => {
  const dir = mkdtempSync(join(tmpdir(),"ardelva-personal-api-"));
  const alice = token(), bob = token(), master = token();
  const calls = [];
  function gateway(label) {
    const server = createServer(async (req,res) => {
      if (req.url === "/v1/models") {
        res.end(JSON.stringify({data:[{id:"a"},{id:"b"}]}));
        return;
      }
      if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
      let body = "";
      for await (const part of req) body += part;
      calls.push([label, JSON.parse(body).model, req.headers.authorization]);
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.end('data: {"choices":[{"delta":{"role":"assistant","content":"OK"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    t.after(()=>server.close());
    return server;
  }
  const base = port => "http://127.0.0.1:"+port;
  const local = base(await listen(gateway("local")))+"/v1";
  const external = base(await listen(gateway("external")))+"/v1";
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
  async function start(model) {
    writeFileSync(join(dir,"ardelva.env"),[
      "MASTER_KEY="+master, "AUTH_TOKENS="+JSON.stringify({[alice]:"alice",[bob]:"bob"}),
      "PUBLIC_URL="+base(port), "ALLOW_PRIVATE_HOSTS=127.0.0.1", "DEFAULT_LLM_BASE_URL="+local,
      "DEFAULT_LLM_MODEL="+model, 'LOCAL_CHAT_MODELS=[{"name":"Local A","id":"a"},{"name":"Local B","id":"b"}]'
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
  await start("a");
  const {config:c,rev}=await api(alice);
  const p=c.providers[0], service=c.services.find(s=>s.kind==="openaiEmbedding");
  assert.equal(p.name,"Local A");
  assert.deepEqual((await api(alice,"config/local-models")).models,["a","b"]);
  const ops=(who,ops,secrets,status)=>api(who,"config/ops",{ops,secrets},status);
  const put=item=>({op:"put",coll:"providers",item});
  const select=providerID=>({op:"select",providerID});
  const id=uid();
  for(const blocked of [
    put({...p,model:"b"}),put({...p,id,baseURL:local+"/chat/completions",model:"b"}),
    {op:"delete",coll:"providers",id:p.id},{op:"put",coll:"services",item:{...service,model:"other"}},
    {op:"delete",coll:"services",id:service.id},select("b")
  ]) await ops(alice,[blocked],undefined,403);
  await ops(alice,[],{["provider."+p.id]:token()},403);
  await api(alice,"config",{config:{...c,providers:[{...p,model:"b"}]}},403);
  await api(alice,"config",{secrets:{["service."+service.id]:token()}},403);
  assert.equal((await api(alice)).rev,rev);
  await api(alice,"config",{config:c});
  const mine={...p,id,name:"My API",model:"external",baseURL:external};
  const first=token(),second=token();
  await ops(alice,[put(mine),select(id)],{["provider."+id]:first});
  assert.equal((await api(bob)).config.providers.length,1);
  assert.ok(!JSON.stringify(await api(alice)).includes(first));
  await ops(bob,[put(mine),select(id)],{["provider."+id]:second});
  await chat(alice);
  await chat(bob);
  assert.deepEqual(calls.slice(-2),[["external","external","Bearer "+first],["external","external","Bearer "+second]]);
  await ops(alice,[select(p.id)]);
  await stop();
  await start("b");
  const a=(await api(alice)).config;
  assert.equal(a.providers[0].id,p.id);
  assert.equal(a.providers[0].model,"b");
  assert.equal(a.selectedProviderID,p.id);
  assert.deepEqual(a.services,c.services);
  assert.equal((await api(bob)).config.selectedProviderID,id);
  await chat(alice);
  await chat(bob);
  assert.deepEqual(calls.slice(-2),[["local","b",undefined],["external","external","Bearer "+second]]);
});
