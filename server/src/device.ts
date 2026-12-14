import { writeAssistantNote } from "./notes/tools";
import { baseName, parentDir, normalizePath } from "./notes/paths";
import {localTerms,localHits} from "./notes/deviceEvidence";
import {noteSettings} from "./notes/template";
// Shared personal library engine. The browser supplies a device-only database
// and object store. Never instantiate an Agent or enable network tools here.
import { NotesService } from "./notes";
import { TablesService } from "./tables";
import { needsDirectories, seedDirectories, type DirectorySource } from "./tables/personalDirectory";

export async function deviceRequest(req:Request, sql:SqlStorage, bucket:R2Bucket,
    changed:(kind:string,id?:string|null)=>void,zone:string,nativePages?:()=>Promise<DirectorySource>) {
  const url=new URL(req.url);
  const seg=url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const timeZone=()=>zone;
  sql.exec("CREATE TABLE IF NOT EXISTS notes_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  const stored=sql.exec<{v:string}>("SELECT v FROM notes_meta WHERE k='directory.prefs'").toArray()[0];
  const prefs=seg[1]==="seed-templates" && req.body ? noteSettings(await req.json<Parameters<typeof noteSettings>[0]>()) : stored ? JSON.parse(stored.v) : undefined;
  const notes=new NotesService({sql,bucket,timeZone,settings:prefs?()=>prefs:undefined,blobPrefix:()=>"device/",
    changed:()=>changed("notes"),index:async()=>{},unindex:()=>{},conversation:()=>null});
  notes.init();
  if(prefs && seg[1]==="seed-templates")sql.exec("INSERT OR REPLACE INTO notes_meta VALUES('directory.prefs',?)",JSON.stringify(prefs));
  if (url.pathname === "/notes/_assistant" && (req.method === "GET" || req.method === "POST")) {
    // 回执与正文在同一次 IndexedDB 事务中提交。断网重试不重复追加，改名后仍按 ID 打开。
    const receipt = url.searchParams.get("receipt") ?? "";
    if (!/^[0-9a-f]{64}$/i.test(receipt)) return Response.json({error:"无效请求"}, {status:400});
    const key = "assistant:" + receipt;
    const previous = sql.exec<{v:string}>("SELECT v FROM notes_meta WHERE k = ?", key).toArray()[0];
    if (previous) {
      const row = notes.find({id: previous.v});
      if (row && !row.deleted) return Response.json({note: notes.read({id: row.id}).note});
      // 已经删除的笔记不能因断线重试或重看旧对话而复活。
      return req.method === "GET" ? Response.json({note:null, deleted:true})
        : Response.json({error:"笔记已删除"}, {status:409});
    }
    if (req.method === "GET") return Response.json({note:null});
    const {name, args, restore} = await req.json<{name:string; args:Record<string,unknown>; restore?:boolean}>();
    if ((name !== "note_create" && name !== "note_append") || typeof args?.content !== "string" ||
        !args.content.trim() || typeof args.path !== "string" || !args.path.trim())
      return Response.json({error:"缺少笔记路径或正文"}, {status:400});
    if (name === "note_append" && !args.path.endsWith(".md")) args.path += ".md";
    if (restore && name === "note_create") {
      const path = normalizePath(args.path.endsWith(".md") ? args.path : args.path + ".md");
      if (path && notes.find({path})) args.path = notes.freePath(parentDir(path), baseName(path));
    }
    const {note} = await writeAssistantNote(notes, name, args);
    sql.exec("INSERT OR REPLACE INTO notes_meta (k, v) VALUES (?, ?)", key, note.id);
    notes.notify();
    return Response.json({note});
  }
  if(seg[0]==="notes" && seg[1]==="_evidence" && req.method==="GET"){
    const terms=localTerms(url.searchParams.get("q")??"");
    if(!terms.length)return Response.json([]);
    const rows=sql.exec<{path:string;content:string}>(`SELECT path,content FROM notes
      WHERE kind='md' AND deleted=0 AND id<>? AND content IS NOT NULL
      AND EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(lower(path||' '||content),w.value)>0)`,
      url.searchParams.get("exclude")??"", JSON.stringify(terms));
    return Response.json(localHits(rows,terms));
  }
  if(seg[0]==="notes")return notes.handleHTTP(req,seg,url,"device","device");
  if(seg[0]!=="tables")return Response.json({error:"本机知识库没有这个接口"},{status:404});
  const lookup=(ref:string)=>{
    const r=notes.find({id:ref})??notes.find({path:ref});
    return r&&!r.deleted&&r.kind==="md"?{id:r.id,title:r.title||r.path,path:r.path}:null;
  };
  const tables=new TablesService({sql,timeZone,note:lookup,findNote:lookup,
    searchNotes:(q,max)=>(q?notes.search(q,max).map(x=>x.note):notes.changes(0).changes)
      .filter(x=>!x.deleted&&x.kind==="md").slice(0,max).map(x=>({id:x.id,title:x.title||x.path,path:x.path})),
    changed:id=>changed("tables",id)});
  tables.init();
  if(seg[1]==="_init")return Response.json({});
  if(needsDirectories(sql)){
    const saved=sql.exec<{v:string}>("SELECT v FROM notes_meta WHERE k='directory.prefs'").toArray()[0];
    const settings=saved?JSON.parse(saved.v):notes.noteSettings();
    const source=nativePages?await nativePages():{pages:notes.pageIndex(),exclude:[settings.templateFolder]};
    seedDirectories(sql,tables,source,settings.lang==="en");
  }
  if(seg[1]==="_selected"&&req.method==="POST"){
    const {ids,seq}=await req.json<{ids:string[];seq:number}>();
    if(seq!==tables.seq())return Response.json({error:"本地表格已改变，请重新选择"},{status:409});
    if(!Array.isArray(ids)||!ids.length||ids.length>10||ids.some(id=>!tables.get(id)))return Response.json({error:"请选择本地表格"},{status:400});
    const remote=sql.exec<{v:string}>("SELECT v FROM tbl_meta WHERE k='sync.remote'").toArray()[0];
    if (remote) {
      if (Number(sql.exec<{v:string}>("SELECT v FROM tbl_meta WHERE k='sync.local'").one().v)!==seq)
        return Response.json({error:"表格尚未同步"}, {status:409});
      return Response.json({ids,seq:Number(remote.v)});
    }
    return Response.json({snapshots:ids.map(id=>({meta:tables.get(id),rows:tables.rowsOf(id)}))});
  }
  return tables.handleHTTP(req,seg,url);
}
