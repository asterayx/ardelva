import { useLocation } from "wouter";
import { forumAPI } from "../lib/forum";
import { copyDocument } from "./notes/documentCopy";
import { post } from "../embed/bridge";
import { useState } from "react";
import { TeamFactPolicy, ApprovalSummary } from "./TeamFactPolicy";
import { SlidersHorizontal, Copy, Download, Hash, History, MessageSquare, Shield, ListTodo, CheckCircle } from "lucide-react";
import { DocumentMenu, pdfAction, type DocumentAction } from "./notes/DocumentMenu";
import { NoteIconPicker } from "./notes/NoteIcon";
import { HistoryModal } from "./Notes";
import { metadata } from "./NetworkNote";
import { withNoteIcon } from "../../src/notes/icons";
import { splitFrontmatter } from "../../src/notes/paths";
import { documentName, type Entry, type SpaceData } from "../../src/org/spaceTypes";
import { api, APIError, openAppTab, saveBlob } from "../lib/api";
import { t } from "../lib/i18n";
import { Modal, errorText, useConfirm } from "./common";

type Props={native?:boolean;item:Entry;s:SpaceData;base:string;editor:boolean;canManage:boolean;canOrganize:boolean;canDelete:boolean;
  flush?:()=>Promise<boolean>;refresh:()=>void;remove:()=>Promise<void>;discussion:()=>void;activity:()=>void;access:()=>void;properties:()=>void;details:()=>void;createTask:()=>void;download:()=>void;
};
export function TeamDocumentMenu(p:Props){
  const {item,s,base}=p;
  const [,navigate]=useLocation();
  const readOnlySpace = s.demoReader || s.readOnlyKnowledge;
  const [panel,setPanel]=useState<"rename"|"move"|"icon"|"history"|"share"|"policy">();
  const [snapshot,setSnapshot]=useState<Entry>(item);
  const [value,setValue]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [exporting,setExporting]=useState(false);
  const [pdf,setPdf]=useState<{rev:number}>();
  const {ask,node}=useConfirm();
  const markdown=item.kind!=="table"&&item.kind!=="file";
  const run=(fn:()=>Promise<void>)=>{setBusy(true);setError("");void fn().catch(e=>setError(errorText(e))).finally(()=>setBusy(false))};
  const fresh=async()=>{
    if(p.flush&&!await p.flush())throw Error(t("无法保存"));
    return api<Entry>("GET",base+"/detail/"+item.id);
  };
  const reviewedRevision=async()=>{
    const latest=await fresh();
    if(latest.id!==item.id || latest.rev!==item.rev || latest.approved!==item.approved){
      p.refresh();
      throw Error(t("空间内容已更新，请刷新重试"));
    }
    return latest;
  };
  const open=(next:typeof panel)=>run(async()=>{
    const latest=next==="policy"?await reviewedRevision():await fresh();
    setSnapshot(latest);
    setValue(next==="move"?latest.title.slice(0,Math.max(0,latest.title.lastIndexOf("/"))):latest.title.split("/").at(-1)!);
    setPanel(next);
  });
  const saveText=async(text:string)=>{
    await api("POST",base+"/save/"+item.id,{rev:snapshot.rev,text});p.refresh();setPanel(undefined);
  };
  const parts=base.split("/");
  const org=parts[2],space=parts[4];
  const link=new URL(`/spaces?org=${encodeURIComponent(org)}&space=${encodeURIComponent(space)}&item=${encodeURIComponent(item.id)}`,window.location.origin).href;
  const download=(content:string,name:string)=>{
    if(p.native){const bytes=new TextEncoder().encode(content);let binary="";for(const byte of bytes)binary+=String.fromCharCode(byte);post("spaceFile",{name,bytes:btoa(binary)})}
    else saveBlob(new Blob([content],{type:"text/markdown;charset=utf-8"}),name);
  };
  const downloadPdf=(file:{name:string;bytes:string})=>{
    if(p.native)post("spaceFile",file);else saveBlob(new Blob([Uint8Array.from(atob(file.bytes),c=>c.charCodeAt(0))],{type:"application/pdf"}),file.name);
  };
  const previewPdf=()=>{
    const url=`/print/${encodeURIComponent(item.id)}?org=${encodeURIComponent(org)}&space=${encodeURIComponent(space)}`;
    openAppTab(url);
  };
  const exportPdf=()=>run(async()=>{
    setExporting(true);
    try {
      const latest=await fresh();
      const file=await api<{name:string;bytes:string}>("POST",base+"/pdf/"+item.id,{rev:latest.rev,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone});
      setPdf({rev:latest.rev});downloadPdf(file);
    } catch(e){
      if(!(e instanceof APIError)||e.status!==503)throw e;
      previewPdf();
    } finally {setExporting(false)}
  });
  const approve = () => run(async()=>{
    const latest=await reviewedRevision();
    if(latest.unavailablePredecessor)throw Error(t("请先在记忆设置中解除或更换失效的替代关系"));
    const pending = !latest.approved&&!latest.supersessionRev ? latest.supersedes : undefined;
    const prior = pending ? await api<Entry>("GET",base+"/detail/"+pending.id) : undefined;
    if(pending&&(!prior?.approved || prior.id!==pending.id || prior.rev!==pending.rev))
      throw Error(t("空间内容已更新，请刷新重试"));
    const label=t(latest.approved?"取消批准":"批准记忆");
    if(!await ask(label,{body:<ApprovalSummary entry={latest} prior={prior}/>,confirm:label,danger:!!prior||latest.approved}))return;
    await api("POST",base+"/approve/"+latest.id,{rev:latest.rev,confirmSupersedes:pending});
    p.refresh();
  });
  const extras:DocumentAction[]=[
    {label:t("讨论"),icon:MessageSquare,run:p.discussion},
    ...((s.readOnlyKnowledge || s.category==="common") && !s.demoReader && !p.native && item.kind==="note" ? [{
      label:t("在论坛讨论这篇资料"),icon:MessageSquare,run:()=>run(async()=>{
        const from=location.href;
        const settings=await forumAPI(org).settings(new AbortController().signal);
        if (from!==location.href) return;
        if (!settings.enabled || settings.readOnly || settings.knowledge?.space!==space) throw Error(t("论坛未开启"));
        navigate("/team/"+encodeURIComponent(org)+"/forum?article="+encodeURIComponent(item.id));
      }),
    }] : []),
    {label:t("协作记录"),icon:History,run:p.activity},
    ...(p.canManage?[{label:t("文档访问权限"),icon:Shield,run:p.access}]:[]),
    {label:t("文档属性"),icon:Hash,run:()=>run(async()=>{await fresh();p.details()})},
    ...(!readOnlySpace&&!item.analyticalRevision&&item.kind!=="file"?[{label:t(item.kind==="table"?"导出表格定义（不含记录）":"导出含协作记录的 Markdown"),icon:Download,run:()=>run(async()=>{await fresh();const r=await api<{name:string;content:string}>("GET",base+"/descriptor/"+item.id);download(r.content,r.name.split("/").at(-1)!);})}]:[]),
    ...(item.kind==="meeting"&&p.editor?[{label:t("从纪要创建任务"),icon:ListTodo,run:()=>run(async()=>{await fresh();p.createTask()})}]:[]),
    ...(item.kind==="memory"&&(s.role==="admin"||s.role==="owner")?[
      {label:t("记忆设置"),icon:SlidersHorizontal,run:()=>open("policy")},
      {label:t(item.approved?"取消批准":"批准记忆"),icon:CheckCircle,run:approve},
    ]:[]),
  ];
  const folders=[...new Set(["",...s.items.flatMap(i=>{const a=i.title.split("/");return a.slice(0,-1).map((_,n)=>a.slice(0,n+1).join("/"))})])].sort();
  return <>{node}<DocumentMenu deleteLabel={item.kind==="file"?"删除附件":"删除"} markdown={markdown} busy={busy} pinned={item.pinned}
    pin={!readOnlySpace?()=>run(async()=>{await api("POST",base+"/pin/"+item.id,{pinned:!item.pinned});p.refresh();window.dispatchEvent(new Event("ardelva:team-pins"))}):undefined}
    rename={p.canOrganize?()=>open("rename"):undefined} move={p.canOrganize?()=>open("move"):undefined}
    icon={markdown&&p.editor&&!item.directory?()=>open("icon"):undefined} share={()=>open("share")}
    copy={markdown?()=>run(async()=>{const latest=await fresh();await copyDocument(splitFrontmatter(latest.text)[1].replace(/^\s+/,""),{base,id:item.id})}):undefined}
    history={markdown?()=>open("history"):undefined} properties={markdown&&p.editor?p.properties:undefined}
    pdf={markdown&&!s.readOnlyKnowledge?[pdfAction(exportPdf,exporting),
      ...(!p.native?[{label:t("选择品牌并预览 PDF"),icon:SlidersHorizontal,run:()=>run(async()=>{await fresh();previewPdf()})}]:[]),...(pdf?[{label:t("下载 PDF"),icon:Download,run:exportPdf}]:[])]:undefined}
    download={item.kind==="file"?p.download:markdown?()=>run(async()=>{const latest=await fresh();download(latest.text,documentName(latest.title,latest.kind).split("/").at(-1)!)}):undefined}
    extra={extras} remove={p.canDelete?()=>run(async()=>{await fresh();if(await ask(t("移入回收站"),{body:item.title,danger:true}))await p.remove()}):undefined}/>
    {error&&<Modal title={t("操作失败")} onClose={()=>setError("")}><p role="alert">{error}</p></Modal>}
    {(panel==="rename"||panel==="move")&&<Modal title={t(panel==="rename"?"重命名":"移动到…")} onClose={()=>setPanel(undefined)} actions={<button className="btn primary" disabled={busy|| (panel==="rename"&&!value.trim())} onClick={()=>run(async()=>{
      const folder=snapshot.title.includes("/")?snapshot.title.slice(0,snapshot.title.lastIndexOf("/")):"";
      const name=snapshot.title.split("/").at(-1)!;
      if(panel==="rename"&&/[\\/]/.test(value))throw Error(t("名称不能包含斜杠"));
      const title=[panel==="move"?value:folder,panel==="rename"?value.trim():name].filter(Boolean).join("/");
      await api("POST",base+"/rename/"+item.id,{rev:snapshot.rev,title});setPanel(undefined);p.refresh();window.dispatchEvent(new Event("ardelva:team-pins"));
    })}>{t("保存")}</button>}>
      {panel==="rename"?<input className="input" aria-label={t("名称")} value={value} onChange={e=>setValue(e.target.value)} maxLength={240}/>:<select className="select" aria-label={t("文件夹")} value={value} onChange={e=>setValue(e.target.value)}>{folders.map(f=><option key={f} value={f}>{f||s.name}</option>)}</select>}
    </Modal>}
    {panel==="policy"&&snapshot.id===item.id&&<TeamFactPolicy entry={snapshot} choices={s.items} base={base}
      close={()=>setPanel(undefined)} saved={()=>{setPanel(undefined);p.refresh()}}/>}
    {panel==="icon"&&<NoteIconPicker target={metadata(snapshot)} onClose={()=>setPanel(undefined)} onError={e=>setError(errorText(e))} onPick={async icon=>{await saveText(withNoteIcon(snapshot.text,icon));window.dispatchEvent(new Event("ardelva:team-pins"))}}/>}
    {panel==="history"&&<HistoryModal note={metadata(snapshot)} onClose={()=>setPanel(undefined)} source={{
      revisions:async()=>snapshot.history.map(v=>({rev:v.rev,mtime:v.modified,device:s.people.find(p=>p.id===v.author)?.name??v.author,size:0})),
      revision:async rev=>({content:(await api<{text:string}>("GET",base+"/version/"+item.id+"/"+rev)).text}),
      restore:p.editor&&!item.directory?saveText:undefined,
    }}/>}
    {panel==="share"&&<Modal title={t("链接分享")} onClose={()=>setPanel(undefined)}>
      <p>{t("只有拥有文档访问权限的成员才能打开此链接。")}</p>
      <input className="input" aria-label={t("文档链接")} readOnly value={link}/>
      <div className="team-line"><button className="btn" onClick={()=>run(async()=>{await navigator.clipboard.writeText(link);setPanel(undefined)})}><Copy size={14}/>{t("复制链接")}</button>
      {p.canManage&&<button className="btn" onClick={()=>{setPanel(undefined);p.access()}}>{t("文档访问权限")}</button>}</div>
    </Modal>}
  </>;
}
