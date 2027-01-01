import { useEffect, useRef, useState } from "react";
import { MessageSquare, Phone, RefreshCw, Video } from "lucide-react";
import type { ContactKind, ContactPerson, ContactState } from "../../src/org/model";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { errorText } from "./common";
import type { TeamPerson } from "./TeamPeople";

type Result=ContactState & {found?:ContactPerson};
type Action={action:string;id?:string;kind?:ContactKind;query?:string};

function useContacts(org:string) {
  const [state,set]=useState<Result>();
  const [error,warn]=useState("");
  const [busy,wait]=useState(false);
  const seq=useRef(0);
  const path="/o/"+encodeURIComponent(org)+"/contacts";
  async function load(action?:Action) {
    const n=++seq.current;
    wait(true);warn("");
    try {
      const result=await api<Result>(action?"POST":"GET",path,action,{cache:"no-store"});
      if (n===seq.current) set(result);
    } catch(e) {if(n===seq.current)warn(errorText(e));}
    finally {if(n===seq.current)wait(false);}
  }
  useEffect(()=>{
    set(undefined);
    void load();
    return ()=>{seq.current++;};
  },[path]);
  return {state,error,busy,load};
}

type Buttons={onChat:()=>void;onCall:(video:boolean)=>void};
function Actions({state,peer,query,load,busy,onChat,onCall}:Buttons & {
  state:Result;peer:string;query:string;load:(a:Action)=>void;busy:boolean;
}) {
  const needsCode=state.policy.directory==="private" && !state.admin && query===peer &&
    !state.contacts.some(c=>c.userId===peer && c.status==="approved");
  const kinds=["directMessages","calls"] as const;
  const showHint=needsCode && !state.readOnly && kinds.some(k=>state.policy[k]==="consent" &&
    !state.contacts.some(c=>c.userId===peer && c.kind===k));
  return <>
    {showHint && <small>{t("请在通讯录中输入对方的联系码发起申请。")}</small>}
    {kinds.map(kind=>{
    const mode=state.policy[kind];
    const entry=state.contacts.find(c=>c.userId===peer && c.kind===kind);
    const call=kind==="calls";
    if(mode==="off")return <small key={kind}>{call?t("通话已禁用"):t("私聊已禁用")}</small>;
    if(mode==="consent" && entry?.status!=="approved") {
      if(entry)return <small key={kind}>{call?t("通话申请见通讯录"):t("私聊申请见通讯录")}</small>;
      if(needsCode || state.readOnly)return null;
      return <button key={kind} disabled={busy} className="btn sm" onClick={()=>load({action:"request",kind,query})}>
        {call?t("申请通话"):t("申请私聊")}</button>;
    }
    if(!call)return <button key={kind} className="btn primary" onClick={onChat}><MessageSquare size={16}/>{t("发消息")}</button>;
    return <span key={kind} className="person-card-actions">
      <button className="btn" onClick={()=>onCall(false)}><Phone size={16}/>{t("语音通话")}</button>
      <button className="btn" onClick={()=>onCall(true)}><Video size={16}/>{t("视频通话")}</button>
    </span>;
  })}</>;
}

export function PeerActions({org,peer,...buttons}:Buttons & {org:string;peer:string}) {
  const {state,busy,error,load}=useContacts(org);
  return <>
    {state && <Actions state={state} peer={peer} query={peer} busy={busy} load={load} {...buttons}/>}
    {error && <span role="alert">{error}</span>}
  </>;
}

export function ContactPanel({org,onChat,onCall}:{
  org:string;onChat:(p:TeamPerson)=>void;onCall:(p:TeamPerson,video:boolean)=>void;
}) {
  const {state,busy,error,load}=useContacts(org);
  const [query,change]=useState("");
  const [lookup,setLookup]=useState("");
  if (!state && !error) return null;
  if (state && (state.readOnly || (state.policy.directory==="all" && state.policy.directMessages!=="consent" &&
    state.policy.calls!=="consent" && !state.contacts.length))) return null;
  function actions(p:ContactPerson,q:string) {
    const person={...p,actorId:"u:"+p.userId,detail:"",bot:false,search:p.name};
    return <div className="person-card-actions"><Actions state={state!} peer={p.userId} query={q} load={load} busy={busy}
      onChat={()=>onChat(person)} onCall={v=>onCall(person,v)}/></div>;
  }
  const approved=new Map(state?.contacts.filter(c=>c.status==="approved").map(c=>[c.userId,c]));
  return <section className="team-section-card" aria-label={t("联系申请")}>
    <div className="section-head"><h2>{t("联系申请")}</h2>
      <button className="icon-btn" aria-label={t("刷新联系申请")} disabled={busy} onClick={()=>load()}><RefreshCw size={16}/></button>
    </div>
    {error && <p role="alert" className="error-text">{error}</p>}
    {state && <>
      <p className="hint">{state.policy.directory==="private"?t("组织已隐藏成员名单。可向对方分享自己的联系码，重置后旧码失效。")
        :t("输入联系码、完整姓名或成员 ID 查找。私聊与通话分别授权。")}</p>
      <div className="row">
        {state.code && <input className="input mono" aria-label={t("我的联系码")} value={state.code} readOnly onFocus={e=>e.target.select()}/>}
        <button className="btn sm" disabled={busy} onClick={()=>load({action:"code"})}>{state.code?t("重置联系码"):t("生成联系码")}</button>
      </div>
      <form className="row" onSubmit={e=>{e.preventDefault();setLookup(query);void load({action:"find",query});}}>
        <input className="input" value={query} aria-label={t("查找联系人")} placeholder={state.policy.directory==="private"?t("对方的联系码"):t("联系码、完整姓名或成员 ID")}
          onChange={e=>{change(e.target.value);setLookup("");}}/>
        <button className="btn sm" disabled={busy||!query.trim()}>{t("查找")}</button>
      </form>
      {lookup && state.found && !approved.has(state.found.userId) &&
        <div><strong>{state.found.name}</strong>{actions(state.found,lookup)}</div>}
      {state.contacts.map(c=>{
        const act=(action:string,label:string)=><button className="btn sm" disabled={busy} onClick={()=>load({action,id:c.id})}>{label}</button>;
        return <div className="row" key={c.id} style={{flexWrap:"wrap"}}>
          <span className="row-main">{c.name} · {c.kind==="calls"?t("音视频通话"):t("私聊")}</span>
          {c.status==="received"?<>{act("accept",t("同意"))}{act("decline",t("拒绝"))}</>:
            c.status==="sent"?act("cancel",t("撤回申请")):c.status==="blocked"?act("unblock",t("允许再次申请")):act("revoke",t("撤销授权"))}
        </div>;
      })}
      {[...approved.values()].map(p=><div key={p.userId}><strong>{p.name}</strong>{actions(p,p.userId)}</div>)}
    </>}
  </section>;
}
