import { KNOWLEDGE_ID } from "../../src/org/model";
import { compareNames, isReadme } from "../lib/libraryOrder";
import { KnowledgeUsage } from "./KnowledgeManager";
import { OriginStatus } from "./OriginStatus";
import { TeamPins } from "./TeamPins";
import { NoteIcon } from "./notes/NoteIcon";
import { useLibraryFolder, useSelectionFor, LibrarySelection, type LibraryTab } from "../lib/libraryNavigation";
import { t } from "../lib/i18n";
import {cachedFolder,readFolder,rememberFolder,type Page} from "../lib/networkFolder";
import { createContext, useContext, useCallback, useEffect, useState } from "react";
import { RefreshCw, ArrowUpRight,Cloud,HardDrive,Hash,Building2,Users, ChevronRight, FileText, Folder, FolderOpen, Paperclip, Table2 } from "lucide-react";
import { Link, useLocation, useSearch } from "wouter";
import { api, API } from "../lib/api";
import { useSidebar } from "../lib/sidebar";
import { Orgs, type MyOrgs, type OrgInfo } from "../lib/orgs";
import { Modal, errorText, askConfirm } from "./common";
import { directoryOrder, type Item, type Space, type SpaceHome } from "../../src/org/spaceTypes";
import type { CenterReport } from "../../src/org/model";
import "./enterprise.css";

