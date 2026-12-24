import {tableDocument} from "../../src/library";
import type {TableMeta} from "../../src/tables/types";
import {changedPages,joinPages,pageSize} from "./sqlitePages";
import type { Database, SqlValue } from "sql.js";
import { deviceRequest, sqlite, syncTables } from "./deviceService";
import { clock } from "./clock";

export const engine=sqlite();
export type Store = {nativePages?:Parameters<typeof deviceRequest>[5];read:(key:string)=>Promise<unknown>; write:(changes:Map<string,unknown>,catalog?:string,definitions?:Record<string,string>)=>Promise<void>};
export function sqlAdapter(db:Database) {
  return {exec(query:string,...values:SqlValue[]){
    const output=db.exec(query,values.length?values:undefined).at(-1);
    const rows=output?.values.map(values=>Object.fromEntries(output.columns.map((k,i)=>[k,values[i]])))??[];
    return Object.assign(rows,{toArray:()=>rows,rowsWritten:db.getRowsModified(),one(){
      if(rows.length!==1)throw Error("本地数据异常");
      return rows[0];
    }});
  }};
}

async function openStore(name:string):Promise<IDBDatabase> {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(name,1);
    request.onupgradeneeded=()=>request.result.createObjectStore("vault");
    // Opening a suspended browser database may never fire an error. A late
    // connection must be closed without running work outside the library lock.
    const timer=setTimeout(()=>{
      request.onsuccess=()=>request.result.close();
      reject(Error("打开本机知识库超时，请重试"));
    },30000);
    request.onsuccess=()=>{clearTimeout(timer);resolve(request.result)};
    request.onerror=()=>{clearTimeout(timer);reject(request.error)};
  });
}
// Read the manifest and its pages in ONE readonly transaction. A different tab
// may be preparing a write, but IndexedDB only exposes a complete commit.
function readVault(database:IDBDatabase, keys:string[]) {
  // A suspended WebKit transaction can stop delivering request events
  // even after open() succeeded. Expire only reads, never race a commit.
  return new Promise<{values:Map<string,unknown>;paged?:Uint8Array}>((resolve,reject)=>{
    const tx=database.transaction("vault");
    const vault=tx.objectStore("vault");
    const requests=new Map([...new Set(keys)].map(key=>[key,vault.get(key)]));
    const sqlite=requests.get("sqlite");
    let pages:IDBRequest[]=[];
    // Enqueue synchronously in onsuccess. WebKit can auto-close the transaction
    // before an async continuation. Legacy stores contain sqlite bytes directly.
    if (sqlite) sqlite.onsuccess=()=>{
      const size=sqlite.result;
      if (typeof size!=="number") return;
      try {
        if (!Number.isSafeInteger(size) || size<=0) throw Error("本地数据库不完整");
        pages=Array.from({length:Math.ceil(size/pageSize)},(_,i)=>vault.get("sqlite:"+i));
      } catch (error) { reject(error); tx.abort(); }
    };
    const timer=setTimeout(()=>{
      reject(Error("读取本机知识库超时，请重试"));
      try { tx.abort(); } catch { /* already finished */ }
    },30000);
    tx.oncomplete=()=>{
      clearTimeout(timer);
      try {
        const values=new Map<string,unknown>();
        for (const [key,request] of requests) {
          const value=request.result;
          values.set(key,value?.ardelvaBlobBytes instanceof ArrayBuffer && typeof value.type==="string"
            ? new Blob([value.ardelvaBlobBytes],{type:value.type}) : value);
        }
        const paged=pages.length ? joinPages(pages.map(page=>page.result),sqlite!.result) : undefined;
        if (paged) values.set("sqlite",paged);
        resolve({values,paged});
      } catch (error) { reject(error); }
    };
    tx.onabort=()=>{
      clearTimeout(timer);
      reject(tx.error??Error("读取本机知识库失败，请重试"));
    };
  });
}

export async function readReplica(user:string,keys:string[]) {
  if(!user||!navigator.locks)throw Error("当前浏览器无法安全打开本机知识库");
  const db=await openStore("ardelva.library."+user);
  try { return (await readVault(db,keys)).values; }
  finally { db.close(); }
}

class StaleSnapshot extends Error {}

