import { useEffect, useMemo, useRef, useState } from "react";
import { destinations, isDocument, isInboxDir } from "../../../src/notes/documentBrief";
import { accountKey } from "../../lib/account";
import { APIError, auth } from "../../lib/api";
import { currentInbox, loadBrief } from "../../lib/documentImports";
import { t } from "../../lib/i18n";
import { baseName, NotesAPI, parentDir, useNotes, type NoteMeta } from "../../lib/notes";
import { Modal, errorText } from "../common";

type Move = Pick<NoteMeta,"id"|"hash"|"path"|"rev"> & { to:string };
type Plan = { note:NoteMeta; target:string; selected:boolean; reason:string; duplicates:string[] };

function candidates(notes:NoteMeta[],all:boolean):Plan[] {
  const files=notes.filter(n=>n.kind==="file" && isDocument(n.path));
  const groups=new Map<string,string[]>();
  for(const n of files) {
    if(!n.hash) continue;
    const paths=groups.get(n.hash)??[];
    if(paths.length<4) paths.push(n.path);
    groups.set(n.hash,paths);
  }
  return files.filter(n=>all || /^(导入资料|待整理|Unsorted|附件|Attachments)\//i.test(n.path)).map(note=>({
    note,target:"",selected:false,reason:"",duplicates:(groups.get(note.hash)??[]).filter(p=>p!==note.path).slice(0,3)
  }));
}

// Record the inverse before sending the move. Only its exact resulting version is eligible for undo.
function journalKey(){return accountKey("documents.undo.v1");}
// Separate keys keep concurrent tabs from rewriting another batch even without Web Locks.
function journal() {
  const prefix=journalKey()+":";
  const key=Object.keys(localStorage).filter(k=>k.startsWith(prefix)).sort().at(-1);
  const moves:Move[]=JSON.parse(key ? localStorage.getItem(key)??"[]" : "[]");
  if(!Array.isArray(moves)) throw Error(t("无法读取撤销记录"));
  return {key,moves};
}
function record(key:string,moves:Move[]) {
  if(moves.length) localStorage.setItem(key,JSON.stringify(moves));
  else localStorage.removeItem(key);
}
function matches(m:Move) {
  const n=useNotes.getState().notes[m.id];
  return n && n.path===m.path && n.hash===m.hash && n.rev===m.rev;
}
async function move(m:Move,key:string) {
  if(auth.changed()||key!==journalKey()||!matches(m))
    throw Error(t("文件已变化，请刷新后重试"));
  return NotesAPI.move({id:m.id,from:m.path,baseRev:m.rev},m.to);
}

