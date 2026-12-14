import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { LogOut, ShieldCheck } from "lucide-react";
import { auth } from "../lib/api";
import { Orgs, type OrgGroup, type OrgInfo, type OrgMember } from "../lib/orgs";
import { Center } from "./Enterprise";
import { UsageTab } from "./Org";
import { TeamSpaces } from "./TeamSpaces";
import { errorText } from "./common";
import { t } from "../lib/i18n";
import symbol from "../symbol.svg";
import "./demoWorkspace.css";

function Directory({org}:{org:string}){
  const [members,setMembers]=useState<OrgMember[]>([]);
  const [groups,setGroups]=useState<OrgGroup[]>([]);
  const [error,fail]=useState("");
  const [q,filter]=useState("");
  const [group,choose]=useState("");
  useEffect(()=>{
    const c=new AbortController();
    Promise.all([Orgs.members(org,false,c.signal),Orgs.groups(org,c.signal)]).then(([members,groups])=>{
      setMembers(members);
      setGroups(groups);
    }).catch(e=>{if(!c.signal.aborted)fail(errorText(e))});
    return ()=>c.abort();
  },[org]);
  const rows=members.filter(m=>(!group||m.groups.includes(group))&&
    [(m.name||m.userId),m.email].join(" ").toLowerCase().includes(q.trim().toLowerCase()));
  return <section className="section">
    <div className="section-head"><h2>{t("成员")} · {rows.length}</h2></div>
    <div className="demo-filter">
      <input className="input" type="search" aria-label={t("搜索成员")} placeholder={t("搜索成员")} value={q} onChange={e=>filter(e.target.value)}/>
      <select className="select" aria-label={t("所属部门")} value={group} onChange={e=>choose(e.target.value)}>
        <option value="">{t("全部部门")}</option>
        {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select>
    </div>
    {error&&<p role="alert">{error}</p>}
    <div className="list">{rows.map(m=><div className="demo-member" key={m.userId}>
      <span>{m.name||m.userId}{m.email && <small className="demo-contact">{m.email}</small>}</span>
      <small>{groups.filter(g=>m.groups.includes(g.id)).map(g=>g.name).join(" · ")||"—"}</small>
      <small>{m.role==="owner"?t("所有者"):m.role==="admin"?t("管理员"):t("普通成员")}</small>
    </div>)}</div>
  </section>;
}

export default function DemoWorkspace({org}:{org:string}){
  const [path]=useLocation();
  const [info,show]=useState<OrgInfo>();
  const [error,fail]=useState("");
  const space=path==="/spaces";
  useEffect(()=>{
    const c=new AbortController();
    Orgs.info(org,c.signal).then(show).catch(e=>{if(!c.signal.aborted)fail(errorText(e))});
    return ()=>c.abort();
  },[org]);
  async function logout(){
    try {await auth.logout();location.replace("/")}
    catch(e){fail(errorText(e))}
  }
  const tabs=[["/",t("管理中心")],["/spaces",t("企业知识库")],["/members",t("成员")],["/usage",t("用量")]];
  return <div className="shell demo-workspace">
    <main className="main">
      <header className="demo-bar">
        <img alt="" width="26" height="26" src={symbol}/>
        <strong>{info?.name??"Ardelva"}</strong>
        <span><ShieldCheck size={15}/>{t("只读管理员")}</span>
        <nav>{tabs.map(([href,label])=><Link key={href} href={href==="/spaces"?href+"?org="+org:href}
          aria-current={path===href?"page":undefined}>{label}</Link>)}</nav>
        <button className="icon-btn" title={t("退出登录")} aria-label={t("退出登录")} onClick={logout}><LogOut size={17}/></button>
      </header>
      {error&&<p className="error-text" role="alert">{error}</p>}
      {space?<TeamSpaces menu={null} demoReader/>:
        <div className="page" key={path}><div className="page-inner">
          {info&&(path==="/members"?<Directory org={org}/>:path==="/usage"?<UsageTab info={info}/>:<Center info={info} readOnly/>)}
        </div></div>}
    </main>
  </div>;
}
