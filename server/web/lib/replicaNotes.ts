// An adapter for the same sync planner as the Apple file vault. Work on a private
// SQLite snapshot. The owner commits it together with blobs and the remote cursor.
import type { Database } from "sql.js";
import { forgetMissing, runSync, type SyncFiles, type SyncReply, type SyncRequest, type SyncState } from "../../core/sync";
import { baseName, linkKey, noteTitle, parseLinks, parseTags, pathKey, sha256Hex } from "../../src/notes/paths";
import { derivedFields } from "./deviceService";
import type { NoteMeta } from "../../src/notes/types";
import { sqlAdapter } from "./device";

type Row = { id:string; path:string; kind:string; size:number; hash:string; rev:number; blob_key:string|null; icon:string|null };
/// remote：大附件只登记、不下载，内容留在服务器（blob_key 用 remote/ 开头，读的时候向服务器要）
type File = { source?:Row; body?:string; blob?:Blob; remote?:true; hash:string; dir:boolean };
export const isRemoteKey=(key:unknown)=>typeof key==="string" && key.startsWith("remote/");
type Remote = (path:string,init:RequestInit)=>Promise<Response>;

export async function syncDocuments(db:Database, state:SyncState, remote:Remote,
  readBlob:(key:string)=>Promise<Blob>, writes:Map<string,unknown>, client:string, allowMassDelete:boolean,restoreMissing:boolean,received:()=>void,filesLater=false,laterBudget?:number,remoteOver=Infinity) {
  const sql = sqlAdapter(db);
  const before = sql.exec("SELECT id,path,kind,hash,size,rev,blob_key,icon FROM notes WHERE deleted=0").toArray() as Row[];
  const files = new Map<string,File>(before.map(r => [r.path,{source:r,hash:r.hash,dir:r.kind==="dir"}]));
  const deleted = new Set<string>();
  let prefsChanged=false;
  const meta = new Map<string,NoteMeta>();
  // 上一轮先没下载的附件：清单里已经确认过的那一版，下载时按它核对
  for (const f of Object.values(state.later??{})) meta.set(f.path,f as NoteMeta);
  const content = (f:File) => f.body ?? (f.source ? sql.exec("SELECT content FROM notes WHERE id=?",f.source.id).one().content as string : null);
  const blob = async (f:File) => f.blob ?? await readBlob(f.source!.blob_key!);
  const disk:SyncFiles = {
    list:()=>Array.from(files,([path,f])=>({path,dir:f.dir,size:f.source?.size ?? 0,id:f.source?.id,icon:f.source?.icon})),
    hash:path=>files.get(path)?.hash || null,
    read:path=>files.has(path)?content(files.get(path)!):null,
    write(path,body) {
      const hash = meta.get(path)?.hash;
      if (!hash) throw Error("缺少同步文件校验值");
      files.set(path,{body,hash,dir:false});
    },
    mkdir(path) { if (!files.has(path)) files.set(path,{hash:"",dir:true}); },
    remove(path) { files.delete(path); },
    isEmptyDir:path=>![...files.keys()].some(p=>p.startsWith(path+"/")),
    move(from,to) {
      const f = files.get(from);
      if (!f || files.has(to)) return false;
      for (const [p,child] of [...files]) {
        if (p===from || f.dir && p.startsWith(from+"/")) {
          files.delete(p);
          files.set(to+p.slice(from.length),child);
        }
      }
      return true;
    },
  };

  async function request(req:SyncRequest):Promise<SyncReply> {
    let response: Response;
    if (req.kind==="upload") {
      const body = await blob(files.get(req.from)!);
      response = await remote(req.path,{method:"PUT",body,headers:{"content-type":body.type||req.contentType}});
    } else if (req.kind==="download") {
      const m=meta.get(req.to);
      if (m && (m.size??0)>remoteOver) {
        // 大附件不下载：登记成服务器上的文件，打开时再取
        files.set(req.to,{dir:false,remote:true,hash:m.hash});
        received();
        return {status:200,written:true};
      }
      response = await remote(req.path,{method:"GET"});
      if (response.ok) {
        const body = await response.blob();
        const hash = await sha256Hex(new Uint8Array(await body.arrayBuffer()));
        if (hash !== meta.get(req.to)?.hash) throw Error("附件版本已更新，请重新同步");
        files.set(req.to,{dir:false,blob:body,hash});
        received();
        return {status:200,written:true};
      }
    } else {
      let body=req.body;
      if (req.path==="/notes/file" && body && req.method==="PUT")
        body=JSON.stringify({...JSON.parse(body),client});
      const path=req.path.startsWith("/notes?since=")?req.path+"&replica=1":req.path;
      response = await remote(path,{method:req.method,body,headers:{"content-type":"application/json"}});
    }
    const body = await response.text();
    if (response.ok) {
      if (req.kind==="json" && req.method==="DELETE") {
        const id=new URLSearchParams(req.path.split("?")[1]).get("id");
        if (id) deleted.add(id);
      }
      const result = JSON.parse(body);
      if (result.prefs) {
        const prefs=JSON.stringify(result.prefs);
        if (sql.exec("SELECT v FROM notes_meta WHERE k='directory.prefs'").toArray()[0]?.v!==prefs) {
          db.run("INSERT OR REPLACE INTO notes_meta VALUES('directory.prefs',?)",[prefs]);
          prefsChanged=true;
        }
      }
      if (result.note && req.kind==="json" && req.method==="GET" && typeof result.content==="string") {
        const expected=meta.get(result.note.path);
        if (expected && expected.hash!==result.note.hash) throw Error("笔记版本已更新，请重新同步");
        received();
      }
      // 清单里直接带来的正文也算作已收到（进度显示）
      for (const m of (result.changes??[]) as (NoteMeta&{content?:string})[]) if (typeof m.content==="string") received();
      for (const m of [...(result.changes??[]),...(result.moved??[]),result.note,result.conflict] as NoteMeta[])
        if (m && !m.deleted) meta.set(m.path,m);
    }
    return {status:response.status,body};
  }
  const sync = runSync(disk,{state:restoreMissing?forgetMissing(disk,state):state,allowMassDelete,filesLater,laterBudget});
  let step = sync.next();
  while (!step.done) step=sync.next(await request(step.value));
  const done=step.value;
  if (done.error || done.cancelled) throw Error(done.error?.message || "个人文档同步中断");
  if (done.pendingMassDelete) throw new Error("待确认批量删除 "+done.pendingMassDelete+" 项");
  if (done.notices.some(n=>n.kind!=="conflict" && n.kind!=="recovery")) throw Error("部分文件超过同步限制");
  for (const n of done.notices) {
    if (n.kind!=="recovery") continue;
    const f=files.get(n.copy);
    if (!f) throw Error("无法保留本机恢复稿");
    const key=n.copy.replace(".ardelva-recovery/","recovery/");
    const data=f.blob || f.source?.blob_key ? await blob(f) : new Blob([content(f)??""]);
    writes.set(key,data);
    db.run("INSERT INTO notes_meta(k,v) VALUES(?,?)",[key,n.path]);
  }
  // The device transaction commits recovery blobs, metadata and cleanup
  // together. Only a matching DELETE receipt covers the staged version.
  const trash=sql.exec("SELECT id,batch,path,kind,hash,content,blob_key FROM note_trash").toArray();
  for (const t of trash) {
    const id=String(t.id), base=state.entries[id];
    const confirmed=deleted.has(id) && base?.hash===t.hash && base?.path===t.path;
    if (!confirmed && t.kind!=="dir") {
      const key="recovery/"+crypto.randomUUID()+"/"+t.path;
      const file=t.blob_key ? await readBlob(String(t.blob_key)) : new Blob([String(t.content??"")]);
      writes.set(key,file);
      db.run("INSERT INTO notes_meta(k,v) VALUES(?,?)",[key,String(t.path)]);
    }
    if (t.blob_key && !sql.exec("SELECT 1 FROM notes WHERE deleted=0 AND blob_key=?",t.blob_key).toArray().length)
      writes.set(String(t.blob_key),null);
    db.run("DELETE FROM note_trash WHERE id=? AND batch=?",[id,String(t.batch)]);
    db.run("DELETE FROM note_revs WHERE note_id=? AND EXISTS (SELECT 1 FROM notes WHERE id=? AND deleted=1)",[id,id]);
  }
  const conflicts=done.notices.flatMap(n=>n.kind==="conflict"?[n]:[]);
  const next=done.state.entries;
  const paths=new Set(Object.values(next).map(e=>pathKey(e.path)));
  if (paths.size!==Object.keys(next).length) throw Error("存在重名文件，暂时无法同步");
  const prev=new Map(before.map(r=>[r.id,r]));
  let seq=Number(sql.exec("SELECT COALESCE(MAX(seq),0) s FROM notes").one().s);
  const start=seq;
  // Free all affected paths before applying moves, including case-only renames.
  for (const r of before) {
    if (next[r.id]?.path===r.path) continue;
    if (next[r.id]) db.run("UPDATE notes SET path_key=NULL WHERE id=?",[r.id]);
    else {
      if (files.get(r.path)?.source===r && !paths.has(pathKey(r.path)))
        throw Error("文件尚未完成同步");
      const f=files.get(r.path);
      if (f?.source===r && r.kind==="md") f.body=content(f)??"";
      db.run("UPDATE notes SET deleted=1,path_key=NULL,content=NULL,blob_key=NULL,seq=?,rev=rev+1 WHERE id=?",[++seq,r.id]);
      if (r.blob_key) writes.set(r.blob_key,null);
    }
  }
  for (const e of Object.values(next)) {
    const f=files.get(e.path);
    if (!f || e.hash!==f.hash) throw Error("同步期间文件发生了变化");
    const old=prev.get(e.id);
    if (old && old.path===e.path && old.hash===e.hash && (old.icon??null)===(e.icon??null)) continue;
    const text=e.kind==="md"?content(f):null;
    if (text!==null && await sha256Hex(text)!==e.hash) throw Error("笔记内容校验失败");
    const info=meta.get(e.path);
    const remoteFile=f.remote || !f.blob && isRemoteKey(f.source?.blob_key);
    const key=e.kind!=="file"?null:(remoteFile?"remote/":"device/")+e.id+"/"+e.hash;
    if (key && old?.blob_key!==key && !remoteFile) writes.set(key,await blob(f));
    if (old?.blob_key && old.blob_key!==key) writes.set(old.blob_key,null);
    const now=info?.mtime ?? Date.now();
    const rev=Math.max(e.rev,Number(sql.exec("SELECT rev FROM notes WHERE id=?",e.id).toArray()[0]?.rev??0)+1);
    const prevClient = old && old.hash === e.hash
      ? (sql.exec("SELECT client FROM note_revs WHERE note_id=? AND rev=?", e.id, old.rev).toArray()[0]?.client ?? null)
      : null;
    const size=info?.size ?? f.source?.size ?? 0;
    db.run(`INSERT OR REPLACE INTO notes(id,path,path_key,kind,rev,seq,content,blob_key,size,hash,mtime,created,deleted,title,tags,links,icon,derived)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)`,[e.id,e.path,pathKey(e.path),e.kind,rev,++seq,text,key,size,e.hash,now,now,
      text===null?baseName(e.path):noteTitle(text,e.path),JSON.stringify(parseTags(text??"")),
      JSON.stringify([...new Set(parseLinks(text??"").map(l=>linkKey(l.target)).filter(Boolean))]),e.icon??null,JSON.stringify(derivedFields(text??""))]);
    if (text!==null) {
      db.run("INSERT OR REPLACE INTO note_revs(note_id,rev,content,hash,mtime,client,at) VALUES(?,?,?,?,?,?,?)",[e.id,rev,text,e.hash,now,prevClient,Date.now()]);
      db.run("DELETE FROM note_revs WHERE note_id=? AND rev<=?",[e.id,rev-100]);
    }
  }
  return {state:done.state,changed:prefsChanged || trash.length>0 || seq!==start,conflicts};
}