type Choice={id:string; label:string; kind:"service"|"table"|"note"|"meeting"|"memory"|"chat"; text?:string};
const choiceKey=(x:Choice)=>x.kind+":"+x.id;
type Draft={kind:string; title:string; text:string};
const get=<T,>(path:string)=>api<T>("GET",path);
const post=<T,>(path:string,b:unknown)=>api<T>("POST",path,b);
export function EnterpriseSetup({info,close,done}:{info?:OrgInfo;close:()=>void;done:(id:string)=>void}) {
  const [step,move]=useState(0),[name,setName]=useState(info?.name??""),[about,setAbout]=useState("");
  const [groups,teams]=useState(""),[options,list]=useState<Choice[]>([]),[selected,pick]=useState<string[]>([]);
  const [docs,review]=useState<Draft[]>([]),[keys,copy]=useState(false),[busy,wait]=useState(false),[error,warn]=useState("");
  const [seq,version]=useState(0),[created,commit]=useState("");
  const chosen=options.filter(x=>selected.includes(choiceKey(x)));
  const names=[...new Set(groups.split(/[，,\n]/).map(x=>x.trim()).filter(Boolean))];
  const act=async(fn:()=>Promise<void>)=>{wait(true);warn("");try{await fn()}catch(e){warn(errorText(e))}finally{wait(false)}};
  async function load(){
    const [cfg,notes,tables,meetings,memory,chats]=await Promise.all([API.config(),get<{changes:{path:string;id:string;deleted:boolean}[]}>("/notes?since=0&limit=512"),
      get<{tables:{id:string;name:string}[];seq:number}>("/tables"),get<{meetings:{noteId:string;title:string}[]}>("/meetings"),
      get<{memories:{id:string;content:string}[]}>("/memory"),API.conversations()]);
    version(tables.seq);
    const c=cfg.config;
    list([
      ...(["providers","services","mcpServers"] as const).flatMap(coll=>c[coll].filter(x=>!x.managedBy && cfg.orgImportable?.includes(coll+":"+x.id)).map(x=>({
        kind:"service" as const,id:coll+":"+x.id,label:({providers:t("模型"),services:t("辅助服务"),mcpServers:"MCP"})[coll]+" · "+x.name}))),
      ...notes.changes.filter(n=>!n.deleted&&/\.md$/i.test(n.path)).map(n=>({kind:meetings.meetings.some(m=>m.noteId===n.id)?"meeting" as const:"note" as const,id:n.id,label:n.path})),
      ...tables.tables.map(x=>({kind:"table" as const,id:x.id,label:x.name})),
      ...memory.memories.map(x=>({kind:"memory" as const,id:x.id,label:x.content.slice(0,48),text:x.content})),
      ...chats.map(x=>({kind:"chat" as const,id:x.id,label:x.title||t("个人对话")})),
    ]);
  }
  async function preview(){
    const drafts:Draft[]=[];
    for(const x of chosen){
      if(x.kind==="service"||x.kind==="table") continue;
      const text=x.kind==="chat"?(await API.conversation(x.id)).messages.filter(m=>m.role==="assistant").map(m=>m.text).join("\n\n"):
        x.text??(await get<{content:string}>("/notes/file?id="+encodeURIComponent(x.id))).content;
      if(!text?.trim())throw Error(t("无法读取 {name}", { name: x.label }));
      drafts.push({title:x.label,text,kind:x.kind==="chat"?"note":x.kind});
    }
    review(drafts);move(2);
  }
  async function submit(){
    const id=created||info?.id||(await Orgs.create(name.trim())).org.id;
    const path="/o/"+id;
    if(!created){
      await post(path+"/initialize",{groups:names,about,docs,copyKeys:keys,services:chosen.filter(x=>x.kind==="service").map(x=>x.id)});
      commit(id);
    }
    const ids=chosen.filter(x=>x.kind==="table").map(x=>x.id);
    if(ids.length){
      const space=(await get<SpaceHome>(path+"/spaces")).spaces.find(x=>x.category==="common");
      if(!space)throw Error(t("找不到全员空间"));
      await post(path+"/spaces/"+space.id+"/copyTables",{ids,seq});
    }
    done(id);
  }
  const labels={service:t("服务"),note:t("文档"),meeting:t("会议"),memory:t("待审记忆"),chat:t("对话摘录"),table:t("表格")};
  return <Modal title={[t("建立企业组织"),t("选择个人资料"),t("确认发布范围")][step]} protect onClose={()=>{if(!busy)close()}} actions={<>
    {step>0&&!created&&<button className="btn" disabled={busy} onClick={()=>move(step-1)}>{t("上一步")}</button>}
    {created&&<button className="btn" onClick={()=>done(created)}>{t("稍后导入表格")}</button>}
    <button className="btn primary" disabled={busy||!name.trim()||names.length>50||names.some(n=>n.length>80)}
      onClick={()=>step===0?move(1):act(step===1?preview:submit)}>{busy?t("处理中…"):created?t("重试表格导入"):step===2?t("确认创建并发布"):t("下一步")}</button></>}>
    <div className="ent-form"><small>{t("步骤 {n} / 3 · 你将成为组织所有者", { n: step + 1 })}</small>
    {step===0&&<>
      <label>{t("企业名称")}<input autoFocus className="input" disabled={!!info} maxLength={80} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label>{t("企业简介")}<textarea className="input" maxLength={500} value={about} onChange={e=>setAbout(e.target.value)}/></label>
      <label>{t("部门与团队")}<textarea className="input" placeholder={t("每行一个，自动建立对应的部门空间")} value={groups} onChange={e=>teams(e.target.value)}/></label>
      <p className="hint">{t("每个组织最多 200 人。创建后可在管理中心配置准入、分享及管理员权限。")}</p></>}
    {step===1&&<>
      <p>{t("可跳过此步骤。只复制你勾选的资料，原件继续保留。对话只读取助理回答，下一步可删改。")}</p>
      <button className="btn" disabled={busy} onClick={()=>act(load)}>{t("查看我的可导入资料")}</button>
      {options.map(x=><label key={x.kind+x.id}><input type="checkbox" checked={selected.includes(choiceKey(x))} onChange={e=>pick(e.target.checked?[...selected,choiceKey(x)]:selected.filter(v=>v!==choiceKey(x)))}/> {labels[x.kind]} · {x.label}</label>)}
      {chosen.some(x=>x.kind==="service")&&<label><input type="checkbox" checked={keys} onChange={e=>copy(e.target.checked)}/> {t("同时复制已选服务的个人密钥，供组织使用并独立加密。自定义请求头不会复制。")}</label>}</>}
    {step===2&&<><strong>{t("{name} · 全员空间 + {n} 个部门空间", { name, n: names.length })}</strong>
      <p>{names.join(t("、"))}</p><p className="notice">{t("以下内容将对全部组织成员开放。表格将复制全部行列和公式，请核对敏感数据。记忆需批准后才用于问答。")}</p>
      {chosen.filter(x=>x.kind==="service"||x.kind==="table").map(x=><span key={choiceKey(x)}>{labels[x.kind]} · {x.label}{x.kind==="service"&&keys?t("（含密钥）"):""}</span>)}
      {docs.map((d,i)=><label key={i}>{d.title}<textarea className="input" rows={5} value={d.text} onChange={e=>review(docs.map((doc,j)=>i===j?{...doc,text:e.target.value}:doc))}/></label>)}</>}
    {error&&<p role="alert" className="error-text">{created?t("组织已创建，表格导入失败。"):""}{error}</p>}</div>
  </Modal>
}

