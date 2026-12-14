import { test } from "node:test";
import assert from "node:assert/strict";
import {createHash,randomBytes} from "node:crypto";
import {demoProbe} from "../src/demoProbe";

test("Demo smoke credentials expire, cannot select a member or open a session", async () => {
  const token=randomBytes(32).toString("base64url");
  const digest=createHash("sha256").update(token).digest();
  const now=Date.now(), rev="a".repeat(40);
  const env={DEMO_SSO:"on",DEMO_REVISION:rev,DEMO_PROBE:[rev,now,digest.toString("base64url")].join(".")};
  const get=(path="/api/me",method="GET",headers={},host="demo.ardelva.com") =>
    new Request("https://"+host+path,{method,headers:{authorization:"Bearer "+token,...headers}});
  const user="mrag-smoke-"+digest.toString("hex").slice(0,20);
  for(const req of [get(),get("/api/config"),get("/api/memory","POST"),get("/api/memory/search","POST"),get("/api/ask","POST"),get("/api/memory/0123abcd","DELETE")])
    assert.equal(await demoProbe(req,env,token,now+359999),user);
  for(const req of [get("/api/orgs"),get("/api/me?token=x"),get("/api/config","PUT"),get("/api/memory","DELETE"),
    get("/api/me","GET",{},"app.ardelva.com"),get("/api/me","GET",{"x-ardelva-browser":"1"}),
    get("/api/ws","GET",{upgrade:"websocket"}),get("/api/me","GET",{cookie:"x=y"})])
    assert.equal(await demoProbe(req,env,token,now),null);
  for(const diff of [{DEMO_SSO:"off"},{DEMO_REVISION:"f".repeat(40)},{DEMO_PROBE:"bad"},{DEMO_PROBE:undefined}])
    assert.equal(await demoProbe(get(),{...env,...diff},token,now),null);
  for(const time of [now-1,now+360000]) assert.equal(await demoProbe(get(),env,token,time),null);
  const other=randomBytes(32).toString("base64url");
  assert.equal(await demoProbe(get("/api/me","GET",{authorization:"Bearer "+other}),env,other,now),null);
});
