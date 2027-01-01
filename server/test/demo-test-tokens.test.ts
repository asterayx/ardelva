import test from "node:test";
import assert from "node:assert/strict";
import { Sessions } from "../src/sessions";
import { fakeSql } from "./memory-helpers";

function sessions(sql = fakeSql()) {
  const service = new Sessions(sql,()=>"visit-"+"x".repeat(43),1);
  service.init();
  return service;
}

test("Demo sessions retain only a digest and enforce expiry through cache, activity and restart",async t=>{
  t.mock.timers.enable({apis:["Date"],now:1_800_000_000_000});
  const db = fakeSql(), service = sessions(db);
  const a = await service.createTest("  验收  ",168);
  assert.ok("token" in a);
  const [uid,id,secret] = a.token.split("~");
  assert.equal(uid,"visit-"+"x".repeat(43));
  assert.equal(a.session.name,"验收");
  assert.ok(!JSON.stringify(db.exec("SELECT * FROM sessions").toArray()).includes(secret));
  assert.ok(!JSON.stringify(service.list()).includes(secret));
  assert.equal(await service.verify(id,secret),true);
  assert.equal(await sessions().verify(id,secret),false);
  const next = service.nextExpiry();
  assert.equal(next,Date.now()+7*86400000);
  t.mock.timers.tick(2*86400000);
  const web = await service.create("web","Browser");
  assert.equal(await service.verify(id,secret),true);
  assert.equal(await service.verify(id,web.token.split("~")[2]),false);
  const restarted = sessions(db);
  t.mock.timers.tick(5*86400000-1);
  assert.equal(await restarted.verify(id,secret),true);
  t.mock.timers.tick(1);
  assert.equal(await restarted.verify(id,secret),false);
  assert.deepEqual(restarted.expired(),[id]);
  assert.ok(!restarted.list().some(x=>x.id===id));
  restarted.revoke(id);
  assert.equal(restarted.nextExpiry(),null);
});

test("Demo rejects invalid labels, unbounded lifetime and concurrent excess issuance",async()=>{
  const service = sessions();
  for(const hours of [-1,0,2,721]) assert.ok("error" in await service.createTest("验收",hours));
  for(const name of [" ","x".repeat(41)]) assert.ok("error" in await service.createTest(name,1));
  const result = await Promise.all([1,24,168,720,1,1].map(h=>service.createTest("验收",h)));
  assert.equal(result.filter(x=>"token" in x).length,5);
  const first = result.find(x=>"token" in x)!;
  assert.ok("token" in first);
  const [,id,secret] = first.token.split("~");
  assert.ok(await service.verify(id,secret));
  service.revoke(id);
  assert.equal(await service.verify(id,secret),false);
  assert.ok("token" in await service.createTest("验收",1));
});

test("Upgrading a session store preserves existing logins and their idle timeout", async t => {
  t.mock.timers.enable({apis:["Date"],now:1_800_000_000_000});
  const db = fakeSql();
  const original = sessions(db);
  const {token} = await original.create("web","Browser");
  const [,id,secret] = token.split("~");
  db.exec("ALTER TABLE sessions DROP COLUMN expires");
  const upgraded = sessions(db);
  assert.ok(await upgraded.verify(id,secret));
  assert.equal(upgraded.nextExpiry(),null);
  assert.equal(upgraded.nextAnyExpiry(), 1_800_000_000_000 + 86_400_000);
  t.mock.timers.tick(86400001);
  assert.equal(await upgraded.verify(id,secret),false);
  assert.deepEqual(upgraded.expired(),[]);
  assert.deepEqual(upgraded.idleExpired(),[id]);
  assert.equal(upgraded.isExpired(id),true);
});

test("R3-P0-04: OIDC auth codes bind server platform and reject spoofed redeem platform", async () => {
  const service = sessions();
  const code1 = await service.createCode("chal-1", "iPhone", "ios");
  const [, id1, secret1] = code1.split("~");
  // 跨平台冒充桌面端兑换必须被拒绝
  const mismatch = await service.redeem(id1, secret1, "chal-1", "Spoofed Mac", "mac");
  assert.ok("error" in mismatch);
  assert.ok(mismatch.error.includes("平台"));

  // 同平台（或省略平台时使用服务端绑定平台）才能兑换，且会话平台锁定为 mobile
  const code2 = await service.createCode("chal-2", "iPhone", "ios");
  const [, id2, secret2] = code2.split("~");
  const ok = await service.redeem(id2, secret2, "chal-2");
  assert.ok("token" in ok);
  const [, iosSid] = ok.token.split("~");
  assert.equal(service.get(iosSid)?.platform, "ios");
  assert.equal(service.effectiveClientPlatform(iosSid), "mobile");

  // 移动端浏览器会话（web_mobile）与移动端桥接会话均判定为 mobile；桌面浏览器返回 web；Mac 返回 desktop
  const webMob = await service.create("web_mobile", "Mobile Safari");
  assert.equal(service.effectiveClientPlatform(webMob.session.id), "mobile");
  const webDesktop = await service.create("web", "Desktop Chrome");
  assert.equal(service.effectiveClientPlatform(webDesktop.session.id), "web");
  const macDesktop = await service.create("mac", "MacBook");
  assert.equal(service.effectiveClientPlatform(macDesktop.session.id), "desktop");
  const bridged = await service.create("web", "iOS WebView", iosSid);
  assert.equal(service.effectiveClientPlatform(bridged.session.id), "mobile");
});
