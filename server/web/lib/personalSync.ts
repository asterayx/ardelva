import { isTablePurge } from "./tableCommands";
import { create } from "zustand";
import { APIError, auth, unauthorized } from "./api";
import { engine, withLibrary, readReplica, sqlAdapter, commitLocal, localRequest, prepare } from "./device";
import { coordinateSync, UnloadingAbort, isNavigationAbort } from "./syncLease";
import { syncTables } from "./deviceService";
import { syncDocuments, isRemoteKey } from "./replicaNotes";
import { warmOfflineShell } from "./offlineShell";
import type { SyncState } from "../../core/sync";
import { MAX_ATTACHMENT_BYTES } from "../../src/notes/paths";

const LATER_BATCH=4*1024*1024;
/// 网页不下载超过这个大小的附件：只在本机登记，内容留在服务器，打开时再取（浏览器存储有限，首次同步也不用等它）
const REMOTE_OVER=8*1024*1024;
/// 只在服务器上的附件（blob_key 为 remote/<id>/<hash>）：按记下的那一版向服务器要
async function serverBlob(key:string){
  const [,id,hash]=key.split("/");
  const headers=new Headers(); auth.headers(headers);
  const res=await fetch("/api/notes/raw?"+new URLSearchParams({id,hash,v:hash,download:"1"}),{headers});
  if (!res.ok) throw Error(res.status===409?"附件已更新，稍后同步完再试":"读取服务器上的附件失败");
  return res.blob();
}


type Phase = "pending"|"syncing"|"synced"|"failed"|"migration"|"deletion";
type Stage = "lock" | "engine" | "local" | "manifest" | "file" | "tables" | "writer" | "commit";
export const useReplica = create<{stage:Stage;phase:Phase;received:number;error:string;conflicts:number;last:number;pendingItems:number;recovery:number;copy:string}>(()=>({
  stage:"lock",phase:"pending",received:0,error:"",conflicts:0,last:0,pendingItems:0,recovery:0,copy:"",
}));

const signalChange = (kind:string,id:string|null=null) =>
  window.dispatchEvent(new CustomEvent("device-library",{detail:{kind,id}}));

