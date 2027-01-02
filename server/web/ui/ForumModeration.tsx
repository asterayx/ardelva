import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Bell, Shield } from "lucide-react";
import { t } from "../lib/i18n";
import type { ForumBoard, ForumReply, ForumTopic, Target } from "../lib/forum";
import type { ForumAction, ForumNotifications, ForumQueue } from "../../src/org/forumTypes";
import { Modal, errorText, formatTime, toast } from "./common";
import { boardName, useAction, type Scope } from "./forumActions";

export type Task = {label:string; write:(reason:string,minutes:number)=>Promise<unknown>; mute?:boolean; after?:"report"|"hideTopic"};
export function Reason({task,close,done,checkAccess}:{task:Task;close:()=>void;done:()=>void;checkAccess:()=>void}) {
  const {busy,error,run}=useAction(checkAccess);
  const [reason,setReason]=useState("");
  const [minutes,setMinutes]=useState(60);
  return <Modal title={task.label} onClose={()=>{if(!busy) close();}} actions={<>
    <button className="btn ghost" disabled={busy} onClick={close}>{t("取消")}</button>
    <button className="btn primary" disabled={busy || !reason.trim() || !!task.mute && (!Number.isInteger(minutes) || minutes<1 || minutes>43200)}
      onClick={()=>void run(()=>task.write(reason.trim(),minutes),done)}>{t("确认")}</button>
  </>}>
    {task.mute && <label className="field">{t("禁言时长（分钟）")}
      <input type="number" className="input" min={1} max={43200} value={minutes}
        onChange={e=>setMinutes(Number(e.target.value))} />
    </label>}
    <label className="field">{t("原因")}<textarea className="textarea" rows={3} maxLength={300}
      value={reason} onChange={e=>setReason(e.target.value)}/></label>
    {error && <p role="alert" className="error-text">{error}</p>}
  </Modal>;
}

export function PostActions({api,topic,reply,board,refresh,checkAccess}:Scope & {
  topic:ForumTopic;reply?:ForumReply;board?:ForumBoard;refresh:()=>void;
}) {
  const [task,setTask]=useState<Task>();
  const post=reply ?? topic;
  const target:Target={topic:topic.id,reply:reply?.id,version:post.version};
  const [path,navigate]=useLocation();
  const button=(label:string,write:Task["write"],mute=false,after?:Task["after"])=>
    <button className="btn sm ghost" onClick={()=>setTask({label,write,mute,after})}>{label}</button>;
  const action=(label:string,key:ForumAction)=>button(label,r=>api.moderate(target,key,r),false,key==="hide" && !reply ? "hideTopic" : undefined);
  return <div className="forum-actions">
    {!post.mine && button(t("举报"),r=>api.report(target,r),false,"report")}
    {board?.moderate && <>
      {!reply && action(topic.pinned ? t("取消置顶") : t("置顶"),topic.pinned ? "unpin" : "pin")}
      {!reply && action(topic.locked ? t("解锁主题") : t("锁定主题"),topic.locked ? "unlock" : "lock")}
      {!post.mine && action(reply ? t("隐藏回复") : t("隐藏主题"),"hide")}
      {!post.mine && post.author && button(t("本版禁言"),(r,m)=>api.mute(board.id,post.author,m,r),true)}
    </>}
    {task && <Reason task={task} checkAccess={checkAccess} close={()=>setTask(undefined)} done={()=>{
      setTask(undefined);
      if (task.after==="report") toast(t("已提交举报"));
      else if (task.after==="hideTopic") navigate(path.replace(/\/t-[a-z0-9]+$/,""));
      else refresh();
    }}/>}
  </div>;
}

export function usePage<T>(fetch:(cursor:string,signal:AbortSignal)=>Promise<T>) {
  const [data,setData]=useState<T>();
  const [error,setError]=useState("");
  const [trail,setTrail]=useState([""]);
  const [revision,setRevision]=useState(0);
  const cursor=trail[trail.length-1];
  const reset=()=>{setTrail([""]);setRevision(i=>i+1);};
  useEffect(()=>{
    const ac=new AbortController();
    setData(undefined);
    setError("");
    fetch(cursor,ac.signal).then(value=>{if(!ac.signal.aborted)setData(value);})
      .catch(e=>{if(!ac.signal.aborted)setError(t(errorText(e)));});
    return ()=>ac.abort();
  },[cursor,revision,fetch]);
  const pager=(next?:string|null)=><>
    {error && <p role="alert" className="error-text">{error} <button className="btn sm" onClick={reset}>{t("重试")}</button></p>}
    {!data && !error && <p role="status">{t("正在加载…")}</p>}
    <div className="forum-actions">
      {cursor && <button className="btn sm" onClick={()=>setTrail(trail.slice(0,-1))}>{t("上一页")}</button>}
      {next && <button className="btn sm" onClick={()=>setTrail([...trail,next])}>{t("下一页")}</button>}
    </div>
  </>;
  return {data,reset,pager};
}

export function ForumInbox(props:Scope & {root:string}) {
  const [open,setOpen]=useState(false);
  return <>
    <button className="btn sm" onClick={()=>setOpen(true)}><Bell size={14}/>{t("论坛通知")}</button>
    {open && <Modal title={t("论坛通知")} closeButton onClose={()=>setOpen(false)}>
      <Inbox {...props}/>
    </Modal>}
  </>;
}

