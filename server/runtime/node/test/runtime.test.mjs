import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { knowledgeQueue } from "../knowledge-queue.mjs";
import { createHost } from "../host.mjs";
import { database, storage, bucket } from "../storage.mjs";

function temp(t) {
  const root = mkdtempSync(join(tmpdir(),"ardelva-node-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test("Knowledge requests yield between admissions, reject overflow and free disconnected slots",async()=>{
  const admit=knowledgeQueue(2),active=new AbortController(),closed=new AbortController();
  const order=[];
  const first=admit(active.signal).then(ok=>{assert.ok(ok);order.push("first");});
  const cancelled=admit(closed.signal);
  assert.equal(await admit(active.signal),false);
  closed.abort();
  await assert.rejects(cancelled,{name:"AbortError"});
  assert.throws(()=>admit(closed.signal),{name:"AbortError"});
  const last=admit(active.signal).then(ok=>{assert.ok(ok);order.push("last");});
  setImmediate(()=>order.push("other I/O"));
  await Promise.all([first,last]);
  assert.deepEqual(order,["first","other I/O","last"]);
});

test("SQLite bindings, result counts, BLOBs, nested savepoints and rollback", t=>{
  const db = database(":memory:");
  t.after(()=>db.close());
  const {sql,transactionSync:tx} = storage(db);
  sql.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, body BLOB); CREATE INDEX ix ON notes(body)");
  const data = Uint8Array.of(0,255,8).buffer;
  tx(()=>{
    assert.equal(sql.exec("INSERT INTO notes VALUES(?,?)",1,data).rowsWritten,1);
    assert.throws(()=>tx(()=>{
      sql.exec("DELETE FROM notes");
      throw Error("abort");
    }),/abort/);
    assert.deepEqual(sql.exec("SELECT body FROM notes").one().body,data);
  });
  assert.throws(()=>tx(()=>{
    tx(()=>sql.exec("INSERT INTO notes VALUES(2,NULL)"));
    sql.exec("INSERT INTO notes VALUES(1,NULL)");
  }),/UNIQUE/);
  assert.equal(sql.exec("UPDATE notes SET body=NULL WHERE id=2").rowsWritten,0);
  assert.equal(sql.exec("DELETE FROM notes RETURNING id").one().id,1);
  assert.throws(()=>sql.exec("SELECT * FROM notes").one(),/exactly/);
  assert.throws(()=>sql.exec("SELECT ?; DROP TABLE notes",1),/trailing/);
  assert.throws(()=>tx(async()=>{}),/Asynchronous/);
});

test("attachments use opaque filenames, recover metadata and survive failed replacement", async t=>{
  const root = temp(t);
  const dir = join(root,"files");
  const db = database(join(root,"index.db"));
  t.after(()=>db.close());
  const files = bucket(db,dir);
  const key = "../secret";
  await files.put(key,"hello",{httpMetadata:{contentType:"text/plain"}});
  assert.equal(readdirSync(dir).length,1);
  assert.match(readdirSync(dir)[0],/^[0-9a-f]{48}$/);
  await assert.rejects(files.put(key,new ReadableStream({start(c){c.error(Error("abort"));}})));
  const restored = bucket(db,dir);
  assert.equal((await restored.head(key)).httpMetadata.contentType,"text/plain");
  assert.equal(await (await restored.get(key,{range:{offset:1,length:3}})).text(),"ell");
  await restored.put(key,"new");
  assert.equal(await (await restored.get(key)).text(),"new");
  assert.equal((await files.list({prefix:"../"})).objects.length,1);
  await restored.delete([key]);
  assert.equal(await files.get(key),null);
  assert.deepEqual(readdirSync(dir),[]);
});

test("in-flight attachment reads keep their generation across replace and delete",async t=>{
  const dir=temp(t),db=database(":memory:");
  t.after(()=>db.close());
  const files=bucket(db,dir);
  for(const value of ["old","a".repeat(400000)]){
    await files.put("k",value);
    const before=await files.get("k");
    await files.put("k","new");
    const after=await files.get("k");
    await files.delete("k");
    assert.equal(await before.text(),value);
    assert.equal(await after.text(),"new");
    assert.equal(await files.get("k"),null);
  }
});

test("unexpected future volume format fails closed",async t=>{
  const root=temp(t);
  const host=createHost(root,{MASTER_KEY:"test-key"},{});
  await host.close();
  const db=database(join(root,"node-v1/catalog.db"));
  db.exec("UPDATE settings SET v='2' WHERE k='format'");
  db.close();
  assert.throws(()=>createHost(root,{MASTER_KEY:"test-key"},{}),/Unsupported data format/);
});

const fresh = ()=>({MASTER_KEY:"test-key"});
test("single writer, immutable master key, legacy and missing data fail closed",async t=>{
  const root = temp(t);
  const env = fresh();
  const host = createHost(root,env,{USER:class {}});
  try {
    assert.throws(()=>createHost(root,fresh(),{}),/locked/);
    const id = env.USER.idFromName("owner");
    renameSync(join(root,"node-v1",id+".db"),join(root,"missing"));
    assert.throws(()=>env.USER.get(id),/missing/);
  } finally { await host.close(); }
  assert.throws(()=>createHost(root,{MASTER_KEY:"different"},{}),/mismatch/);
  mkdirSync(join(root,"state"));
  assert.throws(()=>createHost(root,fresh(),{}),/Legacy/);
});

test("one initialization per object, namespace isolation, restart, alarm redelivery and rearm",async t=>{
  const root = temp(t);
  let starts=0, alarms=0, finished=false;
  class Actor {
    constructor(ctx) {
      this.ctx=ctx;
      ctx.blockConcurrencyWhile(async()=>{
        starts++;
        await sleep(20);
        ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY)");
      });
    }
    async fetch() {
      this.ctx.waitUntil(sleep(40).then(()=>{finished=true;}));
      await this.ctx.storage.setAlarm(Date.now()+60000);
      return this.ctx.storage.sql.exec("INSERT INTO log DEFAULT VALUES RETURNING id").one().id;
    }
    async alarm() {
      alarms++;
      assert.equal(await this.ctx.storage.getAlarm(),null);
      if (alarms===1) await this.ctx.storage.setAlarm(Date.now());
    }
  }
  const classes={USER:Actor,ORG:Actor};
  const env = fresh();
  const host = createHost(root,env,classes);
  const id=env.USER.idFromName("owner");
  try {
    assert.notEqual(env.ORG.idFromName("owner"),id);
    assert.throws(()=>env.ORG.idFromString(id),/Unknown/);
    const obj=env.USER.get(id);
    assert.deepEqual(await Promise.all([obj.fetch("https://local"),obj.fetch("https://local")]),[1,2]);
    assert.equal(starts,1);
  } finally { await host.close(); }
  assert.ok(finished);
  // Simulate the exact on-disk state left by a kill after claiming an alarm.
  const catalog=database(join(root,"node-v1/catalog.db"));
  assert.ok(catalog.prepare("SELECT due FROM objects WHERE id=?").get(id).due);
  catalog.prepare("UPDATE objects SET running=1,due=NULL WHERE id=?").run(id);
  catalog.close();
  const next=fresh();
  const reopened=createHost(root,next,classes);
  try {
    assert.equal(next.USER.idFromName("owner"),id);
    for(let i=0;alarms<2 && i<100;i++) await sleep(50);
    assert.equal(alarms,2);
    assert.equal(await next.USER.get(id).fetch("https://local"),3);
    assert.equal(starts,2);
  } finally { await reopened.close(); }
});