// Serialize network runs across tabs, never take the write lock across a fetch.
// A local commit during a download invalidates the snapshot and causes a fresh pass.
async function round(user:string, consent:boolean, mass:boolean, restore:boolean,audit:boolean,check:()=>void) {
  const valid=()=>auth.syncedLibrary && auth.userId===user && !auth.changed();

  const stage = (stage:Stage) => {
    check();
    if (useReplica.getState().stage !== stage) useReplica.setState({stage});
  };
  stage("engine");
  const SQL=await engine;
  stage("local");
  const values=await readReplica(user,["generation","sqlite","remote.notes","replica.id","replica.local","replica.audit","replica.pending","tables.pending_op"]);
  const snapshot={
    generation:values.get("generation"),
    bytes:values.get("sqlite") as Uint8Array|undefined,
    state:values.get("remote.notes") as SyncState|undefined,
    client:values.get("replica.id") as string|undefined,
    synced:values.get("replica.local"),
    lastAudit:Number(values.get("replica.audit")??0),
    pending:Number(values.get("replica.pending")??0),
    pendingOp:(values.get("tables.pending_op") ?? null) as import("./deviceService").PendingOpMeta|null,
  };
  const {client,bytes,state}=snapshot;
  check();
  useReplica.setState({pendingItems:snapshot.pending});
  audit ||= Date.now()-snapshot.lastAudit>=86400000;
  if (!client) {
    // No upload of a previously device-only library until its owner links it.
    if (bytes && !consent) {
      const old=new SQL.Database(bytes);
      try {
        await prepare(old);
        const count=sqlAdapter(old).exec("SELECT (SELECT count(*) FROM notes WHERE deleted=0)+(SELECT count(*) FROM tbl_tables) n").one().n;
        // An initialized SQLite schema alone has nothing to merge. Table
        // tombstones can still be sent by the table replicator.
        if (Number(count) > 0) {
          useReplica.setState({phase:"migration",pendingItems:Number(count)});
          return false;
        }
      } finally { old.close(); }
    }
    stage("writer");
    await withLibrary(user,async store=>{
      if (snapshot.generation!==await store.read("generation")) return;
      const changes = new Map<string,unknown>([["replica.id",crypto.randomUUID()]]);
      await store.write(changes);
    },check);
    return true;
  }
  const remote=async(path:string,init:RequestInit)=>{
    stage(path.startsWith("/notes?") ? "manifest" : path==="/personal/tables" ? "tables" : "file");
    const headers=new Headers(init.headers);
    auth.headers(headers);
    // 普通请求 45 秒不回算超时。附件按大小放宽（最慢按 16 KiB/s 算，50 MiB 约 53 分钟）：
    // 否则上行慢的网络上几 MB 的附件每一轮都在 45 秒被掐断，一直传不上去也不报错
    const transfer=init.body instanceof Blob ? init.body.size : path.startsWith("/notes/raw?") ? MAX_ATTACHMENT_BYTES : 0;
    let res: Response;
    try {
      res=await fetch("/api"+path,{...init,headers,cache:"no-store",signal:AbortSignal.timeout(45000+Math.ceil(transfer/16384)*1000)});
    } catch (e) {
      if (isNavigationAbort(e)) throw new UnloadingAbort();
      throw e;
    }
    check();
    if (res.status===401) unauthorized.dispatchEvent(new Event("401"));
    return res;
  };
  const db=new SQL.Database(bytes);
  try {
    await prepare(db);
    const sql=sqlAdapter(db);
    const writes=new Map<string,unknown>();
    const readBlob=async(key:string)=>{
      if (isRemoteKey(key)) return serverBlob(key);
      const data=await withLibrary(user,store=>store.read(key));
      if (!(data instanceof Blob)) throw Error("本机附件缺失");
      return data;
    };
    const initial=state??{seq:0,entries:{}};
    // 第一次同步先不下载附件：笔记、表格提交到本机后页面就能打开，附件在紧接着的下一轮下载
    const filesLater=snapshot.synced==null;
    // 之后每轮最多下这么多附件就提交一次，再拉一次：附件下载期间别处新写的笔记也能很快出现
    const notes=await syncDocuments(db,audit?{...initial,seq:0}:initial,remote,readBlob,writes,client,mass,restore,()=>{
      if (valid()) useReplica.setState(s=>({received:s.received+1}));
    },filesLater,LATER_BATCH,REMOTE_OVER);
    const localSeq=Number(sql.exec("SELECT coalesce(max(seq),0) s FROM notes").one().s);
    const saved=audit || snapshot.pending>0 || notes.changed || !state || notes.state.seq!==state.seq || localSeq!==snapshot.synced;
    if (saved) {
      writes.set("remote.notes",notes.state);
      writes.set("replica.local",localSeq);
    }
    const beforeTables = saved ? db.export() : undefined;
    let tableError: unknown;
    const tables=await syncTables(sql,async input=>{
      const res=await remote("/personal/tables",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(input)});
      if (!res.ok) throw Error((await res.json()).error || "表格同步失败");
      return res.json();
    },audit,{
      pendingOp: snapshot.pendingOp,
      persistPendingOp: async (op) => {
        stage("writer");
        return await withLibrary(user, async (store) => {
          if (await store.read("generation") !== snapshot.generation) return false;
          await store.write(new Map<string, unknown>([["tables.pending_op", op]]));
          snapshot.generation = await store.read("generation");
          snapshot.pendingOp = op;
          return true;
        }, check);
      },
    }).catch(e=>{tableError=e;return null;});
    if (tables?.aborted) return true;
    const changed=!!tables?.changed;
    const clearPendingOp = !!snapshot.pendingOp && !tableError;
    const conflicts=Number(sql.exec("SELECT count(*) n FROM tbl_meta WHERE k LIKE 'conflict.%'").one().n);
    const recovery=Number(sql.exec("SELECT count(*) n FROM notes_meta WHERE k LIKE 'recovery/%'").one().n);
    if (saved || changed || clearPendingOp) {
      if (!tableError) {
        writes.set("replica.pending",null);
        if (clearPendingOp) writes.set("tables.pending_op", null);
        if (audit) writes.set("replica.audit",Date.now());
      }
      if (notes.changed || changed) writes.set("sqlite",changed?db.export():beforeTables);
      stage("writer");
      const committed=await withLibrary(user,async store=>{
        if (await store.read("generation")!==snapshot.generation) {
          // 同步期间本机又有新编辑：不回写旧 sqlite，也不清除 replica.pending 或 tables.pending_op；
          // 但本轮若仅上传确认了远端版本（未改动本地 sqlite），仍应持久化已确认的 remote.notes 游标，
          // 避免下一轮带着过期 baseRev 反复重传。
          if (!writes.has("sqlite") && !notes.changed && !changed && writes.has("remote.notes")) {
            await store.write(new Map([["remote.notes", writes.get("remote.notes")]]));
          }
          return false;
        }
        if (writes.has("sqlite")) await store.read("sqlite");
        await commitLocal(store,db,writes,changed);
        return true;
      },check);
      if (!committed) return true;
      if (writes.has("replica.local")) localCommitted(user);
      // 删掉或换了版本的服务器附件：浏览器缓存里那一份也清掉（打开时缓存的，见 deviceCore cachedRemoteBlob）
      const dropped=[...writes].filter(([k,v])=>v===null && isRemoteKey(k)).map(([k])=>k);
      if (dropped.length && typeof caches!=="undefined") void caches.open("ardelva.library."+user+".remote")
        .then(c=>Promise.all(dropped.map(k=>c.delete("/remote-cache/"+k)))).catch(()=>{});
      if (notes.changed) signalChange("notes");
      for(const id of tables?.touched??[]) signalChange("tables",id);
    }
    if(notes.conflicts.length) useReplica.setState({copy:notes.conflicts.at(-1)?.copy??""});
    check();
    useReplica.setState({conflicts,recovery,pendingItems:tableError?snapshot.pending:0});
    if (tableError) throw tableError;
    // 还有先没下载的附件：接着再同步一轮
    return !!notes.state.later;
  } finally {db.close();}
}