export function IndexStatus({org,initial,readOnly}:{readOnly?:boolean;org:string;initial?:CenterReport["index"]}){
  const [status,setStatus]=useState(initial);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [revision,reload]=useState(0);
  const base="/o/"+org;
  useEffect(()=>{
    let active=true,timer:number;
    async function refresh(){
      let interval=30000;
      if(!document.hidden)try{
        const next=await get<CenterReport["index"]>(base+"/index-status");
        if(!active)return;
        setStatus(next);
        setError("");
        if(next.model && (next.running||next.pending))interval=2500;
      }catch(e){if(active)setError(errorText(e));}
      if(active)timer=window.setTimeout(refresh,interval);
    }
    const wake=()=>{if(!document.hidden)reload(n=>n+1);};
    document.addEventListener("visibilitychange",wake);
    if(revision || !initial)void refresh();
    else timer=window.setTimeout(refresh,initial.pending?2500:30000);
    return ()=>{active=false;clearTimeout(timer);document.removeEventListener("visibilitychange",wake);};
  },[base,revision,initial?.pending]);
  async function rebuild(retry:boolean){
    if(!retry&&!await askConfirm(t("在后台重新计算全部文档向量？原文会保留，重建期间仍可使用全文检索。")))return;
    setBusy(true);
    try{
      await post(base+"/reindex",{retry});
      reload(n=>n+1);
    }catch(e){setError(errorText(e));}
    finally{setBusy(false);}
  }
  if(!status)return <section className="ent-index" aria-label={t("知识索引")}>
    <h3>{t("知识索引")}</h3>
    {error ? <><p role="alert">{error}</p><button className="btn sm" onClick={()=>reload(n=>n+1)}>{t("刷新索引状态")}</button></> : <p role="status">{t("加载中…")}</p>}
  </section>;
  const {model,total,ready,pending,failed,updated,lexical}=status;
  const percent=total?Math.floor(100*ready/total):0;
  const state=!model?"未配置向量模型":!total?"暂无可索引文档":pending?"后台索引中":failed?"部分索引失败":"索引已就绪";
  return <section className="ent-index" aria-label={t("知识索引")}>
    <div className="ent-index-head">
      <h3>{t("知识索引")}</h3>
      <span role="status" className={failed?"has-errors":""}>{t(state)}</span>
      <button className="btn sm ghost" aria-label={t("刷新索引状态")} title={t("刷新索引状态")} onClick={()=>reload(n=>n+1)}><RefreshCw size={15}/></button>
    </div>
    <div className="ent-index-meter">
      <strong>{total&&model?percent+"%":"—"}</strong>
      <progress aria-label={t("索引覆盖率")} max={total||1} value={ready}/>
    </div>
    <div className="ent-index-counts">
      <span>{t("已索引")} <b>{ready} / {total}</b></span>
      <span>{t("待处理")} <b>{pending}</b></span>
      <span className={failed?"has-errors":""}>{t("失败")} <b>{failed}</b></span>
      {lexical>0&&<span>{t("仅全文检索")} <b>{lexical}</b></span>}
    </div>
    <div className="ent-index-foot">
      <small>{model||t("配置向量化服务后自动开始")} {model&&updated?" · "+t("最近更新")+" "+new Date(updated).toLocaleString():""}</small>
      {!readOnly&&failed>0&&<button className="btn sm" disabled={busy||!model} onClick={()=>rebuild(true)}>{t("重试失败项")}</button>}
      {!readOnly&&<button className="btn sm ghost" disabled={busy||!model||!total} onClick={()=>rebuild(false)}>{t("重建知识索引")}</button>}
    </div>
    {error&&<p role="alert">{error}</p>}
  </section>;
}


