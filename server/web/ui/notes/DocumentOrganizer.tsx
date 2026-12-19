import { useEffect, useMemo, useRef, useState } from "react";
import { destinations, inbox, isDocument } from "../../../src/notes/documentBrief";
import { accountKey } from "../../lib/account";
import { auth } from "../../lib/api";
import { loadBrief } from "../../lib/documentImports";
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
  return files.filter(n=>all || /^(导入资料|待整理|附件|Attachments)\//i.test(n.path)).map(note=>({
    note,target:"",selected:false,reason:"",duplicates:(groups.get(note.hash)??[]).filter(p=>p!==note.path).slice(0,3)
  }));
}

// Record the inverse before sending the move. Only its exact resulting version is eligible for undo.
function journalKey(){return accountKey("documents.undo.v1");}
function journal():Move[][] {
  const data=JSON.parse(localStorage.getItem(journalKey())||"[]");
  if(!Array.isArray(data))throw Error(t("无法读取撤销记录"));
  return data;
}
function record(batches:Move[][]) {
  localStorage.setItem(journalKey(),JSON.stringify(batches.filter(b=>b.length)));
}
async function move(m:Move,key:string) {
  const n=useNotes.getState().notes[m.id];
  if(auth.changed()||key!==journalKey()||!n||n.path!==m.path||n.hash!==m.hash||n.rev!==m.rev)
    throw Error(t("文件已变化，请刷新后重试"));
  await NotesAPI.move({id:m.id,from:m.path,baseRev:m.rev},m.to);
}

export function DocumentOrganizer({onClose}:{onClose:()=>void}) {
  const notes=useNotes(s=>s.notes);
  const dirs=useMemo(()=>[inbox,...destinations(Object.values(notes)).sort()], [notes]);
  const [all,setAll]=useState(false);
  const [rows,setRows]=useState(()=>candidates(Object.values(notes),false));
  const [confirm,setConfirm]=useState(false);
  const [busy,setBusy]=useState("");
  const [messages,setMessages]=useState<string[]>([]);
  const [limit,setLimit]=useState(20);
  const stop=useRef(false);
  useEffect(()=>()=>{stop.current=true;},[]);
  const selected=rows.filter(r=>r.selected && r.target);
  const key=journalKey();
  let undo:Move[]=[];
  try { undo=journal().at(-1)??[]; } catch { /* Writes also check storage before any move. */ }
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
      const batches=journal();
      if(!reverse)batches.push([]);
      const current=batches.at(-1)!;
      for(const [i,m] of batch.entries()) {
        if(stop.current || key!==journalKey() || auth.changed()) break;
        setBusy((i+1)+"/"+batch.length);
        if(!reverse) {
          const dest=parentDir(m.to);
          if(dest!==inbox && !destinations(Object.values(useNotes.getState().notes)).includes(dest)){
            errors.push(m.to+" · "+t("文件夹不存在")); continue;
          }
          current.push({...m,path:m.to,to:m.path,rev:m.rev+1});
          record(batches);
        }
        try {
          await move(m,key);
          count++;
          if(reverse) current.splice(current.findIndex(x=>x.id===m.id),1);
        } catch(e) {
          errors.push(m.path+" · "+errorText(e));
          if(!reverse)current.pop();
        }
        if(key!==journalKey())break;
        record(batches);
      }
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
