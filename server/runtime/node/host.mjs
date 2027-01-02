import { randomBytes, createHash } from "node:crypto";
import { mkdirSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { database, storage, bucket } from "./storage.mjs";
import { vectorSearch } from "./vector-search.mjs";
import { forward } from "./objects.mjs";

import { alarmOptions, vectorCacheBytes } from "./options.mjs";

const idleMs = 5 * 60_000;

// One writer for the entire installation. SQLite's process lock is released
// even after SIGKILL. Never let two hosts serve the same installation.
export function createHost(root, env, classes) {
  if (existsSync(join(root,"state"))) throw Error("Legacy data detected. Use a separate Node data directory.");
  const dir = join(root,"node-v1");
  mkdirSync(dir,{recursive:true,mode:0o700});
  const lock = new DatabaseSync(join(dir,"writer.lock"));
  let catalog;
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const path = join(dir,"catalog.db");
    if (!existsSync(path) && readdirSync(dir).some(f=>!f.startsWith("writer.lock")))
      throw Error("Missing catalog. Restore from backup.");
    catalog = database(path);
    catalog.exec(`
      CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS objects(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, due INTEGER,
        running INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        UNIQUE(kind,name));
      CREATE INDEX IF NOT EXISTS alarms ON objects(due) WHERE due IS NOT NULL;
    `);
    const key = createHash("sha256").update(env.MASTER_KEY).digest("hex");
    // A missing marker denotes the original, compatible layout.
    catalog.prepare("INSERT OR IGNORE INTO settings VALUES('format','1')").run();
    if(catalog.prepare("SELECT v FROM settings WHERE k='format'").get()?.v!=="1")
      throw Error("Unsupported data format. Restore a compatible backup.");
    catalog.prepare("INSERT OR IGNORE INTO settings VALUES('master',?)").run(key);
    if (catalog.prepare("SELECT v FROM settings WHERE k='master'").get().v !== key)
      throw Error("MASTER_KEY mismatch. Restore the original configuration.");
    env.FILES = bucket(catalog,join(dir,"files"));
    return runtime(dir,env,classes,catalog,lock);
  } catch (e) {
    catalog?.close();
    lock.close();
    throw e;
  }
}

