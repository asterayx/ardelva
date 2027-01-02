import { useState } from "react";
import { Link } from "wouter";
import { BookOpen } from "lucide-react";
import { t } from "../lib/i18n";
import type { ForumReference, ForumFeatures, ForumTopic, ForumReply } from "../../src/org/forumTypes";
import { formatTime, Modal, toast, useConfirm, useDraftClose } from "./common";
import { boardName, useAction, type Scope } from "./forumActions";
import { Reason, usePage, type Task } from "./ForumModeration";

type FeatureScope = Scope & {orgId:string; refresh:()=>void};
function Reference({orgId,entry,label}:{orgId:string;entry?:ForumReference;label:string}) {
  if (entry===undefined) return null;
  if (!entry) return <p className="hint">{label} · {t("资料不可用")}</p>;
  return <p className="forum-meta"><BookOpen size={14}/>{label}
    <Link href={"/spaces?"+new URLSearchParams({org:orgId,space:entry.space,item:entry.id})}>{entry.title}</Link>
  </p>;
}

export function FeatureActions({topic,reply,orgId,api,settings,refresh,checkAccess}:FeatureScope & {
  topic:ForumTopic;reply?:ForumReply;
}) {
  const post=reply ?? topic;
  const {run,busy,error}=useAction(checkAccess);
  const {ask,node}=useConfirm();
  const [show,setShow]=useState(false);
  const [title,setTitle]=useState(topic.title.slice(0,100));
  const [body,setBody]=useState(post.body);
  const target={topic:topic.id,reply:reply?.id,version:post.version};
  const close=useDraftClose(body!==post.body || title!==topic.title.slice(0,100),busy,()=>{
    setBody(post.body);setTitle(topic.title.slice(0,100));setShow(false);
  });
  const consent=async(permit:boolean)=>{
    const label=permit ? t("授权收录") : t("撤销授权");
    if (await ask(label,{confirm:label,danger:!permit,body:permit
      ? t("同意版主整理本条内容的当前版本。审核发布后，组织成员可在公共库阅读，AI 可在组织问答中检索。")
      : t("撤销本条内容的收录许可并下架相应精选。原帖不会删除。")}))
      void run(()=>api.license(target,permit),refresh);
  };
  const reviewer=settings.boards.find(b=>b.id===topic.board)?.moderate;
  if (!settings.knowledge) return null;
  return <>
    <Reference orgId={orgId} label={t("关联资料")} entry={post.reference}/>
    <Reference orgId={orgId} label={t("社区精选")} entry={post.feature}/>
    {!settings.readOnly && <div className="forum-actions">
      {post.mine && !post.licensed && <button className="btn sm ghost" disabled={busy} onClick={()=>void consent(true)}>{t("授权收录")}</button>}
      {post.mine && (post.canRevoke || post.licensed) &&
        <button className="btn sm ghost" disabled={busy} onClick={()=>void consent(false)}>{t("撤销授权")}</button>}
      {reviewer && (post.licensed ? <button className="btn sm" onClick={()=>setShow(true)}>{t("提名精选")}</button>
        : <span className="hint">{t("当前版本尚未授权收录")}</span>)}
    </div>}
    {!show && error && <p role="alert" className="error-text">{error}</p>}
    {show && <Modal title={t("提名精选")} onClose={close} actions={<>
      <button className="btn ghost" disabled={busy} onClick={close}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || !title.trim() || !body.trim()} onClick={()=>
        void run(()=>api.nominate(target,title,body),()=>{setShow(false);toast(t("已提交精选审核"));refresh();})}>{t("提交审核")}</button>
    </>}>
      <p className="hint">{t("仅整理已授权的内容。提交审核不会写入知识库。")}</p>
      <label className="field">{t("精选标题")}<input className="input" value={title} maxLength={100}
        onChange={e=>setTitle(e.target.value)}/></label>
      <label className="field">{t("整理稿")}<textarea className="textarea" rows={8} value={body} maxLength={8000}
        onChange={e=>setBody(e.target.value)}/></label>
      {error && <p role="alert" className="error-text">{error}</p>}
    </Modal>}
    {node}
  </>;
}