// 本机副本第一次提交（replica.local 写好）时通知等着的页面请求：不必等后面的附件下载
let firstCommit:{user:string;promise:Promise<void>;resolve:()=>void}|undefined;
function committedOnce(user:string):Promise<void> {
  if (firstCommit?.user!==user) {
    let resolve=()=>{};
    const promise=new Promise<void>(r=>{resolve=r;});
    firstCommit={user,promise,resolve};
  }
  return firstCommit.promise;
}
function localCommitted(user:string) {
  if (firstCommit?.user===user) firstCommit.resolve();
}

type SyncOutcome = { ok: true } | { ok: false; error: unknown };
let active:Promise<SyncOutcome>|undefined;
let timer:number|undefined;
let again=false, ready=false, failures=0;
export function stopPersonal() {
  window.clearTimeout(timer);
  firstCommit=undefined;
  ready=false;
  again=false;
  failures=0;
  useReplica.setState({stage:"lock",phase:"pending",received:0,error:"",conflicts:0,recovery:0,last:0,pendingItems:0,copy:""});
}
export function schedulePersonal(delay=250) {
  if (!auth.syncedLibrary || auth.changed()) return;
  if (["migration","deletion"].includes(useReplica.getState().phase)) return;
  if (active) again=true;
  else useReplica.setState({phase:"pending"});
  window.clearTimeout(timer);
  timer=window.setTimeout(()=>{ void startSync(); },delay);
}

