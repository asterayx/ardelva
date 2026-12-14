import { AnswerReader } from "./AnswerReader";
import { AnswerBlocks,type AnswerPreview } from "../lib/answerBlocks";
import { ComposerInput, ComposerSend } from "./ComposerInput";
import { Markdown, MarkdownHost } from "../markdown/Markdown";
import { KnowledgeShortcuts } from "./notes/KnowledgeShortcuts";
import { useLibraryFolder, type LibraryTab } from "../lib/libraryNavigation";
import { t } from "../lib/i18n";
import {readFolder,type Page} from "../lib/networkFolder";
import { useEffect, useRef, useState } from "react";
import { RefreshCw, LockKeyhole, BookOpen, ChevronDown, ArrowUpRight,Cloud,HardDrive,Hash,Building2,Users, ChevronRight, FileText, Folder, FolderOpen, Paperclip, Table2 } from "lucide-react";
import { Link, useLocation, useSearch } from "wouter";
import { api, API, ndjson } from "../lib/api";
import { Orgs, type OrgInfo } from "../lib/orgs";
import { Modal, errorText } from "./common";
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
      ...(["providers","services","mcpServers"] as const).flatMap(coll=>c[coll].filter(x=>!x.managedBy).map(x=>({
        kind:"service" as const,id:coll+":"+x.id,label:({providers:"模型",services:"辅助服务",mcpServers:"MCP"})[coll]+" · "+x.name}))),
      ...notes.changes.filter(n=>!n.deleted&&/\.md$/i.test(n.path)).map(n=>({kind:meetings.meetings.some(m=>m.noteId===n.id)?"meeting" as const:"note" as const,id:n.id,label:n.path})),
      ...tables.tables.map(x=>({kind:"table" as const,id:x.id,label:x.name})),
      ...memory.memories.map(x=>({kind:"memory" as const,id:x.id,label:x.content.slice(0,48),text:x.content})),
      ...chats.map(x=>({kind:"chat" as const,id:x.id,label:x.title||"个人对话"})),
    ]);
  }
  async function preview(){
    const drafts:Draft[]=[];
    for(const x of chosen){
      if(x.kind==="service"||x.kind==="table") continue;
      const text=x.kind==="chat"?(await API.conversation(x.id)).messages.filter(m=>m.role==="assistant").map(m=>m.text).join("\n\n"):
        x.text??(await get<{content:string}>("/notes/file?id="+encodeURIComponent(x.id))).content;
      if(!text?.trim())throw Error("无法读取 "+x.label);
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
      if(!space)throw Error("找不到全员空间");
      await post(path+"/spaces/"+space.id+"/copyTables",{ids,seq});
    }
    done(id);
  }
  const labels={service:"服务",note:"文档",meeting:"会议",memory:"待审记忆",chat:"对话摘录",table:"表格"};
  return <Modal title={["建立企业组织","选择个人资料","确认发布范围"][step]} protect onClose={()=>{if(!busy)close()}} actions={<>
    {step>0&&!created&&<button className="btn" disabled={busy} onClick={()=>move(step-1)}>上一步</button>}
    {created&&<button className="btn" onClick={()=>done(created)}>稍后导入表格</button>}
    <button className="btn primary" disabled={busy||!name.trim()||names.length>50||names.some(n=>n.length>80)}
      onClick={()=>step===0?move(1):act(step===1?preview:submit)}>{busy?"处理中…":created?"重试表格导入":step===2?"确认创建并发布":"下一步"}</button></>}>
    <div className="ent-form"><small>步骤 {step+1} / 3　·　你将成为组织所有者</small>
    {step===0&&<>
      <label>企业名称<input autoFocus className="input" disabled={!!info} maxLength={80} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label>企业简介<textarea className="input" maxLength={500} value={about} onChange={e=>setAbout(e.target.value)}/></label>
      <label>部门与团队<textarea className="input" placeholder="每行一个，自动建立对应的部门空间" value={groups} onChange={e=>teams(e.target.value)}/></label>
      <p className="hint">每个组织最多 200 人。创建后可在管理中心配置准入、分享及管理员权限。</p></>}
    {step===1&&<>
      <p>可跳过此步骤。只复制你勾选的资料，原件继续保留。对话只读取助理回答，下一步可删改。</p>
      <button className="btn" disabled={busy} onClick={()=>act(load)}>查看我的可导入资料</button>
      {options.map(x=><label key={x.kind+x.id}><input type="checkbox" checked={selected.includes(choiceKey(x))} onChange={e=>pick(e.target.checked?[...selected,choiceKey(x)]:selected.filter(v=>v!==choiceKey(x)))}/> {labels[x.kind]} · {x.label}</label>)}
      {chosen.some(x=>x.kind==="service")&&<label><input type="checkbox" checked={keys} onChange={e=>copy(e.target.checked)}/> 同时复制已选服务的个人密钥，供组织使用并独立加密。自定义请求头不会复制。</label>}</>}
    {step===2&&<><strong>{name} · 全员空间 + {names.length} 个部门空间</strong>
      <p>{names.join("、")}</p><p className="notice">以下内容将对全部组织成员开放。表格将复制全部行列和公式，请核对敏感数据。记忆需批准后才用于问答。</p>
      {chosen.filter(x=>x.kind==="service"||x.kind==="table").map(x=><span key={choiceKey(x)}>{labels[x.kind]} · {x.label}{x.kind==="service"&&keys?"（含密钥）":""}</span>)}
      {docs.map((d,i)=><label key={i}>{d.title}<textarea className="input" rows={5} value={d.text} onChange={e=>review(docs.map((doc,j)=>i===j?{...doc,text:e.target.value}:doc))}/></label>)}</>}
    {error&&<p role="alert" className="error-text">{created?"组织已创建，表格导入失败。":""}{error}</p>}</div>
  </Modal>
}

