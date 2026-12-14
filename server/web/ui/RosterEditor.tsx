import { useEffect, useMemo, useState } from "react";
import { Trash2 } from "lucide-react";
import type { Member } from "../../src/org/spaceTypes";
import type { DirectoryKind } from "../../src/org/directoryTypes";
import { api, APIError } from "../lib/api";
import { t } from "../lib/i18n";
import { Modal, useConfirm, errorText } from "./common";
import { accessGroups, pathName } from "../lib/accessGroups";
import "./roster.css";

type Directory = {
  version: string;
  groups: (Member & {parent?: string})[];
  members: Member[];
  assignments: {user:string; department:string}[];
  grants?: {subject:string; n:number}[];
};

export function RosterEditor({endpoint,kind,id,close,saved,access=false}:{
  endpoint:string; access?:boolean; kind:DirectoryKind; id:string; close:()=>void; saved:()=>void;
}) {
  const person=kind==="people";
  const [data,setData]=useState<Directory>();
  const [revision,reload]=useState(0);
  const [name,rename]=useState("");
  const [parent,move]=useState("");
  const [picked,pick]=useState(new Set<string>());
  const [query,search]=useState("");
  const [busy,saving]=useState(false);
  const [error,fail]=useState("");
  const [stale,refresh]=useState(false);
  const {ask,node}=useConfirm();
  const retry=()=>{
    // Hide stale controls in the click commit, before the fetch effect runs.
    setData(undefined);
    fail("");
    refresh(false);
    reload(r=>r+1);
  };
  useEffect(()=>{
    const c=new AbortController();
    setData(undefined);
    fail("");
    refresh(false);
    api<Directory>("GET",endpoint,undefined,{signal:c.signal}).then(d=>{
      if(c.signal.aborted)return;
      if(!d.version)throw Error(t("没有操作权限"));
      const current=(person?d.members:d.groups).find(x=>x.id===id);
      if(id&&!current)throw Error(t("成员或部门已不存在"));
      rename(current?.name??"");
      move(d.groups.find(g=>g.id===id)?.parent??"");
      pick(new Set(d.assignments.filter(a=>(person?a.user:a.department)===id).map(a=>person?a.department:a.user)));
      search("");
      setData(d);
    }).catch(e=>{if(!c.signal.aborted)fail(errorText(e))});
    return ()=>c.abort();
  },[endpoint,id,person,revision]);

  const groups=data?.groups??[];
  const current=groups.find(g=>g.id===id);
  const direct=data?.assignments.filter(a=>a.department===id).length??0;
  const children=groups.filter(g=>g.parent===id).length;
  const grants=data?.grants?.find(g=>g.subject==="g:"+id)?.n??0;
  const {paths,descendants,options,duplicates}=useMemo(()=>{
    const groups=data?.groups??[];
    const descendants=new Set([id]);
    if(id&&!person){
      for(const key of descendants)for(const g of groups)if(g.parent===key)descendants.add(g.id);
    }
    const paths=groups.map(g=>({...g,name:pathName(g.id,groups)})).sort((a,b)=>a.name.localeCompare(b.name));
    const options=person?[...paths]:[...(data?.members??[])];
    const duplicates=new Set<string>(),names=new Set<string>();
    for(const x of options){
      if(names.has(x.name))duplicates.add(x.name);
      names.add(x.name);
    }
    // Keep checked entries together when opening, without jumping while picking.
    const assigned=new Set(data?.assignments.filter(a=>(person?a.user:a.department)===id).map(a=>person?a.department:a.user));
    options.sort((a,b)=>Number(assigned.has(b.id))-Number(assigned.has(a.id)));
    return {paths,descendants,options,duplicates};
  },[data,person,id]);
  const needle=query.trim().toLowerCase();
  const matches=options.filter(x=>(x.name+" "+x.id).toLowerCase().includes(needle));
  const save=async(remove=false)=>{
    if(!data||busy||stale)return;
    if(remove&&!await ask(t("删除部门"),{danger:true,confirm:t("删除"),body:t("删除「{name}」将解除 {n} 名直属成员的归属，保留成员账号。",{name:current?.name??"",n:direct})}))return;
    saving(true);
    fail("");
    try {
      const change=remove?{action:"delete",group:id}:person?
        {action:"assign",user:id,groups:[...picked]}:
        {action:id?"update":"create",group:id,name:name.trim(),parent,members:[...picked]};
      await api("POST",endpoint,{...change,version:data.version});
      saved();
    }catch(e){
      fail(errorText(e));
      refresh(e instanceof APIError&&e.status===409);
      saving(false);
    }
  };
  const inherited = access ? accessGroups(groups, picked).filter(g => g.inherited) : [];
  const searchLabel = access ? t("搜索访问组") : person ? t("搜索部门") : t("搜索成员");
  const title=access?t("编辑访问组"):person?t("编辑成员部门"):id?t("编辑部门"):t("新增部门");
  return <>
    <Modal protect title={title} onClose={()=>{if(!busy)close()}} actions={<>
      {!person&&current&&<button className="btn ghost roster-delete" aria-label={t("删除部门")}
        disabled={busy||stale||!!children||!!grants} onClick={()=>save(true)}>
        <Trash2 size={16}/>{t("删除")}
      </button>}
      <span className="spacer"/>
      <button className="btn ghost" disabled={busy} onClick={close}>{t("取消")}</button>
      {stale||(!data&&error)?<button className="btn primary" onClick={retry}>{t("重新加载")}</button>:
        <button className="btn primary" disabled={busy||!data||(!person&&!name.trim())} onClick={()=>save()}>{t("保存")}</button>}
    </>}>
      {data?<div className="modal-scroll roster-form">
        {person?<strong>{name}</strong>:<div className="roster-fields">
          <label className="field"><span>{t("部门名称")}</span>
            <input className="input" maxLength={60} value={name} onChange={e=>rename(e.target.value)}/>
          </label>
          <label className="field"><span>{t("上级部门")}</span>
            <select className="select" value={parent} onChange={e=>move(e.target.value)}>
              <option value="">{t("顶级部门")}</option>
              {paths.filter(g=>!descendants.has(g.id)).map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
        </div>}
        <div className="roster-label"><b>{access?t("直接加入的访问组"):person?t("所属部门"):t("直属成员")}</b>
          <span aria-live="polite">{t("已选 {n}",{n:picked.size})}</span>
        </div>
        <div className="roster-list">
          <input type="search" className="input" placeholder={searchLabel}
            aria-label={searchLabel} value={query} onChange={e=>search(e.target.value)}/>
          <div className="roster-options">
            {matches.map(x=><label key={x.id}>
              <input type="checkbox" checked={picked.has(x.id)} onChange={e=>{
                const next=new Set(picked);
                if(e.target.checked)next.add(x.id);else next.delete(x.id);
                pick(next);
              }}/>
              <span>{x.name}{duplicates.has(x.name)&&<small> · {x.id}</small>}</span>
            </label>)}
            {!matches.length&&<small>{t("无匹配结果")}</small>}
          </div>
        </div>
        {access && <div aria-live="polite">
          <b>{t("继承的访问组")}</b>
          <div className="roster-inherited">{inherited.length
            ? inherited.map(g => <span key={g.id} className="chip">{g.name}</span>)
            : <small>{t("无")}</small>}</div>
        </div>}
        <small>{access ? t("勾选会直接加入对应部门或小组，同时继承上级组的访问权限。取消勾选不会移除仍可继承的权限。")
          : t("调整部门归属会同步更新访问权限。")}</small>
        {!!(current&&(children||grants))&&<small>{t("下级部门 {children} 个，关联授权 {grants} 项。请先解除关联再删除。",{children,grants})}</small>}
      </div>:!error&&<small>{t("正在加载…")}</small>}
      {error&&<p className="error-text" role="alert">{error}</p>}
    </Modal>
    {node}
  </>;
}