export function Center({info,readOnly}:{info:OrgInfo;readOnly?:boolean}) {
  const [days,period]=useState(7),[report,show]=useState<CenterReport>(),[limit,set]=useState(""),[failure,warn]=useState("");
  const path="/o/"+info.id+"/dashboard?days="+days;
  useEffect(()=>{let active=true;show(undefined);warn("");
    get<CenterReport>(path).then(r=>{if(active){show(r);set(String(r.quota))}}).catch(e=>{if(active)warn(errorText(e))});
    return ()=>{active=false}},[path]);
  if(!report)return <p>{failure||t("加载组织概览…")}</p>;
  const labels:Record<string,string>={markdown:"Markdown",attachment:t("附件"),table:t("表格")};
  return <div className="ent-center">
    <div className="section-head"><h2>{t("组织运行概览")}</h2><select className="select" aria-label={t("统计周期")} value={days} onChange={e=>period(Number(e.target.value))}>{[1,7,30,90,365].map(n=><option key={n} value={n}>{t("近 {n} 天",{n})}</option>)}</select></div>
    <div className="ent-metrics">{([["已用名额",info.memberCount+"/200"],["活跃操作人",report.active],["知识空间",report.rooms.length],["逾期任务",report.overdue],
      ["表格待审",report.pending],["讨论消息",report.comments],["分享记录",report.shares],["附件 MB",(report.files/1048576).toFixed(1)]] as const).map(([title,n])=><div key={title}><small>{t(title)}</small><strong>{n}</strong></div>)}</div>
    {report.index&&<IndexStatus readOnly={readOnly} key={info.id} org={info.id} initial={report.index}/>}
    {!readOnly && info.hasKnowledgeUsage && <KnowledgeUsage key={"usage-"+info.id} org={info.id}/>}
    <h3>{t("知识资产")}</h3><p className="hint">{report.kinds.map(x=>labels[String(x.kind)]+" "+x.n).join("　")}</p>
    {report.rooms.map(s=><Link className="ent-room" key={String(s.id)} href={"/spaces?org="+info.id+"&space="+s.id}><b>{String(s.name)}</b><small>{t("{n} 项 · 近期更新 {m} 项",{n:Number(s.items),m:Number(s.changed)})}　›</small></Link>)}
    <h3>{t("团队助理 · 服务健康")}</h3>
    {report.health.map(m=><p key={String(m.model)}>{String(m.model)}　{t("{n} 次请求 · {f} 次失败 · 平均 {ms} ms",{n:Number(m.attempts),f:Number(m.failed),ms:Number(m.ms)})}</p>)}
    {!report.health.length&&<p className="hint">{t("暂无监测数据")}</p>}
    {readOnly?<p>{t("本月已用 {n} 次 · 上限 {limit}",{n:report.used,limit:report.quota||t("不限")})}</p>:<>
    <label>{t("本月调用上限 · 已用 {n} 次",{n:report.used})} <input className="input" type="number" min="0" placeholder={t("0 表示不限")} value={limit} onChange={e=>set(e.target.value)}/></label>
    <p className="hint">{t("按 UTC 自然月恢复，0 表示不限。仅统计启用监控后的团队助理请求，包含失败尝试。不会清空历史用量。")}</p>
    <button className="btn" disabled={!limit||Number(limit)===report.quota} onClick={()=>api<typeof report>("PUT",path,{limit:Number(limit)}).then(show).catch(e=>warn(errorText(e)))}>{t("更新额度")}</button></>}
    {!readOnly&&<OriginStatus/>}
    {failure&&<p role="alert">{failure}</p>}
  </div>;
}