function runtime(dir,env,classes,catalog,lock) {
  const budget=vectorCacheBytes(env);
  const vectors=vectorSearch(budget);
  const live = new Map();
  const tasks = new Set();
  const firing = new Set();
  let stopping = false;
  const report = err => console.error("Object event failed",err.name,err.code ?? "");
  const find = catalog.prepare("SELECT id FROM objects WHERE kind=? AND name=?");
  const get = catalog.prepare("SELECT * FROM objects WHERE id=?");
  function track(entry,promise) {
    entry.busy++;
    const task = Promise.resolve(promise).finally(()=>{
      entry.busy--;
      entry.last = Date.now();
      tasks.delete(task);
    });
    tasks.add(task);
    return task;
  }
  function activate(id) {
    if (live.has(id)) return live.get(id);
    const {kind} = get.get(id);
    if (!existsSync(join(dir,id+".db"))) throw Error("Object database missing");
    const db = database(join(dir,id+".db"));
    const sockets = new Map();
    const init = [];
    const entry = {kind,db,sockets,busy:0,last:Date.now()};
    const store=storage(db);
    if(kind==="ORG" && budget>0){
      // Coalesce bursts of index commits. Only a stable snapshot may be
      // rebuilt after repeated changes. Never serve the previous generation.
      let lastStamp, changedAt=0, quietUntil=0;
      store.sql.localVectors=async args=>{
        const now=performance.now();
        if(lastStamp!==args.stamp){
          if(lastStamp && now-changedAt<3000) quietUntil=now+1500;
          lastStamp=args.stamp;
          changedAt=now;
        }
        return now<quietUntil ? null : vectors.search(join(dir,id+".db"),args);
      };
    }
    const ctx = {
      id,
      storage: {
        ...store,
        async getAlarm() { return get.get(id).due; },
        async setAlarm(at) {
          if (!Number.isSafeInteger(+at)) throw Error("Invalid alarm");
          catalog.prepare("UPDATE objects SET due=? WHERE id=?").run(+at,id);
        }
      },
      blockConcurrencyWhile(fn) { const result=Promise.resolve().then(fn); init.push(result); return result; },
      waitUntil(p) { track(entry,p).catch(report); },
      getTags: ws => sockets.get(ws) ?? [],
      getWebSockets: tag => Array.from(sockets.keys()).filter(ws=>!tag || sockets.get(ws).includes(tag)),
      acceptWebSocket(ws,tags=[]) {
        sockets.set(ws,tags);
        const event = (method,...args) => {
          const task = Promise.resolve().then(()=>entry.object[method]?.(ws,...args));
          track(entry,task).catch(err=>{report(err);ws.close(1011);});
        };
        ws.addEventListener("message",e=>{if(ws.readyState===1)event("webSocketMessage",e.data); });
        ws.addEventListener("close",()=>{ sockets.delete(ws); event("webSocketClose"); });
        ws.addEventListener("error",()=>event("webSocketError",new Error("Socket error")));
      }
    };
    live.set(id,entry);
    entry.ready = Promise.resolve().then(async()=>{
      entry.object = new classes[kind](ctx,env);
      await Promise.all(init);
      return entry.object;
    }).catch(err=>{live.delete(id);db.close();throw err;});
    return entry;
  }
  function invoke(id,fn) {
    const entry = activate(id);
    return track(entry,entry.ready.then(fn));
  }
  for (const kind of Object.keys(classes)) {
    env[kind] = {
      idFromName(name) {
        if (typeof name !== "string" || !name) throw Error("Expected object name");
        const found = find.get(kind,name);
        if (found) return found.id;
        const id = randomBytes(32).toString("hex");
        // Initialize the database before publishing its unique id.
        database(join(dir,id+".db")).close();
        catalog.prepare("INSERT INTO objects(id,kind,name) VALUES(?,?,?)").run(id,kind,name);
        return id;
      },
      idFromString(id) {
        if (!/^[0-9a-f]{64}$/.test(id) || get.get(id)?.kind!==kind) throw Error("Unknown object");
        return id;
      },
      get(id) {
        this.idFromString(id);
        if (!existsSync(join(dir,id+".db"))) throw Error("Object database missing");
        return {fetch:(req,init)=>invoke(id,o=>o.fetch(req instanceof Request && !init ? req : forward(req,init)))};
      },
      getByName(name) { return this.get(this.idFromName(name)); }
    };
  }

  // Move a due alarm to running before dispatch. A replacement alarm set
  // during the callback survives completion. Recover interrupted deliveries.
  catalog.exec("UPDATE objects SET due=0,running=0 WHERE running=1");
  async function deliver(id) {
    firing.add(id);
    catalog.prepare("UPDATE objects SET due=NULL,running=1 WHERE id=?").run(id);
    try {
      await invoke(id,obj=>obj.alarm());
      catalog.prepare("UPDATE objects SET running=0,attempts=0 WHERE id=?").run(id);
    } catch (e) {
      report(e);
      const retry = Date.now()+Math.min(300_000,1000 * 2**Math.min(9,get.get(id).attempts));
      catalog.prepare("UPDATE objects SET running=0,attempts=attempts+1,due=min(coalesce(due,?),?) WHERE id=?")
        .run(retry,retry,id);
    } finally { firing.delete(id); }
  }
  const { concurrency, interval } = alarmOptions(env);
  const due = catalog.prepare("SELECT id FROM objects WHERE due<=? AND running=0 ORDER BY due LIMIT ?");
  const ticker = setInterval(()=>{
    for (const {id} of due.all(Date.now(),Math.max(0,concurrency-firing.size))) void deliver(id);
  },interval);
  const gc = setInterval(()=>{
    for (const [id,entry] of live) {
      if (entry.busy || entry.sockets.size || Date.now()-entry.last<idleMs) continue;
      entry.db.close();
      live.delete(id);
    }
  },30_000);
  return {
    defaults: {
      status() {
        return {seconds:Math.floor(process.uptime()),node:process.version,active:live.size};
      },
      users(name) {
        const rows=name ? catalog.prepare("SELECT id,name FROM objects WHERE kind='USER' AND name=?").all(name)
          : catalog.prepare("SELECT id,name FROM objects WHERE kind='USER' ORDER BY name").all();
        const users=[];
        for (const row of rows) {
          const existing=live.get(row.id)?.db;
          const db=existing ?? new DatabaseSync(join(dir,row.id+".db"),{readOnly:true});
          try {
            // Object creation alone is not evidence of successful authentication.
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv'").get()) continue;
            const data=Object.fromEntries(db.prepare("SELECT key,value FROM kv WHERE key IN ('account.confirmed','profile')").all().map(v=>[v.key,v.value]));
            if (!data.profile && data["account.confirmed"]!=="1") continue;
            const profile=JSON.parse(data.profile || "null");
            users.push({id:row.name,name:profile?.name,email:profile?.email});
          } finally { if (!existing) db.close(); }
        }
        return users;
      },
      disconnect(name) {
        const row=find.get("USER",name);
        for (const [id,entry] of live) {
          if (id!==row?.id && entry.kind!=="ORG_HUB") continue;
          for (const [socket,tags] of entry.sockets) {
            if (id===row?.id || tags.includes("u:"+name)) socket.close(1008,"Access changed");
          }
        }
      },
      read(role) { return catalog.prepare("SELECT v FROM settings WHERE k=?").get("default."+role)?.v; },
      write(role,value) {
        catalog.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)").run("default."+role,value);
      },
      publish() {
        for (const entry of live.values()) entry.object?.refreshDefaults?.();
      }
    },
    async close() {
      if (stopping) return;
      stopping=true;
      clearInterval(ticker);
      clearInterval(gc);
      while(tasks.size || firing.size) {
        await Promise.allSettled([...tasks]);
        await new Promise(resolve=>setImmediate(resolve));
      }
      await vectors.close();
      for (const entry of live.values()) entry.db.close();
      catalog.close();
      lock.close();
    }
  };
}
