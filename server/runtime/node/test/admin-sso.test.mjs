import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, sign, generateKeyPairSync, createHash } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";


const token = () => randomBytes(32).toString("hex");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

let ISSUER;
const CLIENT_ID="client",CLIENT_SECRET=token();
const b64url = (b) => Buffer.from(b).toString("base64url");

// MARK: 模拟 IdP

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES384", use: "sig" };
let currentUser = { sub: "alice01", email: "alice@example.com",email_verified:true, name: "Alice" };
const codes = new Map();

function idToken(claims) {
  const h = b64url(JSON.stringify({ alg: "ES384", kid: "k1", typ: "JWT" }));
  const p = b64url(JSON.stringify(claims));
  const sig = sign("sha384", Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${b64url(sig)}`;
}

const idp = createServer((req, res) => {
  const url = new URL(req.url, ISSUER);
  if (url.pathname.endsWith("/.well-known/openid-configuration")) {
    const issuer=url.origin+url.pathname.split("/.well-known/")[0];
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({
      issuer, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${ISSUER}/jwks`,
    }));
  }
  if (url.pathname === "/oidc/jwks") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ keys: [jwk] })); }
  if (url.pathname === "/oidc/auth") {
    // 「用户已登录」：直接带授权码回跳
    const q = url.searchParams;
    assert.equal(q.get("client_id"), CLIENT_ID);
    assert.equal(q.get("code_challenge_method"), "S256");
    const code = b64url(randomBytes(16));
    codes.set(code, { user: currentUser, nonce: q.get("nonce"), challenge: q.get("code_challenge"), redirect: q.get("redirect_uri") });
    res.writeHead(302, { location: `${q.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(q.get("state"))}` });
    return res.end();
  }
  if (url.pathname.endsWith("/token") && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const f = new URLSearchParams(body);
      const basic = Buffer.from((req.headers.authorization ?? "").replace("Basic ", ""), "base64").toString();
      const c = codes.get(f.get("code"));
      codes.delete(f.get("code"));
      const ok = basic === `${CLIENT_ID}:${CLIENT_SECRET}` && c && c.redirect === f.get("redirect_uri")
        && b64url(createHash("sha256").update(f.get("code_verifier") ?? "").digest()) === c.challenge;
      res.setHeader("content-type", "application/json");
      if (!ok) { res.statusCode = 400; return res.end(JSON.stringify({ error: "invalid_grant" })); }
      const now = Math.floor(Date.now() / 1000);
      res.end(JSON.stringify({
        access_token: "opaque", token_type: "Bearer",
        id_token: idToken({ iss: url.origin+url.pathname.slice(0,-6), aud: CLIENT_ID, sub: c.user.sub, email: c.user.email, email_verified: c.user.email_verified, name: c.user.name, nonce: c.nonce, iat: now, exp: now + 3600 }),
      }));
    });
    return;
  }
  res.statusCode = 404;
  res.end();
});