export async function synchronize(consent=false,mass=false,restore=false,audit=false):Promise<void> {
  const outcome=await startSync(consent,mass,restore,audit,false);
  if (!outcome.ok) throw outcome.error;
}

// 前台命令要用命令发起之后的同步结果。正在进行的同步可能在命令发起前就读过服务器
// （网络请求在锁外进行），所以等它结束后再同步一轮，不直接沿用。
function synchronizeAfterNow():Promise<void> {
  const pending=active;
  return pending ? pending.then(()=>synchronize()) : synchronize();
}

function startSync(consent=false,mass=false,restore=false,audit=false,background=true):Promise<SyncOutcome> {
  if (!auth.syncedLibrary || auth.changed()) return Promise.resolve({ok:false,error:Error("登录身份已更新")});
  const user=auth.userId;
  if (active) {
    if (!consent && !mass && !restore && !audit) return active;
    // A foreground click must survive an already-running background check.
    // Never carry approval across a sign-out or an account change.
    const pending=active, token=auth.token;
    return pending.then(()=>{
      if (auth.userId!==user || token!==auth.token || auth.changed()) return {ok:false,error:Error("登录身份已更新")};
      return startSync(consent,mass,restore,audit,false);
    });
  }
  window.clearTimeout(timer);
  const current=()=>auth.syncedLibrary && !auth.changed() && auth.userId===user;
  active=(async():Promise<SyncOutcome>=>{
    try {
      if (!navigator.locks) throw Error("当前浏览器无法安全同步个人知识库");
      useReplica.setState({stage:"lock",phase:"syncing",received:0,error:""});
      // 后台同步可以复用另一页刚完成的结果，不能替用户确认迁移或删除。
      await coordinateSync(user,current,async check=>{
        do {
          again=false;
          if (await round(user,consent,mass,restore,audit,check)) again=true;
          mass=restore=audit=false;
        } while (again && current());
        return useReplica.getState().phase!=="migration";
      },async()=>{
        if (consent || mass || restore || audit || again || !background) return false;
        const state=await readReplica(user,["replica.pending","replica.local"]);
        if (again || !current() || state.get("replica.pending") || state.get("replica.local")==null) return false;
        useReplica.setState({pendingItems:0});
        return true;
      });
      if (!current()) return {ok:true};
      const recovered = !ready && failures > 0;
      ready=true;
      failures=0;
      // A failed initial manifest may have had no changes to signal on retry.
      if (recovered) signalChange("notes");
      if (useReplica.getState().phase!=="migration") {
        useReplica.setState({phase:"synced",last:Date.now()});
        warmOfflineShell();
      }
      return {ok:true};
    } catch (e) {
      if (isNavigationAbort(e)) return {ok:true};
      if (current()) {
        const error=String((e as Error)?.message || e);
        const deletion=error.startsWith("待确认批量删除");
        useReplica.setState({phase:deletion?"deletion":"failed",error});
        if (!deletion) timer=window.setTimeout(()=>{ void startSync(); },Math.min(60000,2000*2**failures++));
      }
      return {ok:false,error:e};
    } finally {
      active=undefined;
    }
  })();
  return active;
}