export function LibraryFolder({name,path,storage,children,initial=false,folderKey,overview,action}:{
  name:string;path?:string;storage?:"本机"|"网络";children:React.ReactNode;initial?:boolean;folderKey:string;overview?:string;action?:React.ReactNode
}){
  const [expanded,set]=useLibraryFolder(folderKey,initial);
  const heading=<>
    <button data-tree-key={folderKey} className={"tree-row dir"+(expanded?" open":"")} title={path??name} aria-expanded={expanded}
      onClick={()=>set(!expanded)}>
      <ChevronRight size={13} className="chev"/>
      <span className="folder-source" title={storage&&t(storage)}>{expanded?<FolderOpen className="folder-ico" size={15}/>:<Folder className="folder-ico" size={15}/>}
        {storage&&(storage==="网络"?<Cloud aria-label={t(storage)}/>:<HardDrive aria-label={t(storage)}/>)}
      </span>
      <span className="name">{name}</span>
    </button>
    {action}
    {overview&&<Link className="folder-overview" href={overview} aria-label={name+" · "+t("空间概览")} title={t("空间概览")}><ArrowUpRight size={15}/></Link>}
  </>;
  return <div className={"library-folder"+(overview||action?" with-overview":"")}>
    {heading}
    {expanded&&<div className="library-children">{children}</div>}
  </div>;
}
export const isResource=(title:string)=>/^(模板|技能)\//.test(title);
const itemName = (item:Item) => (item.filename ?? item.title).split("/").at(-1)!;
const compareFiles = (a:Item,b:Item) => compareNames(itemName(a),itemName(b)) || compareNames(a.id,b.id);

type FolderItemsProps = {
  subspaces?: {name:string; node:React.ReactNode}[];
  items:Item[];
  folderKey:string;
  render:(label:string, item:Item)=>React.ReactNode;
  action?:(folder:string)=>React.ReactNode;
  prefix?:string;
  reveal?:boolean;
  activeId?:string;
};

// The sidebar and the content pane use identical keys, including the space.
// Showing search matches never changes the user's folder preferences.
function DocumentFiles({doc,files,folderKey,activeId,render,children}: Pick<FolderItemsProps,"folderKey"|"activeId"|"render"> & {
  doc:Item; files:Item[]; children:React.ReactNode;
}) {
  const [open,setOpen] = useLibraryFolder(folderKey+"/attachments/"+doc.id);
  const selected = files.some(file => file.id === activeId);
  useEffect(() => { if (selected && !open) setOpen(true); }, [selected,activeId]);
  return <>
    <div className="document-file-row">
      <button className="attachment-toggle" aria-expanded={open} aria-label={t("附件")+" · "+doc.title}
        onClick={()=>setOpen(!open)}><ChevronRight size={13}/></button>
      {children}
    </div>
    {open && <div className="library-children document-files">
      {files.map(file=><div key={file.id} title={file.title}>{render(file.title.split("/").at(-1)!,file)}</div>)}
    </div>}
  </>;
}

export function FolderItems(props:FolderItemsProps) {
  const {items,render,folderKey,activeId,reveal} = props;
  // Associate before splitting paths so old root uploads can belong to nested documents.
  if (reveal) return <FolderLevel {...props}/>;
  const files = new Map(items.filter(i=>i.kind==="file").map(i=>[i.id,i]));
  // The upload refreshes the tree before the editor autosaves its link.
  // Keep owned files under their document throughout that interval and on undo.
  const childIds = (doc: Item) => [...new Set([...(doc.ownedAttachmentIds ?? []), ...(doc.attachmentIds ?? [])])];
  const linked = new Set(items.flatMap(childIds));
  const withFiles: FolderItemsProps["render"] = (label,doc) => {
    const children = childIds(doc).map(id=>files.get(id)).filter(f=>!!f).sort(compareFiles);
    const row = render(label,doc);
    return children?.length ? <DocumentFiles {...{doc,folderKey,activeId,render}} files={children}>{row}</DocumentFiles> : row;
  };
  return <FolderLevel {...props} items={items.filter(i=>!linked.has(i.id))} render={withFiles}/>;
}

