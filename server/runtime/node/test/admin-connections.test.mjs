import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const token = () => randomBytes(32).toString("hex");

test("Google app and APNs key saved in server management override the environment file and survive a restart",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"ardelva-connections-"));
  const probe=createServer();
  probe.listen(0,"127.0.0.1");
  await once(probe,"listening");
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const base="http://127.0.0.1:"+port;
  const key=token(),fileSecret=token(),webSecret=token();
  writeFileSync(join(dir,"ardelva.env"),[
    "PUBLIC_URL="+base,"MASTER_KEY="+token(),"AUTH_TOKENS="+JSON.stringify({[key]:"owner"}),
    "SERVER_DEFAULTS={}","SERVER_DEFAULT_ADMINS=owner","GOOGLE_CLIENT_ID=file-client","GOOGLE_CLIENT_SECRET="+fileSecret,
  ].join("\n"),{mode:0o600});
  let proc;
  async function stop() {
    if(proc?.exitCode===null && !proc.signalCode){const exit=once(proc,"exit");proc.kill();await exit;}
  }
  t.after(async()=>{await stop();rmSync(dir,{recursive:true,force:true});});
  async function start(){
    proc=spawn(process.execPath,["dist/vps/server.mjs"],{env:{...process.env,HOST:"127.0.0.1",PORT:String(port),DATA_DIR:dir,ENV_FILE:join(dir,"ardelva.env")},stdio:"ignore"});
    for(let i=0;i<100;i++){
      if(await fetch(base+"/api/health").then(r=>r.ok,()=>false))return;
      await sleep(100);
    }
    assert.fail("server startup");
  }
  const headers={authorization:"Bearer "+key,"content-type":"application/json"};
  const pem=generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({type:"pkcs8",format:"pem"});
  const read=async()=>(await fetch(base+"/api/server",{headers})).json();
  let version;
  const command=async(action,body,status=200)=>{
    const r=await fetch(base+"/api/server/"+action,{method:"POST",headers,body:JSON.stringify({version,...body})});
    assert.equal(r.status,status,action);
    const text=await r.text();
    for(const secret of [fileSecret,webSecret,pem.split("\n")[1]]) assert.ok(!text.includes(secret));
    const data=JSON.parse(text);
    if(data.version)version=data.version;
    return data;
  };
  // What a member's device actually uses: the client in the consent URL, and whether push is available.
  const client=async()=>new URL((await (await fetch(base+"/api/calendar/google",{method:"POST",headers,body:"{}"})).json()).url).searchParams.get("client_id");
  const push=async()=>(await (await fetch(base+"/api/me",{headers})).json()).pushConfigured;

  await start();
  let view=await read();
  version=view.version;
  assert.deepEqual(view.google,{source:"file",client:"file-client",callback:base+"/auth/google/callback"});
  assert.equal(view.apns.source,"");
  assert.equal(await client(),"file-client");
  assert.equal(await push(),false);

  await command("google",{client:"web-client",secret:""},400);
  view=await command("google",{client:"web-client",secret:webSecret});
  assert.equal(view.google.source,"web");
  assert.equal(await client(),"web-client");
  // A blank secret keeps the saved one only while the client is unchanged.
  await command("google",{client:"web-client",secret:""});
  await command("google",{client:"other-client",secret:""},400);

  const apns={keyId:"ABCDE12345",teamId:"TEAM123456",topic:"com.example.app",voipTopic:"",key:pem};
  await command("apns",{...apns,key:"not a key"},400);
  await command("apns",{...apns,keyId:"short"},400);
  await command("apns",{...apns,key:""},400);
  assert.equal(await push(),false);
  view=await command("apns",apns);
  assert.deepEqual(view.apns,{source:"web",keyId:"ABCDE12345",teamId:"TEAM123456",topic:"com.example.app",voipTopic:""});
  assert.equal(await push(),true);
  view=await command("apns",{...apns,topic:"com.example.other",key:""});
  assert.equal(view.apns.topic,"com.example.other");

  await stop();
  await start();
  view=await read();
  assert.equal(view.google.client,"web-client");
  assert.equal(view.apns.topic,"com.example.other");
  assert.equal(await client(),"web-client");
  assert.equal(await push(),true);

  view=await command("google",{remove:true});
  assert.equal(view.google.source,"file");
  assert.equal(await client(),"file-client");
  await command("google",{remove:true},400);
  view=await command("apns",{remove:true});
  assert.equal(view.apns.source,"");
  assert.equal(await push(),false);
});