// Explicit export before linking. Nothing leaves the browser through this path.
export async function backupDevice(recoveryOnly=false) {
  const user=auth.userId;
  const { ZipWriter }=await import("../../src/export/zip");
  const SQL=await engine;
  return withLibrary(user,async store=>{
    const bytes=await store.read("sqlite") as Uint8Array;
    const db=new SQL.Database(bytes);
    try {
      const zip=new ZipWriter();
      const sql=sqlAdapter(db);
      for (const row of sql.exec("SELECT k FROM notes_meta WHERE k LIKE 'recovery/%'").toArray()) {
        const key=String(row.k), file=await store.read(key);
        if (!(file instanceof Blob)) throw Error("本机恢复稿缺失");
        zip.add(key,new Uint8Array(await file.arrayBuffer()));
      }
      if (auth.changed() || auth.userId!==user) throw Error("登录身份已更新");
      if (recoveryOnly) return new Blob([zip.finish() as Uint8Array<ArrayBuffer>],{type:"application/zip"});
      zip.add("library.sqlite",bytes);
      for(const r of sql.exec("SELECT path,content,blob_key FROM notes WHERE deleted=0 AND kind!='dir'").toArray()){
        if (r.blob_key) {
          const blob=isRemoteKey(r.blob_key) ? await serverBlob(String(r.blob_key)) : await store.read(String(r.blob_key));
          if (!(blob instanceof Blob)) throw Error("附件缺失，备份未完成");
          zip.add("files/"+String(r.path),new Uint8Array(await blob.arrayBuffer()));
        } else zip.add("files/"+String(r.path),String(r.content??""));
      }
      for(const key of (await store.read("definitions") as string[]|undefined)??[]) {
        zip.add("tables/"+key,String(await store.read(key)));
      }
      if (auth.changed() || auth.userId!==user) throw Error("登录身份已更新");
      return new Blob([zip.finish() as Uint8Array<ArrayBuffer>],{type:"application/zip"});
    } finally { db.close(); }
  });
}

export async function conflictData() {
  const SQL=await engine;
  const bytes=await withLibrary(auth.userId,store=>store.read("sqlite"));
  const db=new SQL.Database(bytes as Uint8Array);
  try {
    return sqlAdapter(db).exec("SELECT v FROM tbl_meta WHERE k LIKE 'conflict.%'").toArray().map(x=>JSON.parse(String(x.v)));
  } finally { db.close(); }
}

// Bind a foreground command to the published version of the selected files.
// A conflict copy, a concurrent rename or a missing attachment must not quietly
// substitute a different input. A 409 also prevents the chat transport retry.
async function captureInputs(user:string, path:string, body:RequestInit["body"]) {
  if (typeof body!=="string" || !(path.endsWith("/send") || path==="/meetings" ||
      (path==="/notes/pdf-export" || path==="/notes/brief") || path.startsWith("/links"))) return [];
  const data=JSON.parse(body);
  const context=data.message?.context;
  const ids:string[]=path.endsWith("/send") ? [context?.note?.id,...(context?.files??[])] :
    [path==="/meetings"?data.noteId:(path==="/notes/pdf-export" || path==="/notes/brief")?data.id:data.kind==="note"?data.source:null];
  const sources=[...new Set(ids.filter(Boolean).map(id=>id.toUpperCase()))];
  if (!sources.length) return [];
  const SQL=await engine;
  return withLibrary(user,async store=>{
    const db=new SQL.Database(await store.read("sqlite") as Uint8Array);
    try {
      const sql=sqlAdapter(db);
      return sources.map(id=>{
        const file=sql.exec("SELECT path,hash FROM notes WHERE deleted=0 AND id=?",id).toArray()[0];
        if (!file) throw new APIError("本机尚未同步该文件，请刷新后重试",409);
        return {id,path:file.path,hash:file.hash};
      });
    } finally { db.close(); }
  });
}