function IndexStatus({org,initial,readOnly}:{readOnly?:boolean;org:string;initial:CenterReport["index"]}){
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
    if(revision)void refresh();
    else timer=window.setTimeout(refresh,initial.pending?2500:30000);
    return ()=>{active=false;clearTimeout(timer);document.removeEventListener("visibilitychange",wake);};
  },[base,revision,initial.pending]);
  async function rebuild(retry:boolean){
    if(!retry&&!confirm(t("在后台重新计算全部文档向量？原文会保留，重建期间仍可使用全文检索。")))return;
    setBusy(true);
    try{
      await post(base+"/reindex",{retry});
      reload(n=>n+1);
    }catch(e){setError(errorText(e));}
    finally{setBusy(false);}
  }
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
  if(!report)return <p>{failure||"加载组织概览…"}</p>;
  const labels:Record<string,string>={markdown:"Markdown",attachment:"附件",table:"表格"};
  return <div className="ent-center">
    <div className="section-head"><h2>组织运行概览</h2><select className="select" aria-label="统计周期" value={days} onChange={e=>period(Number(e.target.value))}>{[1,7,30,90,365].map(n=><option key={n} value={n}>近 {n} 天</option>)}</select></div>
    <div className="ent-metrics">{[["已用名额",info.memberCount+"/200"],["活跃操作人",report.active],["知识空间",report.rooms.length],["逾期任务",report.overdue],
      ["表格待审",report.pending],["讨论消息",report.comments],["分享记录",report.shares],["附件 MB",(report.files/1048576).toFixed(1)]].map(([title,n])=><div key={title}><small>{title}</small><strong>{n}</strong></div>)}</div>
    {report.index&&<IndexStatus readOnly={readOnly} key={info.id} org={info.id} initial={report.index}/>}
    <h3>知识资产</h3><p className="hint">{report.kinds.map(x=>labels[String(x.kind)]+" "+x.n).join("　")}</p>
    {report.rooms.map(s=><Link className="ent-room" key={String(s.id)} href={"/spaces?org="+info.id+"&space="+s.id}><b>{String(s.name)}</b><small>{Number(s.items)} 项 · 近期更新 {Number(s.changed)} 项　›</small></Link>)}
    <h3>团队助理 · 服务健康</h3>
    {report.health.map(m=><p key={String(m.model)}>{String(m.model)}　{Number(m.attempts)} 次请求 · {Number(m.failed)} 次失败 · 平均 {Number(m.ms)} ms</p>)}
    {!report.health.length&&<p className="hint">暂无监测数据</p>}
    {readOnly?<p>本月已用 {report.used} 次 · 上限 {report.quota||"不限"}</p>:<>
    <label>本月调用上限 · 已用 {report.used} 次 <input className="input" type="number" min="0" placeholder="0 表示不限" value={limit} onChange={e=>set(e.target.value)}/></label>
    <p className="hint">按 UTC 自然月恢复，0 表示不限。仅统计启用监控后的团队助理请求，包含失败尝试。不会清空历史用量。</p>
    <button className="btn" disabled={!limit||Number(limit)===report.quota} onClick={()=>api<typeof report>("PUT",path,{limit:Number(limit)}).then(show).catch(e=>warn(errorText(e)))}>更新额度</button></>}
    {failure&&<p role="alert">{failure}</p>}
  </div>;
}