// SQLite 计算、附件读取都在锁外。每次读取都带上同一事务里的版本，
// 最后在短写锁内比较版本，旧快照只重算、绝不覆盖其他页面的提交。
function browserStore(database:IDBDatabase, check:()=>void):Store {
  let generation:unknown;
  let started=false;
  let previous:Uint8Array|undefined;
  return {
    async read(key){
      const {values,paged}=await readVault(database,[key,"generation"]);
      if (started && generation!==values.get("generation")) throw new StaleSnapshot();
      generation=values.get("generation");
      started=true;
      if (key==="sqlite") previous=paged;
      return values.get(key);
    },
    async write(changes){
      if (!started) await this.read("generation");
      const bytes=changes.get("sqlite");
      if(bytes instanceof Uint8Array){
        for(const [i,page] of changedPages(previous,bytes))changes.set("sqlite:"+i,page);
        changes.set("sqlite",bytes.length);
      }
      changes.set("generation",crypto.randomUUID());
      // 兼容仍持有旧版写锁的页面。只在锁内创建事务，后续顺序由 IndexedDB 保证。
      const start = () => new Promise<void>((resolve,reject)=>{
        check();
        const tx=database.transaction("vault","readwrite");
        tx.oncomplete=()=>resolve();
        tx.onabort=()=>reject(tx.error??Error("本机存储不可用"));
        const store=tx.objectStore("vault");
        const version=store.get("generation");
        version.onsuccess=()=>{
          try {
            check();
            if(version.result!==generation) throw new StaleSnapshot();
            for(const [key,data] of changes) data==null?store.delete(key):store.put(data,key);
          } catch(e) { tx.abort(); reject(e); }
        };
      });
      const commit=async()=>{
        const { finished } = await navigator.locks.request(database.name, () => ({ finished: start() }));
        await finished;
      };
      try { await commit(); }
      catch(error) {
        // Private WebKit profiles can reject Blob serialization. Only retry this
        // specific abort, rechecking generation and committing SQLite + files together.
        if(!(error instanceof Error) || !/preparing Blob\/File data/i.test(error.message))throw error;
        let converted=false;
        for(const [key,data] of changes)if(data instanceof Blob){
          changes.set(key,{ardelvaBlobBytes:await data.arrayBuffer(),type:data.type});
          converted=true;
        }
        if(!converted)throw error;
        await commit();
      }
    },
  };
}

// Serialize read-modify-write across tabs. SQLite and changed attachments commit
// together. A quota error, stale writer or unsupported browser never falls back to HTTP.
export async function prepare(db:Database) {
  await deviceRequest(new Request("https://device.invalid/tables/_init"),sqlAdapter(db),{},()=>{},"UTC");
}

export async function syncNativeTables(store:Store, send:(input:unknown)=>Promise<unknown>) {
  const SQL=await engine;
  const db=new SQL.Database(await store.read("sqlite") as Uint8Array|undefined);
  try {
    await prepare(db);
    const result=await syncTables(sqlAdapter(db),send);
    if (result.changed) await commitLocal(store,db,new Map([["sqlite",db.export()]]),true);
    const conflicts=sqlAdapter(db).exec("SELECT v FROM tbl_meta WHERE k LIKE 'conflict.%'").toArray()
      .map(row=>JSON.parse(String(row.v)));
    return {...result,conflicts};
  } finally { db.close(); }
}

