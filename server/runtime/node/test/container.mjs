// Exercise the actual release image with a new volume and a local-only port.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, copyFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer } from "node:net";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { once } from "node:events";

const image = process.env.ARDELVA_IMAGE;
assert(image,"ARDELVA_IMAGE is required");
const socket = createServer();
socket.listen(0,"127.0.0.1");
await once(socket,"listening");
const port = socket.address().port;
socket.close();
const origin = "http://127.0.0.1:"+port;
const cwd = mkdtempSync(join(tmpdir(),"ardelva-release-"));
const project = "test-"+randomBytes(8).toString("hex");
const compose = (...args)=>execFileSync("docker",["compose","-p",project,...args],{
  cwd, env:{...process.env,ARDELVA_TOOLS_IMAGE:image.replace("ardelva-vps:","ardelva-tools:"),ARDELVA_PORT:String(port)},encoding:"utf8",timeout:220000
});
// Use a test-only local relay into the app's private socket. No production
// TCP listener, host bind, socket permission change or Docker API in the app.
async function testResident() {
  const path=join(cwd,"test.sock");
  const id=compose("ps","-q","app").trim();
  const clients=new Set();
  const relay=createServer(stream=>{
    const proc=spawn("docker",["exec","-i",id,"node","-e",`
      const pipe=require("node:net").connect("/ipc/sandbox.sock");
      process.stdin.pipe(pipe).pipe(process.stdout);
      pipe.on("close",()=>process.stdin.destroy());
    `],{stdio:["pipe","pipe","inherit"]});
    clients.add(stream);
    stream.pipe(proc.stdin);
    proc.stdout.pipe(stream);
    proc.stdin.on("error",()=>stream.destroy());
    stream.on("error",()=>stream.destroy());
    stream.on("close",()=>{clients.delete(stream);proc.stdin.end();});
  });
  relay.listen(path);
  await once(relay,"listening");
  try {
    const test=spawn(process.execPath,["runtime/node/test/sandbox.mjs"],{
      env:{...process.env,TEST_RESIDENT_SOCKET:path},stdio:"inherit"
    });
    assert.equal((await once(test,"exit"))[0],0,"resident worker integration");
  } finally {
    for(const stream of clients) stream.destroy();
    relay.close();
  }
}
const key = randomBytes(32).toString("base64");
const owner = randomBytes(32).toString("base64url");
const member = randomBytes(32).toString("base64url");
const request = (path,opts={},token=owner)=>fetch(origin+path,{...opts,
  headers:{...opts.headers,...(token?{authorization:"Bearer "+token}:{})},signal:AbortSignal.timeout(8000)});