export function Features(props:FeatureScope) {
  const boards=props.settings.boards.filter(b=>b.moderate);
  const [board,setBoard]=useState("");
  if (!props.settings.knowledge || !boards.length) return null;
  return <>
    <button className="btn sm" onClick={()=>setBoard(boards[0].id)}><BookOpen size={14}/>{t("精选审核")}</button>
    {boards.some(b=>b.id===board) && <Modal title={t("精选审核")} onClose={()=>setBoard("")} closeButton>
      <select className="select" aria-label={t("版块")} value={board} onChange={e=>setBoard(e.target.value)}>
        {boards.map(b=><option key={b.id} value={b.id}>{boardName(b)}</option>)}
      </select>
      <Candidates key={board} board={board} {...props}/>
    </Modal>}
  </>;
}

function Candidates({orgId,board,api,settings,refresh,checkAccess}:FeatureScope & {board:string}) {
  const [task,setTask]=useState<Task>();
  const [request]=useState(()=>(cursor:string,signal:AbortSignal)=>api.features(board,cursor,signal));
  const {data,pager,reset}=usePage<ForumFeatures>(request);
  return <>
    {data && !data.items.length && <p className="hint">{t("暂无精选稿件")}</p>}
    {data?.items.map(item=>{
      const action=(label:string,key:"publish"|"reject"|"withdraw")=><button className="btn sm" onClick={()=>
        setTask({label,write:r=>api.reviewFeature(item.id,key,r)})}>{label}</button>;
      const published=item.status==="published";
      return <section key={item.id} className="team-section-card forum-post">
        <div className="forum-meta">{published ? t("已发布") : t("待审核")} · {formatTime(item.created)} · v{item.version}
          {published && <span className="chip">{item.indexed ? t("向量已就绪") : t("向量未就绪")}</span>}
        </div>
        <h4>{item.title}</h4>
        {item.source && <Link href={"/team/"+encodeURIComponent(orgId)+"/forum/"+item.topic+
          (item.reply ? "?reply="+encodeURIComponent(item.reply) : "")}>{t("打开原帖")}</Link>}
        <details><summary>{t("查看当前原文")}</summary><p className="forum-source">{item.source}</p></details>
        <p className="forum-source">{item.body}</p>
        <Reference label={t("社区精选")} orgId={orgId} entry={item.entry}/>
        {item.stale && <p className="hint">{t("来源已变更，需重新审核")}</p>}
        {!item.licensed && <p className="hint">{t("当前版本尚未授权收录")}</p>}
        <div className="forum-actions">
          {!published && action(t("退回稿件"),"reject")}
          {settings.knowledge?.publish && (published ? action(t("撤回精选"),"withdraw")
            : !item.stale && item.licensed && action(t("发布到知识库"),"publish"))}
        </div>
      </section>;
    })}
    {pager(data?.next)}
    {task && <Reason task={task} checkAccess={checkAccess} close={()=>setTask(undefined)}
      done={()=>{setTask(undefined);reset();refresh();}}/>}
  </>;
}

export function Withdrawals({api,checkAccess}:Pick<Scope,"api"|"checkAccess">) {
  const [task,setTask]=useState<Task>();
  const {ask,node}=useConfirm();
  const {data,pager,reset}=usePage(api.withdrawals);
  const {busy,error,run}=useAction(checkAccess);
  return <>
    {!!data?.items.length && <h3>{t("管理已有授权和精选")}</h3>}
    {data?.items.map(item=><div className="forum-actions forum-post" key={item.key}>
      <span>{item.label}</span>
      {item.feature ? <button className="btn sm" onClick={()=>setTask({
        label:t("撤回精选"),write:r=>api.reviewFeature(item.key,"withdraw",r)
      })}>{t("撤回精选")}</button> : <button className="btn sm" disabled={busy} onClick={async()=>{
        if(await ask(t("撤销授权"),{danger:true,confirm:t("撤销授权"),body:t("撤销本条内容的收录许可并下架相应精选。原帖不会删除。")}))
          void run(()=>api.license(item,false),reset);
      }}>{t("撤销授权")}</button>}
    </div>)}
    {error && <p role="alert" className="error-text">{error}</p>}
    {pager(data?.next)}
    {task && <Reason task={task} checkAccess={checkAccess} close={()=>setTask(undefined)}
      done={()=>{setTask(undefined);reset();}}/>}
    {node}
  </>;
}