function FolderLevel({items,folderKey,render,action,prefix="",reveal,activeId,subspaces=[]}:FolderItemsProps){
  const [limit, more]=useState(100);
  const readmes:Item[]=[];
  const files:Item[]=[];
  const groups=new Map<string,Item[]>();
  for(const item of items){
    const slash=item.title.indexOf("/",prefix.length);
    if(slash<0){
      (isReadme(itemName(item)) ? readmes : files).push(item);
      continue;
    }
    const path=item.title.slice(0,slash);
    const children=groups.get(path)??[];
    children.push(item);
    groups.set(path,children);
  }
  files.sort(compareFiles);
  const visible = files.slice(0,limit);
  if (activeId && files.length > limit) {
    const active = files.findIndex(item=>item.id===activeId);
    if (active >= limit) visible.push(files[active]);
  }
  const folders = [...groups].map(([path,entries])=>{
    const next=path+"/";
    const nested=<FolderLevel {...{folderKey,render,action,reveal,activeId}} items={entries} prefix={next}/>;
    const name=path.slice(prefix.length);
    const node = reveal ? <div key={path}><strong className="tree-row"><FolderOpen size={15}/>{name}</strong><div className="library-children">{nested}</div></div> :
      <LibraryFolder key={path} folderKey={folderKey+"/dir/"+next} name={name} path={path} action={action?.(path)}>{nested}</LibraryFolder>;
    return {name,node};
  });
  const row = (item:Item) => <div key={item.id}>{render(itemName(item),item)}</div>;
  return <>
    {readmes.sort(compareFiles).map(row)}
    {[...subspaces,...folders].sort((a,b)=>compareNames(a.name,b.name)).map(f=>f.node)}
    {visible.map(row)}
    {files.length>visible.length&&<button className="btn ghost sm" onClick={()=>more(limit+100)}>{t("显示更多（剩余 {n} 项）",{n:files.length-visible.length})}</button>}
  </>;
}

const sections={common:"全员空间",department:"部门空间"};
// The embedded document browser changes files in place, without changing the URL.
export const LocatedDocument = createContext<string | undefined>(undefined);

const visibleRoomItems=(page?:Page)=>page ? page.items.filter(x=>!x.deleted&&!isResource(x.title)).sort(directoryOrder) : [];

