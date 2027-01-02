import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, readdirSync, openAsBlob, readFileSync, existsSync, openSync, fsyncSync, closeSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

export function database(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000");
  return db;
}

function cursor(rows, rowsWritten = 0) {
  return {
    rowsWritten,
    toArray: () => rows,
    one() {
      if (rows.length !== 1) throw new Error("Expected exactly one row");
      return rows[0];
    },
    [Symbol.iterator]: () => rows[Symbol.iterator]()
  };
}

export function storage(db) {
  let depth = 0;
  const sql = {
    exec(query, ...values) {
      // Migrations include multi-statement DDL and trigger bodies. Only execute
      // whole scripts for unbound SQL. Never interpolate parameters into them.
      if (!values.length && /^\s*CREATE\b/i.test(query)) {
        db.exec(query);
        return cursor([]);
      }
      const stmt = db.prepare(query);
      if (query.slice(stmt.sourceSQL.length).trim()) {
        if (values.length) throw Error("Unexpected trailing SQL with parameters");
        db.exec(query);
        return cursor([]);
      }
      const args = values.map(v => v instanceof ArrayBuffer ? new Uint8Array(v)
        : typeof v === "boolean" ? Number(v) : v ?? null);
      if (!stmt.columns().length) return cursor([], stmt.run(...args).changes);
      const rows = stmt.all(...args);
      for (const row of rows) for (const [key, value] of Object.entries(row)) {
        if (value instanceof Uint8Array) row[key] = value.slice().buffer;
      }
      return cursor(rows, /\bRETURNING\b/i.test(query) ? db.prepare("SELECT changes() n").get().n : 0);
    }
  };
  return {
    sql,
    transactionSync(fn) {
      const point = "app" + depth;
      db.exec("SAVEPOINT " + point);
      depth++;
      try {
        const result = fn();
        if (typeof result?.then === "function") throw Error("Asynchronous transaction");
        db.exec("RELEASE " + point);
        return result;
      } catch (err) {
        db.exec("ROLLBACK TO " + point + "; RELEASE " + point);
        throw err;
      } finally { depth--; }
    }
  };
}

// Logical object keys never become pathnames. File generations are immutable.
// On power loss a generation may be unreferenced, but a published row always
// points to a flushed file. Collect abandoned generations under the writer lock.
export function bucket(db, dir) {
  mkdirSync(dir, {recursive:true});
  db.exec(`CREATE TABLE IF NOT EXISTS blobs(
    key TEXT PRIMARY KEY, file TEXT UNIQUE NOT NULL, size INTEGER, time INTEGER, meta TEXT)`);
  const referenced = db.prepare("SELECT 1 FROM blobs WHERE file=?");
  for (const file of readdirSync(dir)) {
    if (/^[0-9a-f]{48}(?:\.tmp)?$/.test(file) && !referenced.get(file)) unlinkSync(join(dir,file));
  }
  const find = db.prepare("SELECT * FROM blobs WHERE key=?");
  const info = row => ({key:row.key,size:row.size,uploaded:new Date(row.time),...JSON.parse(row.meta)});
  // A native file-backed Blob opens the pathname lazily, even for streams.
  // Keep a generation alive until its last reader goes away. Startup also
  // collects any unreferenced generations left behind by a crash.
  const readers=new Map();
  const release=file=>{
    const pin=readers.get(file);
    if(--pin.count===0){
      readers.delete(file);
      if(pin.removed)remove(file);
    }
  };
  const finalized=new FinalizationRegistry(release);
  const remove = file => {
    const pin=readers.get(file);
    if(pin){pin.removed=true;return;}
    if (!file) return;
    try { unlinkSync(join(dir,file)); }
    catch (err) { if (err.code !== "ENOENT") console.warn("Blob cleanup deferred"); }
  };
  return {
    async head(key) {
      const row = find.get(key);
      return row ? info(row) : null;
    },
    async list({prefix="",limit=1000}={}) {
      const rows = db.prepare("SELECT * FROM blobs WHERE instr(key,?)=1 ORDER BY key LIMIT ?").all(prefix,limit+1);
      return {objects:rows.slice(0,limit).map(info),truncated:rows.length>limit};
    },
    async get(key, {range}={}) {
      const row = find.get(key);
      if (!row) return null;
      const path=join(dir,row.file);
      const backed=row.size>256*1024;
      const pin=readers.get(row.file)??{count:0,removed:false};
      const retain=target=>{
        if(backed){readers.set(row.file,pin);pin.count++;finalized.register(target,row.file);}
        return target;
      };
      let file;
      if(backed){
        readers.set(row.file,pin);
        pin.count++;
        try {
          const blob=await openAsBlob(path);
          file=retain(range?blob.slice(range.offset,range.offset+range.length):blob);
        } finally { release(row.file); }
      }else{
        file=new Blob([readFileSync(path)]);
        if(range)file=file.slice(range.offset,range.offset+range.length);
      }
      return {...info(row),range, get body(){return retain(file.stream())}, arrayBuffer:()=>retain(file.arrayBuffer()),
        text:()=>retain(file.text()),json:async()=>JSON.parse(await retain(file.text())),blob:async()=>file};
    },
    async put(key, value, {httpMetadata={},customMetadata={}}={}) {
      const file = randomBytes(24).toString("hex");
      const path = join(dir,file);
      const tmp = path + ".tmp";
      const handle = await open(tmp,"wx",0o600);
      let size;
      try {
        try {
          const stream = value instanceof ReadableStream ? value : new Response(value).body;
          if (stream) await handle.writeFile(stream);
          await handle.sync();
          size = (await handle.stat()).size;
        } finally { await handle.close(); }
        renameSync(tmp,path);
        const fd = openSync(dir,"r");
        try { fsyncSync(fd); } finally { closeSync(fd); }
        const old = find.get(key);
        db.prepare("INSERT OR REPLACE INTO blobs VALUES(?,?,?,?,?)")
          .run(key,file,size,Date.now(),JSON.stringify({httpMetadata,customMetadata}));
        remove(old?.file);
      } finally { if (existsSync(tmp)) remove(file + ".tmp"); }
      return info(find.get(key));
    },
    async delete(keys) {
      for (const key of Array.isArray(keys)?keys:[keys]) {
        remove(db.prepare("DELETE FROM blobs WHERE key=? RETURNING file").get(key)?.file);
      }
    }
  };
}
