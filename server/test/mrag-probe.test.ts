import { test } from "node:test";
import assert from "node:assert/strict";
import {createHash,randomBytes} from "node:crypto";
import {demoProbe, isDemoProbeUser} from "../src/demoProbe";

test("Demo smoke credentials expire, cannot select a member or open a session", async () => {
  const token=randomBytes(32).toString("base64url");
  const digest=createHash("sha256").update(token).digest();
  const now=Date.now(), rev="a".repeat(40);
  const env={DEMO_SSO:"on",DEMO_REVISION:rev,DEMO_PROBE:[rev,now,digest.toString("base64url")].join(".")};
  const get=(path="/api/me",method="GET",headers={},host="demo.ardelva.com") =>
    new Request("https://"+host+path,{method,headers:{authorization:"Bearer "+token,...headers}});
  const user="mrag-smoke-"+digest.toString("hex").slice(0,20);
  assert.equal(isDemoProbeUser(env,user,now),true);
  for(const req of [get(),get("/api/config"),get("/api/memory","POST"),get("/api/memory/search","POST"),get("/api/ask","POST"),get("/api/memory/0123abcd?updated=123","DELETE")])
    assert.equal(await demoProbe(req,env,token,now+359999),user);
  for(const req of [get("/api/orgs"),get("/api/memory/0123abcd?updated=123&extra=1","DELETE"),get("/api/me?token=x"),get("/api/config","PUT"),get("/api/memory","DELETE"),
    get("/api/me","GET",{},"app.ardelva.com"),get("/api/me","GET",{"x-ardelva-browser":"1"}),
    get("/api/ws","GET",{upgrade:"websocket"}),get("/api/me","GET",{cookie:"x=y"})])
    assert.equal(await demoProbe(req,env,token,now),null);
  for(const diff of [{DEMO_SSO:"off"},{DEMO_REVISION:"f".repeat(40)},{DEMO_PROBE:"bad"},{DEMO_PROBE:undefined}])
    assert.equal(await demoProbe(get(),{...env,...diff},token,now),null);
  for(const time of [now-1,now+360000]) assert.equal(await demoProbe(get(),env,token,time),null);
  const other=randomBytes(32).toString("base64url");
  assert.equal(await demoProbe(get("/api/me","GET",{authorization:"Bearer "+other}),env,other,now),null);
});

test("50 temporary Demo identities have separate user objects and one absolute expiry", async () => {
  const tokens = Array.from({length:50}, () => randomBytes(32).toString("base64url"));
  const hashes = tokens.map(token => createHash("sha256").update(token).digest());
  const digests = hashes.map(hash => hash.toString("base64url"));
  const users = hashes.map(hash => "mrag-smoke-" + hash.toString("hex").slice(0,20));
  const now = Date.now(), rev = "e".repeat(40);
  const group = (list: string[]) => ({
    DEMO_SSO:"on", DEMO_REVISION:rev, DEMO_PROBE:[rev,now,list.join(",")].join("."),
  });
  const env = group(digests);
  const req = (token: string, headers = {}, path = "/api/me") => new Request("https://demo.ardelva.com" + path,
    {headers:{authorization:"Bearer " + token, ...headers}});
  const ids = await Promise.all(tokens.map(token => demoProbe(req(token),env,token,now+359999)));
  assert.deepEqual(ids,users);
  assert.equal(new Set(ids).size,50);
  assert.ok(users.every(id => isDemoProbeUser(env,id,now+359999)));
  assert.equal(isDemoProbeUser(env,"mrag-smoke-unknown",now),false);
  const token = tokens[0], other = randomBytes(32).toString("base64url");
  assert.equal(await demoProbe(req(other),env,other,now),null);
  assert.equal(await demoProbe(req(tokens[49]),env,token,now),null);
  for (const request of [req(token,{origin:"https://demo.ardelva.com"}),req(token,{cookie:"x=y"}),
    req(token,{"x-ardelva-browser":"1"}),req(token,{},"/api/orgs"),req(token,{},"/api/me?user=other")])
    assert.equal(await demoProbe(request,env,token,now),null);
  for (const time of [now-1,now+360000,NaN]) {
    assert.equal(await demoProbe(req(token),env,token,time),null);
    assert.equal(isDemoProbeUser(env,users[0],time),false);
  }
  // A distinct SHA-256 value sharing the 80-bit ID prefix must also fail.
  const collision = Buffer.from(hashes[0]);
  collision[31] ^= 1;
  const invalid = [digests[0],collision.toString("base64url"),digests[1].slice(0,42)+"B","bad",""];
  for (const broken of [group(digests.slice(0,2)),group(digests.slice(0,49)),group([...digests,...digests.slice(0,1)]),
    ...invalid.map(value => group([...digests.slice(0,49),value])),{...env,DEMO_REVISION:"b".repeat(40)},
    {...env,DEMO_SSO:"off"},{...env,DEMO_PROBE:undefined}]) {
    assert.equal(await demoProbe(req(token),broken,token,now),null);
    assert.equal(isDemoProbeUser(broken,users[0],now),false);
  }
  // Renewal cannot be presented early, extend the old secret, change
  // identity, select a different account, or access a different API.
  const renew = tokens.map(()=>randomBytes(32).toString("base64url"));
  const renewed = renew.map(t=>createHash("sha256").update(t).digest("base64url"));
  const rotate = (values:string[]) => ({...env, DEMO_PROBE:env.DEMO_PROBE+"."+values.join(",")});
  const pair=rotate(renewed);
  for(const [i,key] of renew.entries()){
    assert.equal(await demoProbe(req(key),pair,key,now+239999),null);
    assert.equal(await demoProbe(req(key),pair,key,now+240000),users[i]);
    assert.equal(await demoProbe(req(key),pair,key,now+599999),users[i]);
    assert.equal(await demoProbe(req(key),pair,key,now+600000),null);
    assert.equal(await demoProbe(req(tokens[i]),pair,tokens[i],now+360000),null);
    assert.equal(await demoProbe(req(key,{},"/api/orgs"),pair,key,now+400000),null);
    assert.equal(isDemoProbeUser(pair,users[i],now+599999),true);
  }
  for(const bad of [rotate(digests),rotate(renewed.slice(1)),rotate([]),
    rotate([...renewed.slice(1),digests[0]]),rotate([...renewed.slice(1),renewed[1]])]){
    assert.equal(await demoProbe(req(token),bad,token,now),null);
    assert.equal(await demoProbe(req(renew[0]),bad,renew[0],now+410000),null);
  }
});
