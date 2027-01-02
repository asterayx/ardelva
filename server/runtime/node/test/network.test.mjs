import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {createSecureServer} from "node:http2";
import {createServer} from "node:https";
import {tmpdir} from "node:os";
import {join} from "node:path";
import tls from "node:tls";
import {installNetwork} from "../network.mjs";

// APNs (api.push.apple.com) only speaks HTTP/2, so outbound fetch has to
// offer h2 in the TLS handshake. These servers stand in for it on loopback.
const dir=mkdtempSync(join(tmpdir(),"network-"));
execFileSync("openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1","-nodes",
  "-days","2","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost",
  "-keyout",join(dir,"key.pem"),"-out",join(dir,"cert.pem")],{stdio:"ignore"});
const key=readFileSync(join(dir,"key.pem")),cert=readFileSync(join(dir,"cert.pem"),"utf8");
rmSync(dir,{recursive:true,force:true});
tls.setDefaultCACertificates([...tls.getCACertificates("default"),cert]);
installNetwork({ALLOW_PRIVATE_HOSTS:"localhost"});

// The client keeps idle connections open, so closing has to drop them.
async function listen(t,server) {
  const sockets=new Set();
  server.on("secureConnection",s=>{ sockets.add(s);s.on("close",()=>sockets.delete(s)); });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>new Promise(done=>{ server.close(done);for (const s of sockets) s.destroy(); }));
  return "https://localhost:"+server.address().port;
}
// No allowHTTP1: a client that offers only http/1.1 fails the handshake.
const h2=(t,handler)=>listen(t,createSecureServer({key,cert},handler));

test("fetch reaches an HTTP/2-only server such as APNs",async t=>{
  let seen;
  const origin=await h2(t,(req,res)=>{
    const chunks=[];
    req.on("data",c=>chunks.push(c));
    req.on("end",()=>{
      seen={version:req.httpVersion,path:req.url,topic:req.headers["apns-topic"],body:Buffer.concat(chunks).toString()};
      res.writeHead(200,{"apns-id":"1"});
      res.end();
    });
  });
  const res=await fetch(origin+"/3/device/abc",{method:"POST",
    headers:{authorization:"bearer x","apns-topic":"app.example","content-type":"application/json"},
    body:JSON.stringify({aps:{alert:"hi"}})});
  assert.equal(res.status,200);
  assert.equal(res.headers.get("apns-id"),"1");
  assert.deepEqual(seen,{version:"2.0",path:"/3/device/abc",topic:"app.example",body:'{"aps":{"alert":"hi"}}'});
});

test("a streamed HTTP/2 response arrives chunk by chunk and can be aborted",async t=>{
  let release,closed;
  const done=new Promise(r=>closed=r);
  const origin=await h2(t,(req,res)=>{
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.write("data: one\n\n");
    release=()=>res.write("data: two\n\n");
    res.on("close",closed);
  });
  const abort=new AbortController();
  const res=await fetch(origin+"/v1/chat/completions",{signal:abort.signal});
  const reader=res.body.pipeThrough(new TextDecoderStream()).getReader();
  // The first event is readable while the server still holds the stream open.
  assert.equal((await reader.read()).value,"data: one\n\n");
  release();
  assert.equal((await reader.read()).value,"data: two\n\n");
  abort.abort();
  await assert.rejects(reader.read(),{name:"AbortError"});
  await done;
});

test("concurrent requests to one HTTP/2 origin all complete",async t=>{
  const origin=await h2(t,(req,res)=>setTimeout(()=>res.end(req.url),20));
  const paths=Array.from({length:20},(_,i)=>"/"+i);
  const bodies=await Promise.all(paths.map(async p=>(await fetch(origin+p)).text()));
  assert.deepEqual(bodies,paths);
});

test("HTTP/1.1-only servers still work",async t=>{
  const origin=await listen(t,createServer({key,cert},(req,res)=>res.end(req.httpVersion)));
  assert.equal(await (await fetch(origin)).text(),"1.1");
});

test("private addresses stay blocked unless allowed",async t=>{
  const origin=await h2(t,(req,res)=>res.end("secret"));
  const port=new URL(origin).port;
  await assert.rejects(fetch("https://127.0.0.1:"+port+"/"),e=>/127\.0\.0\.1/.test(e.cause?.message));
});