export function LibraryFolder({name,storage,children,initial=false,folderKey,overview,action}:{
  name:string;storage?:"本机"|"网络";children:React.ReactNode;initial?:boolean;folderKey:string;overview?:string;action?:React.ReactNode
}){
  const [expanded,set]=useLibraryFolder(folderKey,initial);
  return <div className={"library-folder"+(overview||action?" with-overview":"")}>
    <button className={"tree-row dir"+(expanded?" open":"")} aria-expanded={expanded}
      onClick={()=>set(!expanded)}>
      <ChevronRight size={13} className="chev"/>
      <span className="folder-source" title={storage&&t(storage)}>{expanded?<FolderOpen className="folder-ico" size={15}/>:<Folder className="folder-ico" size={15}/>}
        {storage&&(storage==="网络"?<Cloud aria-label={t(storage)}/>:<HardDrive aria-label={t(storage)}/>)}
      </span>
      <span className="name">{name}</span>
    </button>
    {action}
    {overview&&<Link className="folder-overview" href={overview} aria-label={name+" · "+t("空间概览")} title={t("空间概览")}><ArrowUpRight size={15}/></Link>}
    {expanded&&<div className="library-children">{children}</div>}
  </div>;
}
export const isResource=(title:string)=>/^(模板|技能)\//.test(title);
type FolderItemsProps = {
  items:Item[];
  folderKey:string;
  render:(label:string, item:Item)=>React.ReactNode;
  action?:(folder:string)=>React.ReactNode;
  prefix?:string;
  reveal?:boolean;
};

// The sidebar and the content pane use identical keys, including the space.
// Showing search matches never changes the user's folder preferences.
export function FolderItems({items,folderKey,render,action,prefix="",reveal}:FolderItemsProps){
  const [limit, more]=useState(100);
  const files:Item[]=[];
  const groups=new Map<string,Item[]>();
  for(const item of items){
    const slash=item.title.indexOf("/",prefix.length);
    if(slash<0){files.push(item);continue}
    const path=item.title.slice(0,slash);
    const children=groups.get(path)??[];
    children.push(item);
    groups.set(path,children);
  }
  return <>
    {[...groups.keys()].sort((a,b)=>a.localeCompare(b,"zh")).map(path=>{
      const next=path+"/";
      const nested=<FolderItems {...{folderKey,render,action,reveal}} items={groups.get(path)!} prefix={next}/>;
      const name=path.slice(prefix.length);
      return reveal?<div key={path}><strong className="tree-row"><FolderOpen size={15}/>{name}</strong><div className="library-children">{nested}</div></div>:
        <LibraryFolder key={path} folderKey={folderKey+"/dir/"+next} name={name} action={action?.(path)}>{nested}</LibraryFolder>;
    })}
    {files.slice(0,limit).map(item=><div key={item.id}>{render((item.filename??item.title).slice(prefix.length),item)}</div>)}
    {files.length>limit&&<button className="btn ghost sm" onClick={()=>more(limit+100)}>{t("显示更多（剩余 {n} 项）",{n:files.length-limit})}</button>}
  </>;
}