export async function executeLocal(store:Store,path:string,init:RequestInit,apps?:Parameters<typeof deviceRequest>[6]) {
  const SQL=await engine;
  const bytes=await store.read("sqlite") as Uint8Array|undefined;
  const db=new SQL.Database(bytes);
  const writes=new Map<string,unknown>();
  const bucket={
    async get(key:string,opts?:{range?:{offset:number;length:number}}){
      let blob=(writes.has(key)?writes.get(key):await store.read(key)) as Blob|undefined;
      const range=opts?.range;
      if(blob && range) blob=blob.slice(range.offset,range.offset+range.length,blob.type);
      return blob?{httpMetadata:{contentType:blob.type},body:blob.stream(),arrayBuffer:()=>blob.arrayBuffer(),text:()=>blob.text()}:null;
    },
    async put(key:string,data:BlobPart,meta?:{httpMetadata?:{contentType:string}}){
      writes.set(key,new Blob([data],{type:meta?.httpMetadata?.contentType}));
    },
    async delete(keys:string|string[]){for(const k of [keys].flat())writes.set(k,null)},
  };
  const changes=new Map<string,string|null>();
  try {
    const request=new Request("https://device.invalid"+path,{method:init.method,body:init.body,signal:init.signal,headers:{"content-type":new Headers(init.headers).get("content-type")??"application/json",...(new Headers(init.headers).has("range")?{range:new Headers(init.headers).get("range")!}:{})}});
    // The browser reopens SQLite for each call. Keep the derived calendar index
    // across reads, but never queue a note edit or a sync just for a projection.
    const calendarRead = request.method === "GET" && new URL(request.url).pathname === "/notes/_events";
    const cursor = () => db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cal_meta'").length
      ? db.exec("SELECT v FROM cal_meta WHERE k='plan_cursor'")[0]?.values[0]?.[0] : undefined;
    const before = calendarRead ? cursor() : undefined;
    const response=await deviceRequest(request,sqlAdapter(db),bucket,(kind,id)=>changes.set(kind,id??null),clock().main,store.nativePages,apps);
    if (apps && response.ok && !changes.size) {
      // App-only changes do not dirty the personal table sync outbox.
      if(request.method!=="GET" && path!=="/light-apps/generate")
        await store.write(new Map([["sqlite",db.export()]]));
      else await store.read("generation");
    } else if (calendarRead && response.ok && !changes.size && !writes.size) {
      if (cursor() !== before) await store.write(new Map([["sqlite", db.export()]]));
      else await store.read("generation"); // Recheck concurrent commits even on a hot query.
    } else if(response.ok&&(changes.size||writes.size||(!["GET","HEAD"].includes(request.method)&&!path.startsWith("/tables")))){
      // One durable, coalesced outbox per library. The payload is already
      // committed in SQLite/blob pages. Never replay raw UI commands.
      if (!store.nativePages) {
        const pending=Number(await store.read("replica.pending") ?? 0);
        writes.set("replica.pending",pending+1);
      }
      writes.set("sqlite",db.export());
      await commitLocal(store,db,writes,path.startsWith("/tables")||changes.has("tables"));
      for(const [kind,id] of changes) window.dispatchEvent(new CustomEvent("device-library",{detail:{kind,id}}));
    }
    return response;
  } catch(e) {
    // Replaying the whole request could charge for a second model/search call.
    if(apps && e instanceof StaleSnapshot)return Response.json({error:"本地表格已改变，请重新选择"},{status:409});
    throw e;
  } finally {db.close()}
}

export async function commitLocal(store:Store,db:Database,writes:Map<string,unknown>,includeTables:boolean) {
      const catalog=includeTables?await (await deviceRequest(
        new Request("https://device.invalid/tables?active=1"),sqlAdapter(db),{},()=>{},"UTC")).text():undefined;
      let definitions:Record<string,string>|undefined;
      if(catalog){
        const {tables}=JSON.parse(catalog) as {tables:TableMeta[]};
        const before=(await store.read("definitions") as string[]|undefined)??[];
        const keys=tables.map(t=>t.id+".table.json");
        const keep=new Set(keys);
        for(const key of before)if(!keep.has(key))writes.set(key,null);
        definitions=Object.fromEntries(tables.map(t=>[t.id,JSON.stringify(tableDocument(t))]));
        for(const [id,description] of Object.entries(definitions)){
          const key=id+".table.json";
          if(await store.read(key)!==description)writes.set(key,description);
        }
        writes.set("definitions",keys);
      }
      await store.write(writes,catalog,definitions);
}

export async function withLibrary<T>(user:string,work:(store:Store)=>Promise<T>,check=()=>{}) {
  if(!user||!navigator.locks)throw Error("当前浏览器无法安全打开本机知识库");
  const db=await openStore("ardelva.library."+user);
  try {
    for (;;) {
      check();
      try { return await work(browserStore(db,check)); }
      catch (e) { if (!(e instanceof StaleSnapshot)) throw e; }
    }
  } finally { db.close(); }
}

export async function localRequest(user:string,path:string,init:RequestInit) {
  // Only the manifest and note body are pure SQLite reads. Other routes may
  // fetch blobs or seed data, so keep them on the serialized path.
  if ((init.method??"GET")==="GET" && /^\/notes(?:\/file)?(?:\?|$)/.test(path)) {
    const snapshot=await readReplica(user,["sqlite"]);
    return executeLocal({
      async read(key) {
        if (key!=="sqlite") throw Error("只读快照不包含附件");
        return snapshot.get(key);
      },
      async write() { throw Error("不能修改只读快照"); },
    },path,init);
  }
  return withLibrary(user,store=>executeLocal(store,path,init));
}