// 发送消息前只同步一次，重试使用同一份已确认的文件版本。
export async function prepareCommand(path:string, init:RequestInit) {
  const user=auth.userId;
  const check=()=>{if (!auth.syncedLibrary || auth.changed() || auth.userId!==user) throw Error("登录身份已更新");};
  const inputs=await captureInputs(user,path,init.body);
  check();
  // 消息引用的文件已提交时直接带版本发送，服务器再次校验版本。
  // 尚未提交的本地改动必须先同步，不能绕过迁移或删除确认。
  const cached=path.endsWith("/send")
    ? await readReplica(user,["remote.notes","replica.pending","replica.local"]) : undefined;
  const published=cached?.get("remote.notes") as SyncState|undefined;
  const canSend=published && cached?.get("replica.local")!=null && !cached.get("replica.pending") && inputs.every(input=>{
    const entry=published.entries[input.id];
    return entry?.hash===input.hash && entry.path===input.path;
  });
  check();
  if (!canSend) await synchronizeAfterNow();
  check();
  if (useReplica.getState().phase==="migration") throw new APIError("请先确认个人库同步",409);
  if (inputs.length) {
    const state=canSend ? published : await withLibrary(user,store=>store.read("remote.notes")) as SyncState|undefined;
    const versions:Record<string,number>={};
    for (const input of inputs) {
      const ack=state?.entries[input.id];
      if (!ack || ack.hash!==input.hash || ack.path!==input.path)
        throw new APIError("文件已变化，请核对同步后的内容再重试",409);
      versions[input.id]=ack.rev;
    }
    const headers=new Headers(init.headers);
    headers.set("x-ardelva-revisions",JSON.stringify(versions));
    init={...init,headers};
    check();
  }
  return init;
}

export async function personalRequest(path:string,init:RequestInit) {
  const user=auth.userId;
  const method=init.method??"GET";
  const write=!["GET","HEAD"].includes(method);
  const check=()=>{if (!auth.syncedLibrary || auth.changed() || auth.userId!==user) throw Error("登录身份已更新");};
  const personal=/^\/(notes|tables)(?:[/?]|$)/.test(path);
  // These are server jobs (chat, model, history or sharing). Push pending edits before
  // executing a command and pull its output through the same replication channel.
  // Reading metadata is versioned by the server and never changes the note replica.
  if (/^\/notes\/reading(?:[?]|$)/.test(path)) {
    check();
    return fetch("/api"+path,init);
  }
  const job=/^\/notes\/(brief|trash|revisions|from-chat|chat-files|pdf|pdf-export|suggestions|[^/]+\/suggestions|tasks\/feed|journal\/chats|seed-templates|ai-edit)(?:[/?]|$)/.test(path)
    || path==="/notes/clip" && typeof init.body==="string" && !!JSON.parse(init.body).markdownKey
    || path.startsWith("/notes/attach") && new Headers(init.headers).get("content-type")==="application/json"
    || (/^\/tables\/.*\/(?:suggest|suggestions|history|forms|automations|ai-fill)(?:[/?]|$)/.test(path) && !/^\/tables\/[^/]+\/history\/restore-batch$/.test(path))
    || isTablePurge(method, path)
    || path.startsWith("/tables/import/suggest");
  if (!personal || job) {
    if (write || path==="/light-apps/sources" || job && /\/(history|trash|revisions|pdf)(?:[/?]|$)/.test(path)) {
      init=await prepareCommand(path,init);
      check();
    }
    if (path.endsWith("/copyTables")) {
      const selection=await localRequest(user,"/tables/_selected",init);
      if (!selection.ok) return selection;
      init={...init,body:await selection.text()};
      check();
    }
    const response=await fetch("/api"+path,init);
    if (response.ok && write && !path.endsWith("/send") && !path.startsWith("/links")) {
      check();
      // A run started before this response might already have read the old cursor.
      // Never turn a failed pull into a retry of an accepted server command.
      if (active) await active;
      if (auth.syncedLibrary && auth.userId===user && !auth.changed()) await startSync(false,false,false,false,false);
    }
    return response;
  }
  if (path==="/tables/_selected") await synchronize();
  else if (!ready) {
    // Only a committed account replica can open before the network pass.
    // replica.id alone exists before the first download. Local edits still go
    // through localRequest and invalidate an older in-flight snapshot.
    const syncing = startSync();
    // 先登记再读：读的时候刚好提交了也不会漏掉通知
    const committed = committedOnce(user);
    const cached = (await readReplica(user,["replica.local"])).get("replica.local");
    check();
    if (cached != null) ready = true;
    else {
      const outcome = await Promise.race([syncing, committed.then((): SyncOutcome => ({ok:true}))]);
      if (!outcome.ok && method === "GET" && /^\/notes(?:\?|$)/.test(path)) throw outcome.error;
    }
  }
  check();
  const result=await localRequest(user,path,init);
  check();
  if (write && result.ok && !/\/(query|view|preview|summaries)(?:[?]|$)/.test(path)) schedulePersonal();
  if (result.status===404 && !write && path.startsWith("/notes/file")) {
    await synchronize();
    check();
    return localRequest(user,path,init);
  }
  return result;
}