const sections={common:"全员空间",department:"部门空间"};
export function RoomTree({s,rooms,org,open,tab}:{tab:LibraryTab;s:Space;rooms:Space[];org:string;open?:(id:string,item?:string)=>void}){
  const [items,list]=useState<Item[]>([]),[error,warn]=useState("");
  const children=rooms.filter(r=>r.parent===s.id&&!r.archived);
  const href="/spaces?org="+org+"&space="+s.id;
  const query=new URLSearchParams(useSearch());
  const current=query.get("space")===s.id;
  const folderKey="space/"+org+"/"+s.id;
  const [expanded]=useLibraryFolder(folderKey,current);
  const base="/o/"+org+"/spaces/"+s.id;
  useEffect(()=>{
    if(!expanded){list([]);warn("");return;}
    let controller:AbortController|undefined;
    let previous:Page|undefined;
    const accept=(page:Page)=>{
      previous=page;
      list(page.items.filter(x=>!x.deleted&&!isResource(x.title)).sort(directoryOrder));
      warn("");
    };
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
        const page=await readFolder(base,c.signal,previous);
        if(!c.signal.aborted)accept(page);
      }catch(e){
        if(c.signal.aborted)return;
        previous=undefined;list([]);warn(errorText(e));
      }
    };
    void load();
    const poll=window.setInterval(load,60000+Math.random()*10000);
    window.addEventListener("folder-items",sync);
    document.addEventListener("visibilitychange",load);
    return ()=>{controller?.abort();clearInterval(poll);window.removeEventListener("folder-items",sync);document.removeEventListener("visibilitychange",load)};
  },[base,expanded]);
  const link=(name:string,item?:Item)=>{
    const Icon=item?.directory==="departments"?Building2:item?.directory==="people"?Users:item?.kind==="table"?Table2:item?.kind==="file"?Paperclip:FileText;
    const icon=<><span className="chev-space"/><Icon size={15}/><span className="name">{name}</span></>;
    const active=query.get("space")===s.id&&(query.get("item")||undefined)===item?.id;
    const cls="tree-row"+(active?" active":"");
    return open?<button className={cls} onClick={()=>open(s.id,item?.id)}>{icon}</button>:
      <Link className={cls} href={href+(item?"&item="+item.id:"")}>{icon}</Link>;
  };
  function tags(){
    const groups=new Map<string,Item[]>();
    for(const item of items)for(const tag of new Set(item.tags??[])){
      if(!groups.has(tag))groups.set(tag,[]);
      groups.get(tag)!.push(item);
    }
    return groups.size?[...groups].sort(([a],[b])=>a.localeCompare(b)).map(([tag,docs])=>
      <TagFolder key={tag} id={folderKey+"/tag/"+tag} name={tag} count={docs.length}>
        {docs.map(doc=><div key={doc.id}>{link(doc.filename??doc.title,doc)}</div>)}
      </TagFolder>):null;
  }
  return <LibraryFolder folderKey={folderKey} action={open?<button className="folder-overview" aria-label={s.name+" · "+t("空间概览")} onClick={()=>open(s.id)}><ArrowUpRight size={15}/></button>:undefined} overview={open?undefined:href} name={s.name} storage="网络" initial={current}>
    {tab==="files" && link("README.md",items.find(x=>x.home))}
    {tab!=="tags" && items.filter(x=>x.directory && (x.kind==="table")===(tab==="tables"))
      .map(x=><div key={x.id}>{link(x.filename??x.title,x)}</div>)}
    {children.map(x=><RoomTree key={x.id} {...{rooms,org,open,tab}} s={x}/>)}
    {error || (tab==="tags"?tags():<FolderItems items={items.filter(x=>!x.home&&!x.directory&&(x.kind==="table")===(tab==="tables"))} folderKey={folderKey} render={link}/>)}
    {!error && !children.length && tab!=="files" && !items.some(x=>tab==="tags"?x.tags?.length:x.kind==="table") &&
      <div className="side-empty">{tab==="tags"?t("暂无标签"):t("还没有表格")}</div>}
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
  const visible=rooms.filter(s=>!s.archived);
  return <div className="ent-tree">{Object.entries(sections).map(([key,label])=>{
    const roots=visible.filter(s=>(s.category??"department")===key&&!visible.some(p=>p.id===s.parent));
    return roots.length?<div key={key}>{key!=="common"&&<small>{label}</small>}{roots.map(s=><RoomTree key={s.id} s={s} rooms={visible} org={org} open={open} tab={tab}/>)}</div>:null;
  })}</div>
}
export function CompanyNav({tab}:{tab:LibraryTab}){
  const [state,show]=useState<{org:string;rooms:Space[]}>();
  const [location]=useLocation();
  useEffect(()=>{
    const c=new AbortController();
    async function load(){
      const d=await Orgs.mine(c.signal);
      const o=d.orgs[0];
      if(c.signal.aborted)return;
      if(d.spacesEnabled===false||(!o&&!d.invites.length)){show(undefined);return}
      if(!d.single||!o){show({org:"",rooms:[]});return}
      const rooms=(await api<SpaceHome>("GET","/o/"+o.id+"/spaces",undefined,{signal:c.signal})).spaces;
      if(!c.signal.aborted)show({org:o.id,rooms});
    }
    const reload=()=>{if(!document.hidden)load().catch(()=>{if(!c.signal.aborted)show(undefined)})};
    reload(); document.addEventListener("visibilitychange",reload);
    return ()=>{c.abort();document.removeEventListener("visibilitychange",reload)};
  },[location]);
  if(!state)return null;
  return <nav className="ent-nav">
    <LibraryFolder name={t("企业知识库")} folderKey={"org/"+state.org} storage="网络" initial overview={state.org?"/spaces?org="+state.org:"/spaces"}>
    {state.org&&<KnowledgeShortcuts org={state.org}/>}
    <CompanyTree key={state.org} {...state} tab={tab}/>
    </LibraryFolder>
  </nav>
}