export function RoomTree({s,rooms,org,open,tab}:{tab:LibraryTab;s:Space;rooms:Space[];org:string;open?:(id:string,item?:string)=>void}){
  const base="/o/"+org+"/spaces/"+s.id;
  const [items,list]=useState<Item[]>([]);
  const [loading,setLoading]=useState(false);
  const [error,warn]=useState("");
  const children=rooms.filter(r=>r.parent===s.id&&!r.archived).map(room=>({
    name:room.name, node:<RoomTree key={"space/"+room.id} {...{rooms,org,open,tab}} s={room}/>
  }));
  const href="/spaces?org="+org+"&space="+s.id;
  const query=new URLSearchParams(useSearch());
  const current=query.get("space")===s.id;
  const located = useContext(LocatedDocument);
  const activeId = located ?? (current ? query.get("item") ?? undefined : undefined);
  const folderKey="space/"+org+"/"+s.id;
  const initiallyOpen=current && (org!==KNOWLEDGE_ID || !!activeId || tab!=="files" || query.get("tab")==="directory");
  const [expanded]=useLibraryFolder(folderKey,initiallyOpen);
  useEffect(()=>{
    if(!expanded){list([]);setLoading(false);warn("");return;}
    const scope={role:s.role,version:s.version};
    let controller:AbortController|undefined;
    // Keep cursor cache for fast server-side since= validation without flashing unverified titles.
    let previous:Page|undefined=cachedFolder(base,scope);
    const accept=(page:Page)=>{
      previous=page;
      rememberFolder(base,page);
      list(visibleRoomItems(page));
      setLoading(false);
      warn("");
    };
    list([]);setLoading(true);warn("");
    const sync=(event:Event)=>{
      const detail=(event as CustomEvent<{base:string;page:Page}>).detail;
      if(detail.base!==base)return;
      controller?.abort();
      accept(detail.page);
    };
    const load=async()=>{
      if(document.hidden)return;
      controller?.abort();
      const c=controller=new AbortController();
      try{
        const page=await readFolder(base,c.signal,previous,false,partial=>{
          if(!c.signal.aborted){list(visibleRoomItems(partial));setLoading(false);}
        },scope);
        if(!c.signal.aborted)accept(page);
      }catch(e){
        if(c.signal.aborted)return;
        previous=undefined;list([]);setLoading(false);warn(errorText(e));
      }
    };
    void load();
    const poll=window.setInterval(load,60000+Math.random()*10000);
    window.addEventListener("folder-items",sync);
    document.addEventListener("visibilitychange",load);
    return ()=>{controller?.abort();clearInterval(poll);window.removeEventListener("folder-items",sync);document.removeEventListener("visibilitychange",load)};
  },[base,expanded,s.role,s.version]);
  const link=(name:string,item?:Item)=>{
    const Icon=item?.directory==="departments"?Building2:item?.directory==="people"?Users:item?.kind==="table"?Table2:item?.kind==="file"?Paperclip:FileText;
    const icon=<><span className="chev-space"/><NoteIcon icon={item?.icon} fallback={Icon} size={15}/><span className="name">{name}</span></>;
    const active = !!item && activeId === item.id;
    const cls="tree-row"+(active?" active":"");
    return open?<button data-tree-key={item?.id} className={cls} onClick={()=>open(s.id,item?.id)}>{icon}</button>:
      <Link data-tree-key={item?.id} className={cls} title={item?.title??name} aria-current={active?"page":undefined} href={href+(item?"&item="+item.id:"")}>{icon}</Link>;
  };
  function tags(){
    const groups=new Map<string,Item[]>();
    for(const item of items)for(const tag of new Set(item.tags??[])){
      if(!groups.has(tag))groups.set(tag,[]);
      groups.get(tag)!.push(item);
    }
    return groups.size?[...groups].sort(([a],[b])=>a.localeCompare(b)).map(([tag,docs])=>
      <TagFolder key={tag} id={folderKey+"/tag/"+tag} name={tag} count={docs.length}>
        {docs.sort(compareFiles).map(doc=><div key={doc.id}>{link(doc.filename??doc.title,doc)}</div>)}
      </TagFolder>):null;
  }
  const coldLoading = loading && !items.length;
  return <LibraryFolder folderKey={folderKey} action={open?<button className="folder-overview" aria-label={s.name+" · "+t("空间概览")} onClick={()=>open(s.id)}><ArrowUpRight size={15}/></button>:undefined} overview={open?undefined:href} name={s.name} storage="网络" initial={initiallyOpen}>
    {coldLoading && !error ? <div className="side-empty" role="status">{t("正在加载…")}</div> : <>
      {tab==="files" && link("README.md",items.find(x=>x.home))}
      {tab!=="tags" && items.filter(x=>x.directory && (x.kind==="table")===(tab==="tables"))
        .map(x=><div key={x.id}>{link(x.filename??x.title,x)}</div>)}
      {(tab==="tags" || error) && children.sort((a,b)=>compareNames(a.name,b.name)).map(c=>c.node)}
      {error || (tab==="tags"?tags():<FolderItems subspaces={children} activeId={activeId} items={items.filter(x=>!x.home&&!x.directory&&(x.kind==="table")===(tab==="tables"))} folderKey={folderKey} render={link}/>)}
      {!error && !children.length && tab!=="files" && !items.some(x=>tab==="tags"?x.tags?.length:x.kind==="table") &&
        <div className="side-empty">{tab==="tags"?t("暂无标签"):t("还没有表格")}</div>}
    </>}
  </LibraryFolder>
}
export function TagFolder({id,name,count,children}:{id:string;name:string;count:number;children:React.ReactNode}){
  const [expanded,set]=useLibraryFolder(id);
  return <div className="library-folder">
    <button className="tree-row dir" aria-expanded={expanded} onClick={()=>set(!expanded)}>
      <ChevronRight size={13} className="chev"/><Hash size={15}/><span className="name">{name}</span><small>{count}</small>
    </button>
    {expanded&&<div className="library-children">{children}</div>}
  </div>
}
export function CompanyTree({org,rooms,open,tab="files"}:{tab?:LibraryTab;org:string;rooms:Space[];open?:(id:string,item?:string)=>void}){
  const visible=rooms.filter(s=>!s.archived).sort((a,b)=>compareNames(a.name,b.name));
  return <div className="ent-tree">{tab==="files"&&<TeamPins org={org} open={open}/>} {Object.entries(sections).map(([key,label])=>{
    const roots=visible.filter(s=>(s.category??"department")===key&&!visible.some(p=>p.id===s.parent));
    return roots.length?<div key={key}>{key!=="common"&&<small>{t(label)}</small>}{roots.map(s=><RoomTree key={s.id} s={s} rooms={visible} org={org} open={open} tab={tab}/>)}</div>:null;
  })}</div>
}
// Refresh both memberships and space lists when returning to the app.
function useDirectory<T>(read: ((signal: AbortSignal) => Promise<T>) | null, version?: number) {
  const [data, setData] = useState<{read: typeof read; value: T | null}>();
  const [location] = useLocation();
  useEffect(() => {
    let controller: AbortController | undefined;
    function reload() {
      if (!read || document.hidden) return;
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      read(signal).then(result => {
        if (!signal.aborted) setData({read, value:result});
      }).catch(() => { if (!signal.aborted) setData({read, value:null}); });
    }
    reload();
    document.addEventListener("visibilitychange", reload);
    return () => { controller?.abort(); document.removeEventListener("visibilitychange", reload); };
  }, [location, read, version]);
  return data?.read === read ? data.value : undefined;
}

