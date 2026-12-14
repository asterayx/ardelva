import {tableDocument} from "../../src/library";
import type {TableMeta} from "../../src/tables/types";
import {changedPages,joinPages,pageSize} from "./sqlitePages";
import type { Database, SqlValue } from "sql.js";
import { deviceRequest, sqlite } from "./deviceService";

const engine=sqlite();
type Store = {nativePages?:Parameters<typeof deviceRequest>[5];read:(key:string)=>Promise<unknown>; write:(changes:Map<string,unknown>,catalog?:string,definitions?:Record<string,string>)=>Promise<void>};
function sqlAdapter(db:Database) {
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
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
function browserStore(database:IDBDatabase):Store {
  let previous:Uint8Array|undefined;
  const read=(key:string)=>new Promise<unknown>((resolve,reject)=>{
      const r=database.transaction("vault").objectStore("vault").get(key);
      r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
    });
  return {
    async read(key){
      const value=await read(key);
      if(key!=="sqlite"||typeof value!=="number")return value;
      const parts=await Promise.all(Array.from({length:Math.ceil(value/pageSize)},(_,i)=>read("sqlite:"+i)));
      previous=joinPages(parts,value);
      return previous;
    },
    write(changes){
      const bytes=changes.get("sqlite");
      if(bytes instanceof Uint8Array){
        for(const [i,page] of changedPages(previous,bytes))changes.set("sqlite:"+i,page);
        changes.set("sqlite",bytes.length);
      }
      return new Promise<void>((resolve,reject)=>{
      const tx=database.transaction("vault","readwrite");
      tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??Error("本机存储不可用"));
      const store=tx.objectStore("vault");
      try{for(const [key,data] of changes)data==null?store.delete(key):store.put(data,key)}
      catch(e){tx.abort();reject(e)}
    })},
  };
}

// Serialize read-modify-write across tabs. SQLite and changed attachments commit
// together. A quota error, stale writer or unsupported browser never falls back to HTTP.
export async function executeLocal(store:Store,path:string,init:RequestInit) {
  const SQL=await engine;
  const bytes=await store.read("sqlite") as Uint8Array|undefined;
  const db=new SQL.Database(bytes);
  const writes=new Map<string,unknown>();
  const bucket={
    async get(key:string){
      const blob=(writes.has(key)?writes.get(key):await store.read(key)) as Blob|undefined;
      return blob?{httpMetadata:{contentType:blob.type},body:blob.stream(),arrayBuffer:()=>blob.arrayBuffer(),text:()=>blob.text()}:null;
    },
    async put(key:string,data:BlobPart,meta?:{httpMetadata?:{contentType:string}}){
      writes.set(key,new Blob([data],{type:meta?.httpMetadata?.contentType}));
    },
    async delete(keys:string|string[]){for(const k of [keys].flat())writes.set(k,null)},
  };
  const changes=new Map<string,string|null>();
  try {
    const request=new Request("https://device.invalid"+path,{method:init.method,body:init.body,signal:init.signal,headers:{"content-type":new Headers(init.headers).get("content-type")??"application/json"}});
    const response=await deviceRequest(request,sqlAdapter(db),bucket,(kind,id)=>changes.set(kind,id??null),Intl.DateTimeFormat().resolvedOptions().timeZone,store.nativePages);
    if(response.ok&&(changes.size||writes.size||(!["GET","HEAD"].includes(request.method)&&path!=="/tables/_selected"))){
      writes.set("sqlite",db.export());
      const catalog=(path.startsWith("/tables")||changes.has("tables"))?await (await deviceRequest(
        new Request("https://device.invalid/tables"),sqlAdapter(db),bucket,()=>{},"UTC")).text():undefined;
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
      for(const [kind,id] of changes) window.dispatchEvent(new CustomEvent("device-library",{detail:{kind,id}}));
    }
    return response;
  } finally {db.close()}
}

export async function localRequest(user:string,path:string,init:RequestInit) {
  if(!user||!navigator.locks)throw Error("当前浏览器无法安全打开本机知识库");
  const name="ardelva.library."+user;
  return navigator.locks.request(name,async()=>{
    const db=await openStore(name);
    try{return await executeLocal(browserStore(db),path,init)}
    finally{db.close()}
  });
}