test("only a verified OIDC draft can be activated; sessions, policy and token recovery are independent",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"ardelva-admin-"));
  ISSUER="http://127.0.0.1:"+await listen(idp)+"/oidc";
  const probe=createServer();
  const port=await listen(probe);
  await new Promise(resolve=>probe.close(resolve));
  const base="http://127.0.0.1:"+port;
  const key=token();
  writeFileSync(join(dir,"ardelva.env"),[
    "PUBLIC_URL="+base, "ALLOW_PRIVATE_HOSTS=127.0.0.1","MASTER_KEY="+token(),
    "AUTH_TOKENS="+JSON.stringify({[key]:"owner"}),"SERVER_DEFAULTS={}","SERVER_DEFAULT_ADMINS=owner"
  ].join("\n"),{mode:0o600});
  let proc;
  async function stop() {
    if(proc?.exitCode===null && !proc.signalCode){const exit=once(proc,"exit");proc.kill();await exit;}
  }
  t.after(async()=>{await stop();idp.close();rmSync(dir,{recursive:true,force:true});});
  async function start(){
    proc=spawn(process.execPath,["dist/vps/server.mjs"],{env:{...process.env,HOST:"127.0.0.1",PORT:String(port),DATA_DIR:dir,ENV_FILE:join(dir,"ardelva.env")},stdio:"ignore"});
    for(let i=0;i<100;i++){
      if(await fetch(base+"/api/health").then(r=>r.ok,()=>false))return;
      await sleep(100);
    }
    assert.fail("server startup");
  }
  await start();
  const read=async()=> (await fetch(base+"/api/server",{headers:{authorization:"Bearer "+key}})).json();
  let version=(await read()).version;
  const command=async(action,body,status=200)=>{
    const r=await fetch(base+"/api/server/"+action,{method:"POST",headers:{authorization:"Bearer "+key,"content-type":"application/json"},body:JSON.stringify({version,...body})});
    assert.equal(r.status,status,action);
    const data=await r.json();
    if(data.version)version=data.version;
    assert.ok(!JSON.stringify(data).includes(CLIENT_SECRET));
    return {...data,cookie:r.headers.get("set-cookie")?.split(";")[0]};
  };
  const draft={provider:"Logto",client:CLIENT_ID,secret:CLIENT_SECRET,issuer:ISSUER,domains:"example.com",register:true,label:"Work"};
  const get=(url,cookie="")=>fetch(url,{headers:{cookie},redirect:"manual"});
  const cb=async url=>(await get(url)).headers.get("location");
  await command("discover",{issuer:"http://example.org"},400);
  await command("discover",draft);
  await command("enable",{id:"bogus"},409);
  const bad=await command("test",{...draft,secret:"wrong"});
  assert.equal((await get(await cb(bad.url),bad.cookie)).status,400);
  await command("enable",{id:bad.id},409);
  async function activate(config){
    const test=await command("test",config);
    const callback=await cb(test.url);
    await command("enable",{id:test.id},409);
    assert.equal((await get(callback)).status,400);
    assert.equal((await get(callback,test.cookie)).status,200);
    assert.equal((await get(callback,test.cookie)).status,400);
    assert.equal((await command("progress",{id:test.id})).status,"verified");
    await command("enable",{id:test.id});
  }
  await activate(draft);
  const login=async()=>{
    const start=await get(base+"/auth/login");
    return get(await cb(start.headers.get("location")),start.headers.get("set-cookie").split(";")[0]);
  };
  const r=await login();
  assert.equal(r.status,302);
  const cookie=r.headers.getSetCookie().find(x=>x.startsWith("ardelva_session=")).split(";")[0];
  const me=await (await get(base+"/api/me",cookie)).json();
  assert.match(me.userId,/^oidc-/);
  assert.equal(me.capabilities.editDefaults,undefined);
  assert.equal((await get(base+"/api/config/defaults/chat",cookie)).status,403);
  assert.equal((await get(base+"/api/server",cookie)).status,403);
  await command("block",{id:me.userId,blocked:true});
  assert.equal((await get(base+"/api/me",cookie)).status,403);
  await command("block",{id:me.userId,blocked:false});
  await activate({...draft,secret:"",register:false});
  assert.equal((await login()).status,302);
  currentUser={...currentUser,sub:"new-user"};
  assert.notEqual((await login()).status,302);
  await stop();
  await start();
  assert.equal((await read()).enabled,true);
  assert.equal((await (await get(base+"/api/health")).json()).ssoLabel,"Work");
  currentUser={...currentUser,sub:"alice01"};
  const second=ISSUER+"-second";
  await command("test",{...draft,issuer:second,secret:""},400);
  await activate({...draft,issuer:second});
  const secondSession=(await login()).headers.getSetCookie().find(x=>x.startsWith("ardelva_session=")).split(";")[0];
  assert.notEqual((await (await get(base+"/api/me",secondSession)).json()).userId,me.userId);
  await command("disable",{});
  assert.equal((await (await get(base+"/api/health")).json()).login,"token");
  assert.equal((await read()).enabled,false);
});