export function useLibraryMemberships(version: number) {
  return useDirectory(Orgs.mine, version);
}

// One authorized directory for the sidebar, desktop overview and compact home.
const Rooms = createContext<SpaceHome | null | undefined>(undefined);
export function LibraryDirectory({mine, children}: {mine: MyOrgs | null | undefined; children: React.ReactNode}) {
  const selection = useSelectionFor(mine);
  const notes = useSidebar(s => s.mode === "notes");
  const org = selection.org?.id;
  const read = useCallback((signal: AbortSignal) =>
    api<SpaceHome>("GET", "/o/" + org + "/spaces", undefined, {signal}), [org]);
  const home = useDirectory(notes && org ? read : null);
  return <LibrarySelection.Provider value={selection}>
    <Rooms.Provider value={home}>{children}</Rooms.Provider>
  </LibrarySelection.Provider>;
}

export function CompanyRooms({org, tab, overview}: {org: string; tab: LibraryTab; overview?: boolean}) {
  const home = useContext(Rooms);
  if (home === undefined) return <p className="hint">{t("正在加载…")}</p>;
  if (!home) return <p className="hint">{t("无法加载组织目录")}</p>;
  if (!home.spaces.some(s => !s.archived)) return <p className="hint">{t("暂无可访问的空间")}</p>;
  if (overview) return <div className="library-spaces">
    <h2>{t("企业知识库")}</h2>
    {home.spaces.filter(s => !s.archived).map(s =>
      <Link key={s.id} href={"/spaces?org="+org+"&space="+s.id}>
        <Folder size={17}/><span>{s.name}</span><ChevronRight size={15}/>
      </Link>)}
  </div>;
  return <CompanyTree org={org} rooms={home.spaces} tab={tab}/>;
}