function Inbox({api,checkAccess,root}:Scope & {root:string}) {
  const [,navigate]=useLocation();
  const {data,reset,pager}=usePage<ForumNotifications>(api.alerts);
  const {run,busy,error}=useAction(checkAccess);
  const labels={reply:t("收到回复"),quote:t("引用了你的回复"),following:t("关注的主题有新回复"),
    review:t("审核结果"),hidden:t("已举报内容已隐藏")};
  return <>
    {error && <p className="error-text" role="alert">{error}</p>}
    {!!data?.unread && <button className="btn sm" aria-label={t("全部已读")} disabled={busy} onClick={()=>void run(()=>api.read(),reset)}>{t("全部已读")} · {data.unread}</button>}
    {data && !data.items.length && <p className="hint">{t("暂无通知")}</p>}
    {data?.items.map(n=>{
      const go=()=> n.topic ? navigate(root+"/"+encodeURIComponent(n.topic)+(n.reply ? "?reply="+encodeURIComponent(n.reply) : "")) : reset();
      return <button className="forum-row" key={n.id} disabled={busy || (!n.topic && n.read)}
        onClick={()=>n.read ? go() : void run(()=>api.read(n.id),go)}>
        <span className="forum-row-main"><span className="forum-meta">{!n.read && "● "}{labels[n.kind]} · {formatTime(n.created)}</span>{n.title}</span>
      </button>;
    })}
    {pager(data?.next)}
  </>;
}

export function ForumReview(props:Scope & {refresh:()=>void}) {
  const boards=props.settings.boards.filter(b=>b.moderate);
  const [board,setBoard]=useState("");
  return <>
    <button className="btn sm" onClick={()=>setBoard(boards[0].id)}><Shield size={14}/>{t("版块管理")}</button>
    {boards.some(b=>b.id===board) && <Modal title={t("版块管理")} closeButton onClose={()=>setBoard("")}>
      <select className="select" aria-label={t("版块")} value={board} onChange={e=>setBoard(e.target.value)}>
        {boards.map(b=><option key={b.id} value={b.id}>{boardName(b)}</option>)}
      </select>
      <Queue key={board} board={board} {...props}/>
    </Modal>}
  </>;
}

function Queue({board,api,checkAccess,refresh,settings}:Scope & {board:string;refresh:()=>void}) {
  const [request]=useState(()=>(cursor:string,signal:AbortSignal)=>api.queue(board,cursor,signal));
  const {data,reset,pager}=usePage<ForumQueue>(request);
  const [task,setTask]=useState<Task>();
  const [code,setCode]=useState("");
  const {busy,error,run}=useAction(checkAccess);
  const grant=(author:string,enabled:boolean)=>void run(()=>api.moderator(board,author,enabled),()=>{
    setCode("");reset();
  });
  return <>
    <h4>{t("举报与隐藏内容")}</h4>
    {data && !data.cases.length && <p className="hint">{t("暂无审核项")}</p>}
    {data?.cases.map(c=>{
      const target={caseId:c.id,topic:c.topic,reply:c.reply,version:c.version};
      const action=(label:string,key:ForumAction)=><button className="btn sm" onClick={()=>
        setTask({label,write:r=>api.moderate(target,key,r)})}>{label}</button>;
      return <section key={c.id} className="team-section-card forum-post">
        <span className="forum-meta">{c.hidden ? t("已隐藏") : t("待审核")} · {formatTime(c.created)} · {c.author ? t("成员 {code}",{code:c.author}) : t("已退出成员")}</span>
        <strong>{c.title}</strong><p>{c.body}</p>
        {c.hidden && <p className="hint">{t("原因")} · {c.reason}</p>}
        {!!c.reportCount && <details open={!c.hidden}>
          <summary>{t("{n} 条举报",{n:c.reportCount})}</summary>
          {c.reasons.map((reason,i)=><p key={i} className="hint">{reason}</p>)}
        </details>}
        {c.canReview ? <div className="forum-actions">
          {c.hidden ? action(t("恢复显示"),"restore") : <>
            {action(t("隐藏内容"),"hide")}{action(t("驳回举报"),"dismiss")}
          </>}
        </div> : <p className="hint">{t("请由其他版主审核")}</p>}
      </section>;
    })}
    {pager(data?.next)}
    {data && <>
      <h4>{t("版主")}</h4>
      {data.moderators.map(a=><p key={a}>{a} {settings.admin && <button disabled={busy} className="btn sm"
        onClick={()=>grant(a,false)}>{t("移除版主")}</button>}</p>)}
      {settings.admin && <form className="forum-actions" onSubmit={e=>{e.preventDefault();if(!busy && code.trim()) grant(code.trim(),true);}}>
        <input className="input" aria-label={t("成员代号")} placeholder={t("成员代号")} value={code}
          maxLength={10} onChange={e=>setCode(e.target.value)}/>
        <button className="btn sm" disabled={busy || !code.trim()}>{t("添加版主")}</button>
      </form>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {!!data.mutes.length && <h4>{t("本版禁言")}</h4>}
      {data.mutes.map(m=><p key={m.author}>{m.author} · {formatTime(m.until)} <button className="btn sm"
        onClick={()=>setTask({label:t("解除禁言"),write:r=>api.mute(board,m.author,0,r)})}>{t("解除禁言")}</button></p>)}
    </>}
    {task && <Reason task={task} checkAccess={checkAccess} close={()=>setTask(undefined)}
      done={()=>{setTask(undefined);reset();refresh();}}/>}
  </>;
}
