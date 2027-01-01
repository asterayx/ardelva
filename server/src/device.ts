import {PersonalCalendar} from "./calendar/library";
import {PlanError,zone as validZone} from "./calendar/personal";
import {NoteError} from "./notes/errors";
import { writeAssistantNote } from "./notes/tools";
import { baseName, parentDir, normalizePath, pathKey, sha256Hex } from "./notes/paths";
import {localTerms,localHits} from "./notes/deviceEvidence";
import {noteSettings} from "./notes/template";
// Shared personal library engine. The browser supplies a device-only database
// and object store. Never instantiate an Agent or enable network tools here.
import { NotesService } from "./notes";
import { TablesService } from "./tables";
import { needsDirectories, seedDirectories, type DirectorySource } from "./tables/personalDirectory";

export async function deviceRequest(req:Request, sql:SqlStorage, bucket:R2Bucket,
    changed:(kind:string,id?:string|null)=>void,zone:string,nativePages?:()=>Promise<DirectorySource>,apps?:import("./apps/deviceBridge").DeviceApps) {
  const url=new URL(req.url);
  const seg=url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const timeZone=()=>zone;
  sql.exec("CREATE TABLE IF NOT EXISTS notes_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  const stored=sql.exec<{v:string}>("SELECT v FROM notes_meta WHERE k='directory.prefs'").toArray()[0];
  const prefs=seg[1]==="seed-templates" && req.body ? noteSettings(await req.json<Parameters<typeof noteSettings>[0]>()) : stored ? JSON.parse(stored.v) : undefined;
  let tables: TablesService;
  const notes: NotesService=new NotesService({sql,bucket,timeZone,settings:prefs?()=>prefs:undefined,blobPrefix:()=>"device/",
    importTables:{workbook:(base,sheets)=>tables.importWorkbook(base,sheets),create:(name,rows)=>tables.importNew(name,rows,"",true),remove:id=>tables.deleteTable(id)},
    view:async spec=>tables.view(spec), viewVersion:()=>`${tables.seq()}:${notes.seq()}`,
    changed:()=>changed("notes"),index:async()=>{},unindex:()=>{},conversation:()=>null});
  notes.init();
  if (url.pathname === "/notes/_transcript" && req.method === "POST") {
    // 绑定和正文在同一次本机事务中提交。只有本机上次写入的版本可以被转写缓冲更新。
    const { meeting, id, path, content, restore } = await req.json<{meeting:string; id:string; path:string; content:string; restore?:boolean}>();
    const noteId = typeof id === "string" ? id.trim().toUpperCase() : "";
    const key = "meeting.transcript." + meeting;
    const last = sql.exec<{v:string}>("SELECT v FROM notes_meta WHERE k=?", key).toArray()[0]?.v;
    let existing = noteId ? notes.find({id: noteId}) : null;
    if (existing?.deleted && restore && last?.startsWith(noteId + ":")) {
      try {
        await notes.restoreNote(noteId, "转写");
        existing = notes.find({id: noteId});
      } catch (e) {
        if (e instanceof NoteError) return Response.json({error:e.message}, {status:e.status});
        throw e;
      }
    }
    if (existing && (existing.deleted || existing.kind !== "md" || !last || !last.startsWith(noteId + ":"))) {
      return Response.json({error:"转写笔记已删除或绑定已变化"}, {status:409});
    }
    if (existing && last !== noteId + ":" + existing.hash) {
      const changed = last !== noteId + ":" + await sha256Hex(content);
      return Response.json({note:notes.read({id: noteId}).note, localEdits:changed});
    }
    try {
      const target = existing?.path ?? (notes.occupied(path) ? notes.freePath(parentDir(path),baseName(path)) : path);
      const {note} = await notes.saveMd({id: noteId, path:target, content, baseRev:existing?.rev ?? 0, strictRev:true}, "转写");
      sql.exec("INSERT OR REPLACE INTO notes_meta(k,v) VALUES(?,?)", key, note.id + ":" + note.hash);
      notes.notify();
      return Response.json({note});
    } catch (e) {
      if (e instanceof NoteError) return Response.json({error:e.message}, {status:e.status});
      throw e;
    }
  }
  if(url.pathname==="/notes/_events"){
    const calendar=new PersonalCalendar(sql,()=>notes,timeZone);
    try {
      const q=url.searchParams;
      if(req.method==="GET"){
        const from=Number(q.get("from")),to=Number(q.get("to"));
        if(!Number.isFinite(from)||!Number.isFinite(to)||to<=from||to-from>100*86400000)throw new PlanError("时间范围不对");
        const events=calendar.events(from,to,validZone(q.get("tz")||zone));
        return Response.json({problems:calendar.problems(),events,incomplete:calendar.incomplete});
      }
      if(req.method==="POST")return Response.json({event:await calendar.create(await req.json())});
      if(req.method==="PATCH"||req.method==="DELETE"){
        const b=req.method==="DELETE"?null:await req.json<any>();
        const id=await calendar.change(String(b?.id??q.get("id")),b,{scope:(b?.scope??q.get("scope"))==="series"?"series":"single"});
        return Response.json({id});
      }
    }catch(e){
      if(e instanceof PlanError||e instanceof NoteError)return Response.json({error:e.message},{status:e.status});
      throw e;
    }
  }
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
  const lookup=(ref:string)=>{
    const r=notes.find({id:ref})??notes.find({path:ref});
    return r&&!r.deleted&&r.kind==="md"?{id:r.id,title:r.title||r.path,path:r.path}:null;
  };
  tables=new TablesService({sql,timeZone,note:lookup,findNote:lookup,
    searchNotes:(q,max)=>(q?notes.search(q,max).map(x=>x.note):notes.changes(0).changes)
      .filter(x=>!x.deleted&&x.kind==="md").slice(0,max).map(x=>({id:x.id,title:x.title||x.path,path:x.path})),
    changed:id=>changed("tables",id)});
  tables.init();
  if(apps && seg[0]==="light-apps")return (await import("./apps/deviceApps")).deviceApps(req,sql,tables,apps);
  if (seg[0] === "notes" && seg[1] === "_folder") {
    const folder = notes.find({id:url.searchParams.get("id")});
    if (!folder || folder.deleted || folder.kind !== "dir") return Response.json({error:"工作文件夹已不存在，请重新选择"},{status:404});
    if (req.method === "GET") return Response.json({text:notes.contextFor({folder:{id:folder.id,path:folder.path}},[])});
    if (req.method !== "POST") return new Response(null,{status:405});
    const {name,args,receipt}=await req.json<{name:string;args:Record<string,unknown>;receipt:string}>();
    if (!/^[0-9a-f]{64}$/i.test(receipt)) return Response.json({error:"无效请求"},{status:400});
    const key="folder-assistant:"+receipt;
    const previous=sql.exec<{v:string}>("SELECT v FROM notes_meta WHERE k=?",key).toArray()[0];
    if(previous)return Response.json(JSON.parse(previous.v));
    const allowed=["note_list","note_read","note_create","note_append","note_edit","note_move","note_delete"];
    const tool=allowed.includes(name)?notes.tools().find(t=>t.name===name):null;
    if(!tool?.run)return Response.json({error:"不支持此操作"},{status:400});
    const inside=(raw:unknown,root=false)=>{
      const path=typeof raw==="string"?normalizePath(raw.split("#")[0]):null;
      return !!path && ((root && pathKey(path)===pathKey(folder.path)) || pathKey(path).startsWith(pathKey(folder.path)+"/"));
    };
    if(name==="note_list" && !args.folder)args.folder=folder.path;
    if(!inside(name==="note_list"?args.folder:args.path,name==="note_list") ||
        (name==="note_move"&&!inside(args.to)) || (args.parent&&!inside(args.parent)))
      return Response.json({error:"操作超出工作文件夹，请在目标文件夹另开助理"},{status:403});
    if(name === "note_read") {
      const raw=String(args.path).split("#")[0];
      const exact=notes.find({path:raw}) ?? notes.find({path:raw+".md"});
      if(!exact || exact.deleted || !inside(exact.path)) return Response.json({error:"文件不存在"},{status:404});
    }
    const result=await tool.run(args, {convId:"device"} as Parameters<NonNullable<typeof tool.run>>[1]);
    const response={text:result.text};
    sql.exec("INSERT OR REPLACE INTO notes_meta(k,v) VALUES(?,?)",key,JSON.stringify(response));
    notes.notify();
    return Response.json(response);
  }
  if(seg[0]==="notes")return notes.handleHTTP(req,seg,url,"device","device");
  if(seg[0]!=="tables")return Response.json({error:"本机知识库没有这个接口"},{status:404});
  if(seg[1]==="_init")return Response.json({});
  if(needsDirectories(sql)){
    const saved=sql.exec<{v:string}>("SELECT v FROM notes_meta WHERE k='directory.prefs'").toArray()[0];
    const settings=saved?JSON.parse(saved.v):notes.noteSettings();
    const source=nativePages?await nativePages():{pages:notes.pageIndex(),exclude:[settings.templateFolder]};
    seedDirectories(sql,tables,source,settings.lang==="en");
  }
  if(seg[1]==="_selected"&&req.method==="POST"){
    const {ids,seq,view}=await req.json<{ids:string[];seq:number;view?:unknown}>();
    if (view && Array.isArray(ids) && ids.length === 1
        ? !tables.sourceCurrent(ids[0],seq) : seq !== tables.seq())
      return Response.json({error:"本地表格已改变，请重新选择"},{status:409});
    if(!Array.isArray(ids)||!ids.length||ids.length>10||ids.some(id=>!tables.get(id)))return Response.json({error:"请选择本地表格"},{status:400});
    if (view && !tables.get(ids[0])?.views.some(v=>JSON.stringify(v)===JSON.stringify(view)))
      return Response.json({error:"视图已变化，请刷新后重试"},{status:409});
    const remote=sql.exec<{v:string}>("SELECT v FROM tbl_meta WHERE k='sync.remote'").toArray()[0];
    if (remote) {
      if (Number(sql.exec<{v:string}>("SELECT v FROM tbl_meta WHERE k='sync.local'").one().v)!==tables.seq())
        return Response.json({error:"表格尚未同步"}, {status:409});
      return Response.json({ids,seq:Number(remote.v)});
    }
    return Response.json({snapshots:ids.map(id=>({meta:tables.get(id),rows:tables.rowsOf(id)}))});
  }
  return tables.handleHTTP(req,seg,url);
}