export function DocumentOrganizer({onClose}:{onClose:()=>void}) {
  const notes=useNotes(s=>s.notes);
  const dirs=useMemo(()=>[currentInbox(),...destinations(Object.values(notes)).sort()], [notes]);
  const [all,setAll]=useState(false);
  const [rows,setRows]=useState(()=>candidates(Object.values(notes),false));
  const [confirm,setConfirm]=useState(false);
  const [busy,setBusy]=useState("");
  const [messages,setMessages]=useState<string[]>([]);
  const [limit,setLimit]=useState(20);
  const stop=useRef(false);
  useEffect(()=>()=>{
    stop.current=true;
  },[]);
  useEffect(()=>{
    const update=()=>setMessages([]);
    window.addEventListener("storage",update);
    return ()=>window.removeEventListener("storage",update);
  },[]);
  const selected=rows.filter(r=>r.selected && r.target);
  const key=journalKey();
  let undo:Move[]=[], undoKey:string|undefined;
  try { ({moves:undo,key:undoKey}=journal()); } catch { /* Writes also check storage before any move. */ }
  const change=(row:Plan,patch:Partial<Plan>)=>setRows(old=>old.map(r=>r.note.id===row.note.id?{...r,...patch}:r));
  const analyze=async()=>{
    stop.current=false;setMessages([]);
    for(const [i,r] of rows.entries()){
      if(stop.current || key!==journalKey() || auth.changed())break;
      if(r.target)continue;
      setBusy(t("正在分析文档…")+" "+(i+1)+"/"+rows.length);
      try {
        const b=await loadBrief(r.note);
        const target=b.folder && dirs.includes(b.folder) && b.folder!==parentDir(r.note.path)?b.folder:"";
        change(r,{target,selected:!!target && !!b.automatic && !r.duplicates.length,
          reason:b.summary||b.points[0]?.text||t("未提取到文字，请查看原文")});
      } catch(e){change(r,{reason:errorText(e)});}
    }
    setBusy("");
  };
  const apply=async(reverse:boolean)=>{
    stop.current=false;
    const errors:string[]=[];
    let count=0;
    const batch:Move[]=reverse?[...undo].reverse():selected.map(({note:{id,hash,rev,path},target})=>({id,hash,rev,path,to:target+"/"+baseName(path)}));
    setBusy(t("处理中…"));
    try {
      const run=async()=>{
        if(key!==journalKey() || auth.changed())return;
        const last=journal();
        if(reverse && (!undoKey || undoKey!==last.key || JSON.stringify(last.moves)!==JSON.stringify(undo)))
          throw Error(t("整理记录已更新，请重新确认"));
        const batchKey=reverse?undoKey!:key+":"+Date.now()+":"+crypto.randomUUID();
        const current:Move[]=reverse?last.moves:[];
        const forget=(m:Move)=>{
          const index=current.findIndex(x=>x.id===m.id);
          if(index>=0)current.splice(index,1);
        };
        if(reverse){
          await useNotes.getState().refresh();
          if(useNotes.getState().error)throw Error(useNotes.getState().error!);
        }
        for(const [i,m] of batch.entries()) {
          if(stop.current || key!==journalKey() || auth.changed()) break;
          setBusy((i+1)+"/"+batch.length);
          if(!matches(m)){
            errors.push(m.path+" · "+t("文件已变化，请刷新后重试"));
            if(reverse){forget(m);record(batchKey,current);}
            continue;
          }
          if(!reverse) {
            const dest=parentDir(m.to);
            if(!isInboxDir(dest) && !destinations(Object.values(useNotes.getState().notes)).includes(dest)){
              errors.push(m.to+" · "+t("文件夹不存在")); continue;
            }
            current.push({...m,path:m.to,to:m.path,rev:m.rev+1});
            record(batchKey,current);
          }
          try {
            const result=await move(m,key);
            count++;
            if(reverse)forget(m);
            else current[current.length-1].rev=result.moved.find(n=>n.id===m.id)?.rev??m.rev+1;
          } catch(e) {
            errors.push(m.path+" · "+errorText(e));
            if(key!==journalKey() || auth.changed())break;
            const rejected=e instanceof APIError && e.status>=400 && e.status<500 && e.status!==408;
            if(!reverse && rejected)current.pop();
            else {
              // An interrupted response may already have committed the move.
              await useNotes.getState().refresh();
              if(reverse && !useNotes.getState().error && !matches(m))forget(m);
            }
          }
          if(key!==journalKey())break;
          record(batchKey,current);
        }
      };
      if(navigator.locks)await navigator.locks.request(key,run);
      else await run();
    } catch(e){errors.push(errorText(e));}
    setMessages([t("已处理 {n} 个文件",{n:count}),...errors]);
    setConfirm(false);setBusy("");
    setRows(candidates(Object.values(useNotes.getState().notes),all));
  };
  return <Modal title={t("整理历史资料")} onClose={()=>{if(!busy)onClose();}} actions={busy?
    <><span role="status">{busy}</span><button className="btn" onClick={()=>{stop.current=true;}}>{t("处理完当前文件后停止")}</button></>:confirm?
    <><button className="btn ghost" onClick={()=>setConfirm(false)}>{t("返回修改")}</button>
      <button className="btn primary" onClick={()=>void apply(false)}>{t("确认移动 {n} 个文件",{n:selected.length})}</button></>:
    <><button className="btn ghost" onClick={onClose}>{t("关闭")}</button>
      <button className="btn primary" disabled={!selected.length} onClick={()=>{setConfirm(true);setMessages([]);}}>{t("预览方案")} ({selected.length})</button></>}>
    <div className="organizer">
      {messages.map((m,i)=><p key={i} role="status">{m}</p>)}
      {!confirm && <>
        <p>{t("扫描导入资料、附件和待整理。重复文件默认不选，不会删除或覆盖文件。")}</p>
        <label><input type="checkbox" checked={all} disabled={!!busy} onChange={e=>{setAll(e.target.checked);setRows(candidates(Object.values(notes),e.target.checked));}}/> {t("包含其他目录")}</label>
        <p>{t("共 {n} 个文档，分析内容可能调用模型。",{n:rows.length})}</p>
        <button className="btn" disabled={!rows.length||!!busy} onClick={()=>void analyze()}>{t("生成摘要和归档建议")}</button>
        {undo.length>0 && <button className="btn ghost" disabled={!!busy} onClick={()=>void apply(true)}>{t("撤销上次整理")} ({undo.length})</button>}
      </>}
      {confirm && <p>{t("请核对原路径和新路径。移动后可在本设备撤销。")}</p>}
      {(confirm?selected:rows.slice(0,limit)).map(r=><section key={r.note.id}>
        <label>{!confirm && <input type="checkbox" checked={r.selected} disabled={!r.target||!!busy} onChange={e=>change(r,{selected:e.target.checked})}/>} {r.note.path}</label>
        {r.duplicates.length>0 && <div className="muted">{t("内容相同")} · {r.duplicates.join("、")}</div>}
        {confirm?<div>→ {r.target}/{baseName(r.note.path)}</div>:<>
          {r.reason && <p className="muted">{r.reason}</p>}
          <select aria-label={r.note.path} value={r.target} disabled={!!busy} onChange={e=>change(r,{target:e.target.value,selected:!!e.target.value})}>
            <option value="">{t("保留原位置")}</option>
            {dirs.filter(d=>d!==parentDir(r.note.path)).map(d=><option key={d} value={d}>{d}</option>)}
          </select>
        </>}
      </section>)}
      {!confirm && rows.length>limit && <button className="btn" onClick={()=>setLimit(limit+20)}>{t("显示更多")}</button>}
    </div>
  </Modal>;
}