test("static OIDC allowlisted admins can manage defaults without server or user administration",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"ardelva-admin-"));
  ISSUER="http://127.0.0.1:"+await listen(idp)+"/oidc";
  const probe=createServer();
  const port=await listen(probe);
  await new Promise(resolve=>probe.close(resolve));
  const base="http://127.0.0.1:"+port;
  currentUser={...currentUser,sub:"alice01"};
  writeFileSync(join(dir,"ardelva.env"),[
    "PUBLIC_URL="+base, "ALLOW_PRIVATE_HOSTS=127.0.0.1","MASTER_KEY="+randomBytes(32).toString("base64"),
    "OIDC_ISSUER="+ISSUER,"OIDC_CLIENT_ID="+CLIENT_ID,"OIDC_CLIENT_SECRET="+CLIENT_SECRET,
    "SERVER_DEFAULTS={}","SERVER_DEFAULT_ADMINS=lt-alice01"
  ].join("\n"),{mode:0o600});
  let proc;
  async function stop() {
    if(proc?.exitCode===null && !proc.signalCode){const exit=once(proc,"exit");proc.kill();await exit;}
  }
  t.after(async()=>{await stop();idp.close();rmSync(dir,{recursive:true,force:true});});
  async function start(){
    proc=spawn(process.execPath,["dist/vps/server.mjs"],{env:{...process.env,HOST:"127.0.0.1",PORT:String(port),DATA_DIR:dir,ENV_FILE:join(dir,"ardelva.env")},stdio:"ignore"});
    for(let i=0;i<100;i++){
      if(await fetch(base+"/api/health").then(r=>r.ok,()=>false))return;
      await sleep(100);
    }
    assert.fail("server startup");
  }
  await start();
  const get=(url,cookie="")=>fetch(url,{headers:{cookie},redirect:"manual"});
  const cb=async url=>(await get(url)).headers.get("location");
  const login=async()=>{
    const start=await get(base+"/auth/login");
    return get(await cb(start.headers.get("location")),start.headers.get("set-cookie").split(";")[0]);
  };
  const r=await login();
  assert.equal(r.status,302);
  const cookie=r.headers.getSetCookie().find(x=>x.startsWith("ardelva_session=")).split(";")[0];
  const me=await (await get(base+"/api/me",cookie)).json();
  assert.equal(me.userId,"lt-alice01");
  assert.equal(me.capabilities.editDefaults,true);
  assert.equal(me.capabilities.serverAdmin,false);
  assert.equal(me.capabilities.telemetry,false);
  assert.equal((await get(base+"/api/server",cookie)).status,403);
  const path=base+"/api/config/defaults/search";
  const {deployment}=await (await get(base+"/api/config",cookie)).json();
  assert.ok(deployment.canTest && deployment.canEdit);
  const {version}=await (await get(path,cookie)).json();
  const save=key=>fetch(path+"/save",{method:"POST",headers:{cookie:key,"x-ardelva":"1",
    "content-type":"application/json"},body:JSON.stringify({version,config:{kind:"free"}})});
  assert.equal((await save(cookie)).status,200);
  assert.equal((await (await get(base+"/api/config",cookie)).json()).deployment.freeSearch,true);
  currentUser={...currentUser,sub:"bob02"};
  const other=(await login()).headers.getSetCookie().find(x=>x.startsWith("ardelva_session=")).split(";")[0];
  assert.equal((await (await get(base+"/api/me",other)).json()).capabilities.editDefaults,undefined);
  assert.equal((await get(path,other)).status,403);
  assert.equal((await save(other)).status,403);
  const ask=base+"/api/o/o-ardelvaknowledge0001/spaces/test/knowledge/test";
  for(const headers of [{},{authorization:"Bearer invalid"}])
    assert.equal((await fetch(ask,{method:"POST",headers})).status,401);
});