type Answer={previous?:string;answer:string;methods:string[];partial:boolean;sources:{space:string;id:string;room:string;title:string;rev:number}[]};
export function KnowledgeAsk({base,room,rooms,open}:{base:string;room:Space;rooms:Space[];open:(id:string,item?:string)=>void}){
  const [scope,set]=useState("common"),[chosen,pick]=useState([room.id]),[question,edit]=useState("");
  const [result,show]=useState<Answer>(),[status,say]=useState(""),[busy,wait]=useState(false);
  const [publishing,share]=useState(false);
  const [partial,preview]=useState<AnswerPreview>();
  const [generating,setGenerating]=useState(false);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>{active.current?.abort();active.current=null;},[]);
  const available = rooms.filter(s => !s.archived);
  const selected = available.filter(s => chosen.includes(s.id)).map(s => s.id);
  const canSend = !busy && !!question.trim() && (scope !== "custom" || !!selected.length);
  const [turns,remember]=useState<{question:string;answer:string;previous?:string}[]>([]);
  function resetAnswer() {
    remember([]);
    show(undefined);
    say("");
  }
  async function send() {
    if (!canSend||active.current) return;
    const job=active.current=new AbortController();
    setGenerating(false);
    const draft=new AnswerBlocks();
    let frame=0, meta:Omit<Answer,"answer">|undefined;
    wait(true);
    show(undefined);
    say("");
    try {
      const answer=await ndjson(base+"/"+room.id+"/knowledge/"+room.id, {
        text: question.trim(), scope, rooms: scope === "custom" ? selected : [], previous:turns.at(-1)?.previous,
      },{
        signal:job.signal,
        onPhase:()=>{if(!job.signal.aborted)setGenerating(true);},
        onMeta:data=>{meta=data as Omit<Answer,"answer">;},
        onDelta:delta=>{
          if(job.signal.aborted)return;
          draft.push(delta);
          if(!frame)frame=requestAnimationFrame(()=>{frame=0;if(!job.signal.aborted)preview(draft.snapshot());});
        },
      });
      job.signal.throwIfAborted();
      if(!meta||!Array.isArray(meta.sources)||!Array.isArray(meta.methods)||!answer.trim())
        throw Error(t("和服务器的连接中断了"));
      const response={...meta,answer};
      show(response);
      if(!response.previous)say(t("本轮已结束，下一条问题将开启新对话"));
      remember([...turns,{question:question.trim(),answer:response.answer,previous:response.previous}].slice(-12));
      edit("");
    } catch (e) { if(!job.signal.aborted)say(errorText(e)); }
    finally {
      cancelAnimationFrame(frame);
      if(active.current===job){active.current=null;preview(undefined);wait(false);}
    }
  }
  async function publish(answer: Answer) {
    wait(true);
    say("");
    try {
      const r = await post<{id:string}>(base+"/"+room.id+"/create", {
        kind: "note", title: turns.at(-1)!.question.slice(0,200),
        text: answer.answer+"\n\n"+answer.sources.map(s=>s.title+" v"+s.rev).join("\n"),
      });
      open(room.id,r.id);
    } catch (e) { say(errorText(e)); }
    finally { share(false); wait(false); }
  }
  return <section className="ent-ask" aria-label={t("AI 助理")}>
    {!!turns.length && <div className="team-line">
      <details><summary>{t("最近对话")} · {turns.length}</summary>
        {turns.map((turn,i)=><div key={i}><strong>{turn.question}</strong><p>{turn.answer}</p></div>)}
      </details>
      <button className="btn sm" disabled={busy} onClick={resetAnswer}>{t("新建对话")}</button>
    </div>}
    <div className="composer-wrap">
      <div className="composer">
        {scope === "custom" && <div className="ent-choices" role="group" aria-label={t("选择空间")}>
          {available.map(s => <label key={s.id}>
            <input type="checkbox" checked={chosen.includes(s.id)} disabled={busy} onChange={e => {
              resetAnswer();
              pick(e.target.checked ? [...chosen,s.id] : chosen.filter(id => id !== s.id));
            }}/>{s.name}
          </label>)}
        </div>}
        <ComposerInput placeholder={t("问助理，查找企业知识库中的资料…")}
          value={question} maxLength={500} disabled={busy} onSubmit={send}
          onChange={value => { edit(value); say(""); }}/>
        <div className="composer-bar">
          <label className="agent-chip ent-scope">
            <BookOpen size={14} aria-hidden="true"/>
            <select value={scope} disabled={busy} aria-label={t("知识范围")} onChange={e => {
              set(e.target.value);
              resetAnswer();
            }}>
              <option value="common">{t("当前空间与全员空间")}</option>
              <option value="current">{t("仅当前空间")}</option>
              <option value="all">{t("所有我能访问的空间")}</option>
              <option value="custom">{t("自选范围")} · {selected.length}</option>
            </select>
            <ChevronDown size={14} aria-hidden="true"/>
          </label>
          <span className="spacer"/>
          <small className="ent-private" title={t("仅自己可见")}>
            <LockKeyhole size={13}/><span>{t("仅自己可见")}</span>
          </small>
          {busy&&!publishing?<button className="btn sm" onClick={()=>active.current?.abort()}>{t("停止")}</button>
            :<ComposerSend onSend={send} disabled={!canSend}/>}
        </div>
      </div>
    </div>
    {busy && !publishing && !partial && <p role="status" className="hint ent-wait">
      {generating?t("正在生成回答…"):t("查找资料中…")}
    </p>}
    {status && <p role="alert">{status}</p>}
    {(result||partial)&&<AnswerReader preview={partial}>
      {result&&<MarkdownHost.Provider value={{
        image: alt => <span>{alt}</span>,
        chart: source => <pre>{source}</pre>,
        openNote: title => {
          const matches = result.sources.filter(s => s.title === title);
          if (matches.length === 1) open(matches[0].space, matches[0].id);
          else say(t("请从下方引用中打开文档"));
        },
      }}>
        <Markdown text={result.answer}/>
      </MarkdownHost.Provider>}
    </AnswerReader>}
    {result && <div className="ent-sources">
      <p className="hint">{[...result.methods, ...(result.partial ? [t("检索不完整，部分资料待索引或服务不可用")] : [])].join(" · ")}</p>
      <div className="team-line">
        {result.sources.map((s,i) => <button className="btn sm" key={i}
          onClick={()=>open(s.space,s.id)}>{s.room} / {s.title} · v{s.rev}</button>)}
        {result.sources.every(s=>s.space===room.id) && ["owner","admin","editor"].includes(room.role) &&
          <button className="btn sm" onClick={()=>share(true)}>{t("保存为当前空间文档")}</button>}
      </div>
      {publishing && <Modal title={t("向整个空间发布回答")} onClose={()=>share(false)}
        actions={<button className="btn primary" disabled={busy} onClick={()=>void publish(result)}>
          {t("确认发布")}
        </button>}>{result.answer}</Modal>}
    </div>}
  </section>;
}
