import {useEffect, useRef, useState} from "react";
import {type Reading, type ReadingChange} from "../../../src/notes/readingTypes";
import {api, auth} from "../../lib/api";
import {t} from "../../lib/i18n";
import type {NoteMeta} from "../../lib/notes";
import {errorText, toast} from "../common";

export function useReading(note:NoteMeta) {
  const {id,hash}=note;
  const [page,setPage]=useState(1);
  const [marks,setMarks]=useState<Reading["marks"]>([]);
  const [error,setError]=useState("");
  const interacted=useRef(false);
  const sequence=useRef(0);
  const pending=useRef(0);
  const timer=useRef<number>(undefined);
  const owner=auth.userId;
  const queue=useRef(Promise.resolve());
  function save(change:ReadingChange){
    const action=async()=>{
      if(auth.changed() || owner!==auth.userId)throw Error(t("登录身份已更新"));
      const rev=++sequence.current;
      const result=await api<Reading>("POST","/notes/reading",{id,hash,change},{keepalive:"page" in change});
      if(rev===sequence.current)setMarks(result.marks);
      setError("");
    };
    const work=queue.current.then(action);
    queue.current=work.catch(e=>setError(errorText(e)));
    return work;
  }
  function flush(){
    clearTimeout(timer.current);
    if(!pending.current)return;
    const page=pending.current;
    pending.current=0;
    void save({page}).catch(()=>{});
  }
  function go(n:number) {
    interacted.current=true;
    setPage(n);
    pending.current=n;
    clearTimeout(timer.current);
    timer.current=window.setTimeout(flush,650);
  }
  useEffect(()=>{
    let active=true;
    const read=async()=>{
      const rev=sequence.current;
      try{
        const data=await api<Reading>("GET","/notes/reading?"+new URLSearchParams({id,hash}));
        if(!active || sequence.current!==rev)return;
        if(!interacted.current)setPage(data.page);
        setMarks(data.marks);
      }catch(e){if(active)setError(errorText(e));}
    };
    void read();
    const visibility=()=>{if(document.hidden)flush();else void read();};
    document.addEventListener("visibilitychange",visibility);
    window.addEventListener("pagehide",flush);
    return ()=>{active=false;document.removeEventListener("visibilitychange",visibility);window.removeEventListener("pagehide",flush);flush();};
  },[id,hash]);
  return {page,go,marks,error,save};
}

export function ReadingNotes({reading,text}:{reading:ReturnType<typeof useReading>;text:(page:number)=>Promise<string>}) {
  const {page,go,marks,save,error}=reading;
  const [editing,setEditing]=useState<number>();
  const [quote,setQuote]=useState("");
  const [comment,setComment]=useState("");
  const [busy,setBusy]=useState(false);
  const capture=async()=>{
    setBusy(true);
    try{
      const raw=await text(page);
      if(!raw.trim())throw Error(t("未提取到文字，请查看原文"));
      setQuote(raw.trim().slice(0,4000));
      setEditing(page);
    }catch(e){toast(errorText(e));}
    finally{setBusy(false);}
  };
  const submit=async()=>{
    if(!editing || busy)return;
    setBusy(true);
    try{
      await save({add:{id:crypto.randomUUID(),page:editing,quote:quote.trim(),comment:comment.trim()}});
      setEditing(undefined);setComment("");setQuote("");
    }catch(e){toast(errorText(e));}finally{setBusy(false);}
  };
  return <section className="reading-notes">
    <strong>{t("阅读笔记")} · {marks.length}</strong>
    {error && <p role="alert">{t("阅读记录同步失败")} · {error}</p>}
    {!editing?<div className="file-actions">
      <button className="btn" disabled={busy} onClick={()=>setEditing(page)}>{t("添加批注")}</button>
      <button className="btn" disabled={busy} onClick={()=>void capture()}>{t("摘录本页")}</button>
    </div>:<>
      <p>{t("第 {n} 页",{n:editing})}</p>
      <textarea placeholder={t("原文摘录")} value={quote} onChange={e=>setQuote(e.target.value)} maxLength={4000}/>
      <textarea placeholder={t("我的批注")} value={comment} onChange={e=>setComment(e.target.value)} maxLength={4000}/>
      <button className="btn primary" disabled={busy||!(comment+quote).trim()} onClick={()=>void submit()}>{t("保存")}</button>
      <button className="btn ghost" disabled={busy} onClick={()=>{setEditing(undefined);setComment("");setQuote("");}}>{t("取消")}</button>
    </>}
    {marks.map(m=><div key={(m.previous??"")+m.id}>
      {m.previous ? <span>{t("旧版本")} · {t("第 {n} 页",{n:m.page})}</span> : <button className="btn ghost" onClick={()=>go(m.page)}>{t("第 {n} 页",{n:m.page})}</button>}
      <button className="btn ghost" onClick={()=>void save({remove:m.id,version:m.previous}).then(()=>toast(t("已删除"),()=>{void save({add:m,version:m.previous}).catch(()=>{});})).catch(()=>{})}>{t("删除")}</button>
      {m.quote && <blockquote>{m.quote}</blockquote>}
      {m.comment && <p>{m.comment}</p>}
    </div>)}
  </section>;
}