async function ready() {
  for(let i=0;i<100;i++) {
    try {
      const health = await (await request("/api/health")).json();
      if (health.ok && health.origin===origin) return;
    } catch {}
    await sleep(300);
  }
  throw Error("Container not ready");
}
const put = (path,body,type="application/json")=>request(path,{
  method:"PUT",headers:{"content-type":type},body
});
const file = "/api/notes/file?path=sample.md";
const version = async()=> {
  assert.equal((await request("/api/me",{},null)).status,401);
  assert.equal((await (await request("/api/me")).json()).userId,"owner");
  assert.equal((await request("/internal/verify-session")).status,404);
  assert.equal((await request("/%63dn-cgi/debug")).status,404);
  assert.match(await (await request("/")).text(),/id="root"/);
  assert.ok((await (await request("/version.json")).json()).hash);
};
try {
  copyFileSync(new URL("../compose.yaml",import.meta.url),join(cwd,"compose.yaml"));
  if (process.env.TEST_SANDBOX==="1") {
    const tag=image.replace(/^ardelva-vps:/,"");
    assert.match(tag,/^[a-zA-Z0-9_.-]+$/);
    const override=readFileSync(new URL("../sandbox/compose.sandbox.yaml",import.meta.url),"utf8");
    writeFileSync(join(cwd,"compose.override.yaml"),override.replaceAll("RELEASE_TAG",tag));
  }
  mkdirSync(join(cwd,"private"),{mode:0o700});
  const cfg=join(cwd,"private/ardelva.env");
  writeFileSync(cfg,["MAX_REQUEST_MB=1","MASTER_KEY="+key,"PUBLIC_URL="+origin,
    "AUTH_TOKENS="+JSON.stringify({[owner]:"owner",[member]:"member"})].join("\n"));
  chmodSync(cfg,0o444); // mkdtemp parent is private; compatible with rootless Docker.
  compose("up","-d","--pull","never");
  await ready();
  await version();
  // Exercise the actual split bundle, worker URL and SQLite runtime in
  // the read-only image. The fixture is local to this process, under tmpfs.
  compose("exec","-T","app","node","--input-type=module","-e",readFileSync(new URL("./vector-bundle.mjs",import.meta.url),"utf8"));
  const huge = Buffer.alloc(1024*1024+1);
  for (const body of [huge, new Blob([huge]).stream()]) {
    const res = await request("/api/notes/file",{method:"PUT",body,duplex:"half"});
    assert.equal(res.status,413);
  }
  if (process.env.CHROMIUM_PATH) {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
    try {
      const page = await browser.newPage({locale:"zh-CN"});
      const errors = [];
      page.on("pageerror",e=>errors.push(e.message));
      await page.goto(origin+"/chat");
      await page.getByPlaceholder("访问令牌").fill(owner);
      await page.getByRole("button",{name:"进入",exact:true}).click();
      await page.locator(".composer textarea").waitFor();
      assert.equal(await page.evaluate(()=>localStorage.getItem("ardelva.token")),null);
      const cookie = (await page.context().cookies()).find(c=>c.name==="ardelva_session");
      assert.ok(cookie?.httpOnly && !cookie.value.includes(owner));
      await page.reload();
      await page.locator(".composer textarea").waitFor();
      assert.deepEqual(errors,[]);
      console.log("Browser login, HttpOnly session and reload passed");
    } finally { await browser.close(); }
  }
  assert.notEqual(compose("exec","-T","app","id","-u").trim(),"0");
  const ws = new WebSocket(origin.replace(/^http/,"ws")+"/api/ws?token="+owner);
  await once(ws,"open",{signal:AbortSignal.timeout(5000)});
  ws.send(JSON.stringify({type:"hello",lastSeq:0}));
  const ack = await once(ws,"message",{signal:AbortSignal.timeout(5000)});
  assert.equal(JSON.parse(ack[0]).type,"hello_ack");
  ws.close();
  const note = await put("/api/notes/file",JSON.stringify({path:"sample.md",content:"persist",baseRev:0}));
  assert.equal(note.status,200);
  const id=(await note.json()).note.id;
  {
    assert.deepEqual(compose("ps","--services","--status","running").trim().split("\n").sort(),["app","tools"]);
    if(process.env.TEST_SANDBOX!=="1"){
      await testResident();
      compose("exec","-T","tools","sh","-c","test ! -e /var/run/docker.sock && test ! -e /config/ardelva.env && test ! -e /data/node-v1");
    }
    compose("exec","-T","app","sh","-c","test ! -e /var/run/docker.sock && test -S /ipc/sandbox.sock");
    const response=await request("/api/notes/pdf-export",{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id})
    });
    let job=(await response.json()).job;
    for(let i=0;i<240 && ["pending","running"].includes(job?.status);i++){
      await sleep(1000);
      job=(await (await request("/api/notes/pdf-export?id="+id)).json()).job;
    }
    assert.equal(job?.status,"done",JSON.stringify(job));
    console.log("Compose app to isolated PDF worker passed");
  }
  const bytes = Uint8Array.from([137,80,78,71,13,10,26,10,0,1,2,3]);
  const uploaded = await put("/api/notes/blob?path=example.png",bytes,"image/png");
  assert.equal(uploaded.status,200);
  const raw="/api/notes/raw?id="+(await uploaded.json()).note.id;
  for (const action of ["restart","recreate"]) {
    if(action==="restart") compose("restart","app");
    else {
      compose("kill","-s","SIGKILL","app");
      compose("up","-d","--force-recreate","--no-deps","--pull","never","app");
    }
    await ready();
    await version();
    assert.equal((await (await request(file)).json()).content,"persist");
    assert.equal((await request(file,{},member)).status,404);
    assert.deepEqual(new Uint8Array(await (await request(raw)).arrayBuffer()),bytes);
    assert.notEqual((await request(raw,{},member)).status,200);
  }
  console.log("Compose, login, isolation, WebSocket, SQLite and attachment recovery passed");
} catch(e) {
  console.error(compose("logs","--tail","15","app","tools").slice(-1400));
  throw e;
} finally {
  compose("down","-v","--timeout","45");
  rmSync(cwd,{recursive:true,force:true});
}
