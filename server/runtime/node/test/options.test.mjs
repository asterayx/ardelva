import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {alarmOptions,applyInferenceGateway,vectorCacheBytes} from "../options.mjs";
import {createTelemetry} from "../telemetry.mjs";

test("alarm limits retain the defaults and reject invalid settings",()=>{
  assert.deepEqual(alarmOptions({}),{concurrency:8,interval:200});
  assert.deepEqual(alarmOptions({ALARM_CONCURRENCY:"24",ALARM_INTERVAL_MS:"50"}),{concurrency:24,interval:50});
  for (const n of ["-1","0","33","1.5","NaN"])
    assert.throws(()=>alarmOptions({ALARM_CONCURRENCY:n}),/CONCURRENCY/);
  for (const n of ["49","1001",""])
    assert.throws(()=>alarmOptions({ALARM_INTERVAL_MS:n}),/INTERVAL/);
});

test("gateway defaults are opt-in, role scoped, and respect explicit endpoints",()=>{
  const roles={chat:{model:"a"},speech:{baseURL:"https://example.org"},embedding:{},search:{},tts:{}};
  const config={SERVER_DEFAULTS:JSON.stringify(roles)};
  applyInferenceGateway(config);
  assert.deepEqual(JSON.parse(config.SERVER_DEFAULTS),roles);
  const baseURL=config.INFERENCE_GATEWAY_URL="http://inference:8000/v1";
  applyInferenceGateway(config);
  assert.deepEqual(JSON.parse(config.SERVER_DEFAULTS),{...roles,chat:{model:"a",baseURL},embedding:{baseURL}});
  for (const u of ["https://key@example.org","file:///test","https://example.org/?token=secret"])
    assert.throws(()=>applyInferenceGateway({INFERENCE_GATEWAY_URL:u}),/GATEWAY_URL/);
});

test("telemetry checks admin status on every request and isolates the collector",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"metrics-"));
  const socket=join(dir,"live.sock");
  let calls=0,admin=false,result="[[10,{\"a.gpu\":1}]]";
  const server=createServer((req,res)=>{
    calls++;
    assert.equal(req.url,"/history?900");
    assert.equal(req.headers.cookie,undefined);
    assert.equal(req.headers.authorization,undefined);
    res.writeHead(200,{"content-type":"application/json"});
    res.end(result);
  });
  t.after(()=>{ server.close();rmSync(dir,{recursive:true,force:true}); });
  server.listen(socket);
  await once(server,"listening");
  const gateway={fetch:async req=>{
    assert.equal(new URL(req.url).pathname,"/api/me");
    return Response.json({serverAdmin:admin});
  }};
  const route=createTelemetry({TELEMETRY_SOCKET:socket,TELEMETRY_LAYOUT:JSON.stringify([
    {title:"</script><script>oops",metrics:[{key:"a.gpu"}]}])});
  const get=(path="",headers={cookie:"session=test"},method="GET")=>
    route(new Request("https://localhost/telemetry/"+path,{headers,method}),{},gateway);
  assert.equal(createTelemetry({})().status,404);
  assert.equal((await get("",{})).status,401);
  assert.equal((await get("history")).status,403);
  admin=true;
  assert.equal((await get("",{cookie:"test",origin:"https://example.com"})).status,403);
  assert.equal((await get("history",{},"POST")).status,405);
  assert.equal((await get("history?seconds=1")).status,400);
  assert.equal((await get("extra")).status,404);
  const page=await get();
  assert.match(page.headers.get("content-security-policy"),/sha256-/);
  assert.doesNotMatch(await page.text(),/<script>oops/);
  assert.equal(calls,0);
  const response=await get("history?seconds=900",{authorization:"Bearer test"});
  assert.match(response.headers.get("cache-control"),/no-store/);
  assert.equal(await response.text(),result);
  for(result of ["invalid","[[0,{\"key\":\"secret\"}]]","[]".padEnd(4194305)]) {
    assert.equal((await get("history")).status,503);
  }
  admin=false;
  assert.equal((await get("history")).status,403);
  assert.equal(calls,4);
});

test("Vector index respects the process memory limit by default and supports opt-out",()=>{
  const mb=1024*1024;
  assert.equal(vectorCacheBytes({},512*mb),0);
  assert.equal(vectorCacheBytes({},1024*mb),128*mb);
  assert.equal(vectorCacheBytes({},2048*mb),384*mb);
  assert.equal(vectorCacheBytes({},8192*mb,2048*mb),384*mb);
  assert.equal(vectorCacheBytes({},0,2048*mb),384*mb);
  assert.equal(vectorCacheBytes({},8192*mb,8192*mb),640*mb);
  assert.equal(vectorCacheBytes({VPS_VECTOR_CACHE_MB:"0"}),0);
  assert.equal(vectorCacheBytes({VPS_VECTOR_CACHE_MB:"700"}),700*mb);
  for(const value of ["-1","0.5","4097","", "NaN"])
    assert.throws(()=>vectorCacheBytes({VPS_VECTOR_CACHE_MB:value}),/VECTOR_CACHE/);
});

test("internal inference gateway preserves fixed speech endpoints",()=>{
  const speech={kind:"deepgram",model:"nova-3"};
  const config={INFERENCE_GATEWAY_URL:"http://inference:8000/v1",SERVER_DEFAULTS:JSON.stringify({speech})};
  applyInferenceGateway(config);
  assert.deepEqual(JSON.parse(config.SERVER_DEFAULTS).speech,speech);
});