// Recovery is device-owned. A restored file must go through NotesAPI like a
// new document. Never delete a draft as a side effect of saving its copy.
export type RecoveryItem = {
  owner:string; key:string; name:string; blob:Blob; conflict?:string;
};

export async function recoveryItems(remove?: RecoveryItem):Promise<RecoveryItem[]> {
  const user=auth.userId;
  const check=()=>{
    if (!auth.syncedLibrary || auth.changed() || auth.userId!==user || (remove && remove.owner!==user))
      throw Error("登录身份已更新");
  };
  check();
  const SQL=await engine;
  return withLibrary(user,async store=>{
    check();
    const db=new SQL.Database(await store.read("sqlite") as Uint8Array);
    try {
      const sql=sqlAdapter(db);
      const items:RecoveryItem[]=[];
      for (const row of sql.exec("SELECT k,v FROM notes_meta WHERE k LIKE 'recovery/%' ORDER BY rowid DESC").toArray()) {
        const key=String(row.k), blob=await store.read(key);
        if (!(blob instanceof Blob)) throw Error("本机恢复稿缺失");
        items.push({owner:user,key,name:String(row.v),blob});
      }
      for (const row of sql.exec("SELECT k,v FROM tbl_meta WHERE k LIKE 'conflict.%' ORDER BY rowid DESC").toArray()) {
        const conflict=String(row.v);
        const item=JSON.parse(conflict);
        const name=String(item.definition?.name ?? item.table ?? item.id);
        items.push({owner:user,key:String(row.k),name,conflict,blob:new Blob([conflict],{type:"application/json"})});
      }
      check();
      if (!remove) return items;
      const index=items.findIndex(x=>x.key===remove.key && x.conflict===remove.conflict && x.name===remove.name);
      if (index<0) throw Error("本机内容已变化，请重新打开");
      const [current]=items.splice(index,1);
      const writes=new Map<string,unknown>();
      if (current.conflict!==undefined) db.run("DELETE FROM tbl_meta WHERE k=?",[current.key]);
      else {
        db.run("DELETE FROM notes_meta WHERE k=?",[current.key]);
        writes.set(current.key,null);
      }
      writes.set("sqlite",db.export());
      check();
      await store.write(writes);
      check();
      const conflicts=items.filter(x=>x.conflict!==undefined).length;
      useReplica.setState({conflicts,recovery:items.length-conflicts});
      return items;
    } finally {db.close()}
  });
}

export async function saveRecoveryCopy(item:RecoveryItem) {
  if (item.conflict!==undefined) throw Error("请导出表格冲突版本");
  const {NotesAPI}=await import("./notes");
  const suffix=crypto.randomUUID().slice(0,8);
  const name=item.name.split("/").at(-1)!;
  const dot=name.lastIndexOf(".");
  const path=(dot>0?name.slice(0,dot):name)+"-"+suffix+(dot>0?name.slice(dot):"");
  const text=/\.md$/i.test(path) ? await item.blob.text() : undefined;
  if (!auth.syncedLibrary || auth.changed() || auth.userId!==item.owner) throw Error("登录身份已更新");
  if (text!==undefined) return (await NotesAPI.save({path,baseRev:0,content:text})).note.path;
  return (await NotesAPI.upload(path,item.blob)).path;
}
