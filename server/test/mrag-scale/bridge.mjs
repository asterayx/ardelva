// Run from server after the isolated Demo dry-run. The only socket is on loopback.
// Load both release artifacts and route a real HTTP/2 request over a service binding.
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {dirname,join} from "node:path";
import {createHash,randomBytes} from "node:crypto";
import {connect,createServer} from "node:http2";
import {once} from "node:events";
import {Miniflare,convertV4MiniflareOptions} from "miniflare";
import {bridgeSocket} from "./bridge-socket.mjs";
import {hosted} from "./transport.mjs";
import {pathSample} from "./path.mjs";
import {drive} from "./drive.mjs";
const cfg=JSON.parse(readFileSync("dist/demo/scale.json"));
const job=JSON.parse(readFileSync("dist/demo-scale/wrangler.json"));
assert.equal(cfg.name,"ardelva-demo");
assert.deepEqual(cfg.services,[{binding:"SYNTHETIC",service:job.name}]);
job.main=join(process.cwd(),"dist/demo-scale",job.main);
assert.equal(job.name,"ardelva-demo-mrag");
assert.equal(job.vars.ALLOW_FULL,"off");
const ticket=randomBytes(32).toString("base64url");
cfg.vars.SCALE_VERIFIER=[cfg.vars.DEMO_REVISION,Date.now(),createHash("sha256").update(ticket).digest("hex")].join(".");
let outbound=0;
function options(c,root,extra){
  const files=readdirSync(root,{recursive:true}).filter(f=>/\.(m?js|wasm)$/.test(f))
    .map(f=>join(root,f)).filter(f=>f!==c.main);
  return {name:c.name,compatibilityDate:c.compatibility_date,compatibilityFlags:c.compatibility_flags,
    modulesRoot:root,modules:[c.main,...files].map(path=>({type:path.endsWith(".wasm")?"CompiledWasm":"ESModule",path})),
    bindings:c.vars,durableObjects:Object.fromEntries(c.durable_objects.bindings.map(b=>[b.name,{className:b.class_name,useSQLite:true}])),
    outboundService:()=>{outbound++;return new Response(null,{status:403});},...extra};
}
const mf=new Miniflare(convertV4MiniflareOptions({cf:false,host:"127.0.0.1",workers:[
  options(cfg,dirname(cfg.main),{serviceBindings:{SYNTHETIC:job.name},r2Buckets:["FILES"]}),
  options(job,dirname(job.main)),
]}));
const url="https://demo.ardelva.com/api/mrag-scale";
const server=createServer();
server.on("stream",async (stream,headers)=>{
  try {
    assert.equal(headers[":path"],"/api/mrag-scale");
    const chunks=[];
    for await(const chunk of stream)chunks.push(chunk);
    const res=await mf.dispatchFetch(url,{method:headers[":method"],body:Buffer.concat(chunks),
      headers:Object.fromEntries(Object.entries(headers).filter(([k])=>k[0]!==":"))});
    const ms=res.headers.get("x-scale-router-ms");
    stream.respond({":status":res.status,...(ms!==null?{"x-scale-router-ms":ms}:{})});
    stream.end(Buffer.from(await res.arrayBuffer()));
  }catch{stream.close();}
});
server.listen(0,"127.0.0.1");
await once(server,"listening");
const client=hosted(ticket,row=>console.error(JSON.stringify(row)),()=>connect("http://127.0.0.1:"+server.address().port),()=>assert.fail(),{perUser:true});
let socket;
try {
  await mf.ready;
  assert.equal(cfg.vars.SCALE_RELEASE,job.vars.RUN);
  for(const [run,status] of [[job.vars.RUN,204],[crypto.randomUUID(),404]]){
    const check=await mf.dispatchFetch(url,{method:"HEAD",headers:{"x-scale-release":run}});
    assert.equal(check.status,status);
  }
  const mismatch=await mf.getWorker(job.name);
  const refused=await mismatch.fetch("https://synthetic/run",{method:"POST",headers:{"x-scale-release":crypto.randomUUID()},body:'{"op":"abi"}'});
  assert.equal(refused.status,409);
  await refused.text();
  const res=await mf.dispatchFetch(url,{method:"POST",body:'{"op":"abi"}'});
  assert.equal(res.status,404);
  await res.text();
  if(process.argv.includes("--socket"))socket=await bridgeSocket(mf,url,ticket,row=>console.error(JSON.stringify(row)));
  const send=(input,signal)=>((input.op==="query" || input.op==="path") && socket ? socket : client).send(input,signal);
  const result=await drive(send,process.argv.includes("--isolation")?"isolation":"smoke",(event,data)=>console.log(JSON.stringify({event,data})));
  if(!result.ok)process.exitCode=1;
  if(result.ok || result.violations.join()==="p95"){
    console.error(JSON.stringify(await pathSample(send,1,1,10)));
  }
  assert.equal(outbound,0);
  console.error(JSON.stringify({anonymous:res.status,outbound}));
} finally {
  socket?.close();
  client.close();
  server.close();
  await mf.dispose();
}
