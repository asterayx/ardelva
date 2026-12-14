import { LibraryTabs } from "./notes/LibraryTabs";
import { useLibraryTab } from "../lib/libraryNavigation";
import {SpaceTemplatePicker} from "./notes/OrganizationTemplates";
import { directoryOrder } from "../../src/org/spaceTypes";
import {TablePage} from "./TableGrid";
import {readFolder,type Page} from "../lib/networkFolder";
import {DocumentAccess} from "./DocumentAccess";
import { Link, useLocation, useSearch } from "wouter";
import { useStore } from "../lib/store";
import { CompanyTree, FolderItems, isResource, RoomTree, KnowledgeAsk } from "./Enterprise";
import { TeamAssistant } from "./TeamAssistant";
import { TeamDirectory, SpaceStructure, pathName } from "./TeamDirectory";
import { TeamActivity } from "./TeamActivity";
import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Download, Ellipsis, MessageSquare, Users, Trash2, LayoutTemplate, Puzzle, Search,
  ChevronRight,
  ChevronLeft,
  Plus,
  RefreshCw,
  Bell,
  Folder,
  FileText,
  Paperclip,
  Table2,
  MessagesSquare,
  Brain,
  ListTodo,
  CalendarDays,
} from "lucide-react";
import { api, APIError, saveBlob } from "../lib/api";
import { NotesAPI, useNotes } from "../lib/notes";
import { Orgs, type MyOrgs } from "../lib/orgs";
import { lang, t } from "../lib/i18n";
import { TopBar, Modal, formatTime, errorText, useConfirm } from "./common";
import { post } from "../embed/bridge";
import {
  kinds,
  formats, formatOf, documentName,
  roles,
  type SpaceRole,
  type ItemKind,
  type SpaceHome,
  type SpaceData,
  type Item,
  type Entry,
  type Member,
} from "../../src/org/spaceTypes";
import { CopyTables, crmFields } from "./TeamColumns";
import { TeamSheet } from "./TeamSheet";
import {NetworkNote,NetworkTitle} from "./NetworkNote";

const names = () => ({
  note: t("笔记"),
  file: t("附件"),
  table: t("表格"),
  chat: t("团队对话"),
  memory: t("团队记忆"),
  task: t("任务"),
  meeting: t("会议纪要"),
});
const formatNames = () => ({markdown:"Markdown",table:t("表格"),attachment:t("附件")});
type HomeProps={s:SpaceData;go:(id:string)=>void;base:string;item:Item};
function Homepage(props:HomeProps){
  const {go,item,base,s}=props;
  const {data,status}=useData<{text:string}>(signal=>api("GET",base+"/version/"+item.id+"/"+item.rev,undefined,{signal}),item.rev);
  return <section className="ent-home">
    <div className="room-readme">
      <button onClick={()=>go(item.id)}><FileText size={14}/>README.md</button>
    </div>
    {status}
    {data && (data.text ? <NetworkNote preview item={{...item,text:data.text}} {...{s,go,base}}/> :
      <p className="hint">{t("空间首页尚未填写。")}</p>)}
  </section>;
}
const icons = {
  note: FileText,
  file: Paperclip,
  table: Table2,
  chat: MessagesSquare,
  memory: Brain,
  task: ListTodo,
  meeting: CalendarDays,
};
const permissions = () => ({
  reader: t("阅读者"),
  commenter: t("评论者"),
  editor: t("编辑者"),
  admin: t("管理员"),
  owner: t("所有者"),
});
const person = (list: Member[], id: string) => list.find((p) => p.id === id)?.name ?? id;
function useData<T>(read: (s: AbortSignal) => Promise<T>, version = 0) {
  const [data, update] = useState<T>();
  const [error, setError] = useState("");
  const [count, bump] = useState(0);
  const refresh = () => bump((n) => n + 1);
  useEffect(() => {
    const c = new AbortController();
    read(c.signal)
      .then((d) => {
        if (!c.signal.aborted) {
          update(d);
          setError("");
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          setError(errorText(e));
          if (e instanceof APIError && [403, 404].includes(e.status)) update(undefined);
        }
      });
    return () => c.abort();
  }, [count, version]);
  const status = error ? (
    <div className="error-text" role="alert">
      {error}{" "}
      <button className="btn sm" onClick={refresh}>
        {t("重试")}
      </button>
    </div>
  ) : !data ? (
    <p role="status">{t("正在加载…")}</p>
  ) : null;
  return { data, refresh, status, update };
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (fn: () => Promise<void>) => {
    setError("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return {
    run,
    busy,
    failure: error ? (
      <p role="alert" className="error-text">
        {error}
      </p>
    ) : null,
  };
}
// IDs only. The server still checks membership, space access and item permissions.
function useSpaceRoute(native: boolean) {
  const [, navigate] = useLocation();
  const search = useSearch();
  const params = new URLSearchParams(search);
  const id = (k: string) => {
    const value = params.get(k) ?? "";
    return /^[a-zA-Z0-9-]{1,80}$/.test(value) ? value : "";
  };
  return {
    org: id("org"), space: id("space"), item: id("item"), tab: id("tab"),
    go(org: string, space = "", item = "", tab = "items", replace = false) {
      if (native) return;
      const next = new URLSearchParams({ org });
      if (space) next.set("space", space);
      if (item) next.set("item", item);
      if (tab !== "items") next.set("tab", tab);
      navigate("/spaces?" + next, { replace });
    },
  };
}

export function TeamSpaces({ menu, native = false, demoReader }: { menu: ReactNode; native?: boolean; demoReader?:boolean }) {
  const version = useStore((s) => s.configVersion);
  const { data, status, refresh } = useData<MyOrgs>((s) => Orgs.mine(s), version);
  const route = useSpaceRoute(native);
  const [local, setLocal] = useState(route.org);
  const chosen = native ? local : route.org;
  const select = (org: string, replace = false) => {
    if (native) setLocal(org);
    else route.go(org, "", "", "items", replace);
  };
  const { run, busy, failure } = useAction();
  const paused = data?.spacesEnabled === false;
  // Pin the first selection. A removed membership must never redirect edits to a different organization.
  useEffect(() => {
    if (!chosen && data?.orgs.length) select(data.orgs[0].id, true);
  }, [chosen, data]);
  useEffect(() => {
    const onVisible = () => { if (!document.hidden) refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
  const current = chosen ? data?.orgs.find((o) => o.id === chosen) : data?.orgs[0];
  const org = paused ? undefined : current?.id;
  const directory:Directory = children => (
    <>
      {(!demoReader || menu)&&<TopBar menu={menu} title="" capsule={data?.single?t("企业知识库"):t("团队空间")} />}
      <div className="page">
        <div className={"page-inner team"+(data?.single?" company-library":"")}>
          {(!data?.single || !current) && <header className="team-scope">
            <Users size={20} aria-hidden />
            <div>
              {data && (data.orgs.length > 1 || (!current && data.orgs.length > 0)) && !paused ? (
                <select
                  className="select"
                  aria-label={t("所属组织")}
                  value={org ?? ""}
                  onChange={(e) => select(e.target.value)}
                >
                  {!org && <option disabled value="">{t("选择组织")}</option>}
                  {data.orgs.map((o) => (
                    <option key={o.id} value={o.id}>{o.name}</option>
                  ))}
                </select>
              ) : <h1>{current?.name ?? t("团队空间")}</h1>}
              {org && current && <small>{current.role === "owner" ? t("所有者") : current.role === "admin" ? t("管理员") : t("普通成员")}</small>}
            </div>
            {org && <Link className="btn sm" href={"/org/" + encodeURIComponent(org)}>{current?.role === "owner" || current?.role === "admin" ? t("组织概览") : t("组织与邀请")}</Link>}
          </header>}
          {status}
          {failure}
          {data && !paused && data.invites.map((i) => (
            <section className="team-card team-line" key={i.inviteId}>
              <strong>{i.orgName} · {t("邀请你加入")}</strong>
              <button className="btn primary" disabled={busy} onClick={() => run(async () => {
                const r = await Orgs.accept(i.orgId, i.inviteId);
                select(r.org.id);
                refresh();
              })}>{t("接受")}</button>
            </section>
          ))}
          {data && !org && (
            <section className="team-card" role="status">
              <h2>{paused ? t("团队空间已暂停") : chosen ? t("当前组织已不可用") : t("与团队共享工作")}</h2>
              <p className="hint">{paused ? t("个人空间仍可使用，请联系管理员了解恢复时间。") :
                chosen && data.orgs.length ? t("请选择其他组织继续。") : t("在设置中打开「组织与邀请」，创建组织或通过邀请加入。")}</p>
              {!paused && <Link className="btn" href={native?"/enterprise":"/settings#org"}>{t("组织与邀请")}</Link>}
            </section>
          )}
          {children}
        </div>
      </div>
    </>
  );
  return org ? <Library demoReader={demoReader} directory={directory} enterprise={!!data?.single} key={org} org={org} base={"/o/" + encodeURIComponent(org) + "/spaces"} native={native} /> : directory(null);
}

type Directory=(children:ReactNode)=>ReactNode;
function Library({ org, base, native,enterprise,directory,demoReader }: {demoReader?:boolean;directory:Directory;enterprise:boolean; org: string; base: string; native: boolean }) {
  const { data, status, refresh } = useData<SpaceHome>((signal) => api("GET", base, undefined, { signal }));
  const route = useSpaceRoute(native);
  const shared=useData<{space:string;item:Item}[]>(signal=>enterprise?api("GET",base+"/shared",undefined,{signal}):Promise.resolve([]),data?.spaces.length);
  const [localSpace, setSpace] = useState(route.space);
  const space = native ? localSpace : route.space;
  const open = (id: string, item = "") => {
    if (native) { setSpace(id); selectItem(item); }
    else route.go(org, id, item);
  };
  const [name, rename] = useState("");

  const [all, setAll] = useState(false);
  const [code, setCode] = useState("");
  const { run, busy, failure } = useAction();
  const [initial, selectItem] = useState(route.item);
  const [query, setQuery] = useState("");
  const [hits, result] = useState<{ space: string; name: string; item: Item }[]>();
  const searchID = useRef(0);
  const clear = () => {
    searchID.current++;
    result(undefined);
    setQuery("");
  };
  useEffect(() => {
    const reset = () => {
      if (!document.hidden) {
        clear();
        refresh();
        shared.refresh();
      }
    };
    document.addEventListener("visibilitychange", reset);
    return () => document.removeEventListener("visibilitychange", reset);
  }, []);
  const direct=native?initial:route.item;
  const resource=enterprise && (route.tab==="templates" || route.tab==="skills") ? route.tab : "";
  if(resource && !space) return directory(
    <CompanyResources key={resource} native={native} demoReader={demoReader} base={base} rooms={data?.spaces??[]} resource={resource}
      open={(room,id)=>native?open(room,id):route.go(org,room,id,resource)} />
  );
  if(enterprise && space && direct && data && !data.spaces.some(r=>r.id===space)){
    // A direct grant gives no access to the directory, siblings or member list.
    const scoped:SpaceData={id:space,name:"",actor:data.actor,role:"reader",owner:"",archived:0,version:0,items:[],groups:[],members:[],people:[],pending:[],notices:[],grants:[]};
    const path=base+"/"+space;
    const exit=()=>{open("");refresh();shared.refresh()};
    return <>

      <Detail key={direct} base={path} s={scoped} entry={direct} native={native} counter={0} onFiles={()=>{}}
        go={()=>{}} exit={exit} send={async(op,b)=>{await api("POST",path+"/"+op,b)}}/>
    </>;
  }
  if (space)
    return (
      <Room directory={directory} org={org} resource={resource}
        rooms={enterprise?data?.spaces:undefined} navigate={open}
        initial={native ? initial : route.item}
        key={space}
        base={base + "/" + space}
        native={native}
        back={() => {
          selectItem("");
          if(resource&&!native) route.go(org,"","",resource);
          else open("");
          clear();
          refresh();
        }}
      />
    );
  return directory(
    <>
      {status}
      {failure}
      {enterprise && data && <CompanyOverview org={org} rooms={data.spaces} open={open}/>}
      {enterprise&&!!shared.data?.length&&<details className="team-card"><summary>{t("与我共享")} · {shared.data.length}</summary>
        {shared.data.map(({space,item})=><button key={item.id} className="team-row" onClick={()=>open(space,item.id)}>{item.title}</button>)}
      </details>}
      {!demoReader&&<TeamDirectory {...{ base, refresh }} />}
      {!!data?.spaces.length && (
        <form
          className="team-line"
          onSubmit={(e) => {
            e.preventDefault();
            const id = ++searchID.current;
            void run(async () => {
              const found = await api<NonNullable<typeof hits>>("POST", base + "/search", { query });
              if (id === searchID.current) result(found);
            });
          }}
        >
          <input
            className="input"
            type="search"
            placeholder={t("搜索所有可访问的空间")}
            maxLength={100}
            value={query}
            disabled={busy}
            onChange={(e) => {
              setQuery(e.target.value);
              result(undefined);
            }}
          />
          <button className="btn" disabled={busy || !query.trim()}>
            {t("搜索")}
          </button>
        </form>
      )}
      {!demoReader && hits && (
        <div className="team-card">
          <TeamAssistant {...{ base, hits }} />
        </div>
      )}
      {hits && !hits.length && <p>{t("这里暂无内容")}</p>}
      {hits?.map((hit) => (
        <button
          className="team-row"
          key={hit.item.id}
          onClick={() => {
            open(hit.space, hit.item.id);
          }}
        >
          <small>{hit.name}</small>
          <strong>{hit.item.title}</strong>
          <ChevronRight size={14} />
        </button>
      ))}
      <div className="team-grid">
        {data?.spaces.filter(s=>!enterprise||s.archived).map((s) => (
          <button
            key={s.id}
            className="team-cover"
            disabled={busy}
            onClick={() => {
              if (s.archived)
                void run(async () => {
                  await api("POST", base + "/" + s.id + "/archive", { version: s.version });
                  refresh();
                });
              else open(s.id);
            }}
          >
            <Folder />
            <strong>{pathName(s.id, data.spaces)}</strong>
            <small>{s.archived ? t("恢复空间") : permissions()[s.role]}</small>
            <ChevronRight size={17} />
          </button>
        ))}
      </div>
      {!demoReader&&<>
      <form
        className="team-card"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const s = await api<{ id: string }>("POST", base, { name, all });
            rename("");
            setAll(false);
            open(s.id);
          });
        }}
      >
        <h3>{t("新建空间")}</h3>

        <div className="team-line">
          <input
            className="input"
            aria-label={t("空间名称")}
            placeholder={t("空间名称")}
            required
            maxLength={100}
            value={name}
            onChange={(e) => rename(e.target.value)}
          />
          <button className="btn primary" disabled={busy}>
            <Plus size={16} />
            {t("创建空间")}
          </button>
        </div>
        <label>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />{" "}
          {t("允许全体组织成员阅读")}
        </label>
      </form>
      <details className="team-card">
        <summary>{t("申请访问空间")}</summary>
        <div className="team-line">
          <input
            className="input"
            placeholder={t("空间编号")}
            value={code}
            onChange={(e) => setCode(e.target.value.trim())}
          />
          <button
            className="btn"
            disabled={busy || !code || data?.requests.includes(code)}
            onClick={() =>
              run(async () => {
                await api("POST", base + "/" + encodeURIComponent(code) + "/request", {});
                refresh();
              })
            }
          >
            {data?.requests.includes(code) ? t("等待审批") : t("申请访问")}
          </button>
        </div>
      </details>
      </>}
    </>
  );
}

function CompanyOverview({org,rooms,open}:{org:string;rooms:SpaceHome["spaces"];open:(id:string,item?:string)=>void}){
  const tab=useLibraryTab();
  return <div className="notes-home library-nav room-tree">
    <h1 className="page-title">{t("企业知识库")}</h1>
    <LibraryTabs/>
    <CompanyTree {...{org,rooms,open,tab}}/>
  </div>;
}

type ResourceItem = {id:string;title:string;space:string;room:string;builtinSkill?:Item["builtinSkill"]};
function CompanyResources({base,rooms,resource,open,native,demoReader}:{
  native:boolean; demoReader?:boolean;
  base:string;rooms:SpaceHome["spaces"];resource:"templates"|"skills";open:(space:string,item:string)=>void;
}){
  const templates=resource==="templates";
  const [result, setResult] = useState<{room:string;created:number;skipped:number}>();
  const name=templates?"模板":"技能";
  const Icon=templates?LayoutTemplate:Puzzle;
  const {data,status,refresh}=useData<ResourceItem[]>(signal=>api("GET",base+"/names",undefined,{signal}));
  const [filter,search]=useState("");
  const [selected,select]=useState("");
  const [creating,create]=useState<Page>();
  const {busy,failure,run}=useAction();
  const available=rooms.filter(r=>!r.archived&&roles.indexOf(r.role)>=2);
  const current=selected ? available.find(r=>r.id===selected) : available.find(r=>r.category==="common")??available[0];
  const list=data?.filter(row=>row.title.startsWith(name+"/") &&
    (row.room+"/"+row.title).toLowerCase().includes(filter.trim().toLowerCase()));
  return <div className="notes-home room-tree">
    <h1 className="page-title">{templates?t("企业模板"):t("企业技能")}</h1>
    <p className="page-sub">{templates?t("新建文档时可选择有权访问的企业模板。"):t("成员可查阅技能说明，下载技能包后导入个人技能。生成时会跳过已有技能，不会自动启用。")}</p>
    <div className="team-line">
      <input type="search" className="input" placeholder={t("按名字筛选")} value={filter} onChange={e=>search(e.target.value)}/>
      {current && <>
        <select className="select" value={current.id} disabled={busy} aria-label={t("保存到空间")} onChange={e=>{select(e.target.value);setResult(undefined)}}>
          {available.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        {!templates && !demoReader && roles.indexOf(current.role)>=3 &&
          <button className="btn sm" disabled={busy} onClick={()=>run(async()=>{
            setResult(undefined);
            const counts=await api<{created:number;skipped:number}>("POST",base+"/"+current.id+"/seedSkills",{lang});
            setResult({...counts,room:current.name});
            search("");
            refresh();
          })}><Puzzle size={15}/>{t("一键生成内置技能")}</button>}
        <button className="btn primary sm" disabled={busy} onClick={()=>run(async()=>{
          create(await readFolder(base+"/"+current.id,new AbortController().signal));
        })}><Plus size={15}/>{templates?t("新建模板"):t("新建技能")}</button>
      </>}
    </div>
    {failure}{status}
    {result&&<p className="page-sub" role="status">{t("「{room}」新增 {created} 个技能，跳过 {skipped} 个已有技能。",result)}</p>}
    {creating&&<NewItem resource base={base+"/"+creating.id} s={creating} folder={name}
      close={()=>create(undefined)} saved={id=>{create(undefined);refresh();open(creating.id,id)}}/>}
    <div className="kb-cards">
      {list?.map(row=><div key={row.id} className="kb-card">
        <button className="kb-card-main" onClick={()=>open(row.space,row.id)}>
          <Icon size={20}/><span className="kb-card-text"><b>{row.title.slice(name.length+1).replace(/\.md$/i,"")}</b><small>{row.room}</small></span>
          <ChevronRight size={15}/>
        </button>
        {row.builtinSkill && !demoReader && <button className="icon-btn" disabled={busy}
          title={t("下载技能包")} aria-label={t("下载技能包")} onClick={()=>run(async()=>{
            const file=await api<{name:string;bytes:string}>("GET",base+"/"+row.space+"/skillPackage/"+row.id);
            if(native) post("spaceFile",file);
            else saveBlob(new Blob([Uint8Array.from(atob(file.bytes), c=>c.charCodeAt(0))],{type:"application/zip"}),file.name);
          })}><Download size={16}/></button>}
      </div>)}
      {list?.length===0&&<p className="kb-cards-empty">{t("这里暂无内容")}</p>}
    </div>
  </div>;
}

export type Send = (op: string, data?: object) => Promise<void>;
function Room({
  rooms, navigate,directory,org,resource,
  initial,
  base,
  back,
  native,
}: {
  directory:Directory;
  org:string;
  resource:string;
  rooms?: SpaceHome["spaces"];
  navigate:(id:string,item?:string)=>void;
  initial: string;
  base: string;
  back: () => void;
  native: boolean;
}) {
  const cached = useRef<Page | undefined>(undefined);
  const { data: s, status, refresh } = useData<Page>(async signal => {
    const prev = cached.current;
    try {
      const page=await readFolder(base,signal,prev);
      if(!signal.aborted && !page.unchanged)
        window.dispatchEvent(new CustomEvent("folder-items",{detail:{base,page}}));
      if (!signal.aborted) cached.current = page;
      return page;
    } catch (e) {
      if (!signal.aborted) cached.current = undefined;
      throw e;
    }
  });
  const route = useSpaceRoute(native);
  const [localEntry, open] = useState(initial);
  const entry = native ? localEntry : route.item;
  const [folder, chooseFolder] = useState("");
  const [localTab, setTab] = useState("items");
  const section = native ? localTab : route.tab;
  const tab = rooms && section === "directory" ? "directory"
    : (s?.demoReader ? ["members"] : ["members","inbox","trash"]).includes(section) ? section : "items";
  const [kind, setKind] = useState("");
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Item[]>();
  useEffect(() => {
    setFound(undefined);
  }, [s?.version, s?.role]);
  const [creating, create] = useState(false);
  const [counter, reload] = useState(0);
  const { run, busy, failure } = useAction();
  const { ask, node } = useConfirm();
  useEffect(() => {
    const focus = () => {
      if (document.hidden) return;
      refresh();
      reload((n) => n + 1);
    };
    // Spread periodic refreshes when an entire team opens a space together.
    const timer = window.setInterval(focus, 55000 + Math.random() * 10000);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
    };
  }, []);
  const search = async () => {
    if (!query.trim()) {
      setFound(undefined);
      return;
    }
    setFound(await api("POST", base + "/search", { query }));
  };
  const send: Send = async (op, b = {}) => {
    await api("POST", base + "/" + op, b);
    refresh();
    setFound(undefined);
    setQuery("");
  };
  const go = (id: string) => {
    route.go(org, route.space, id,resource||"items");
    open(id);
    setTab("items");
  };
  const exit = () => {
    if(resource){back();return}
    go("");
    refresh();
  };
  const rank = roles.indexOf(s?.role ?? "reader");
  const admin = rank >= 3,
    editor = rank >= 2;
  const dir = (i: Item) => i.title.slice(0, Math.max(0, i.title.lastIndexOf("/")));
  const folders = [
    ...new Set(
      s?.items
        .filter((i) => !i.deleted)
        .map(dir)
        .filter(Boolean),
    ),
  ].sort();
  const [shown, showMore] = useState(50);
  useEffect(() => showMore(50), [tab, kind, folder, found]);
  const [tag,pickTag]=useState("");
  const libraryTab=useLibraryTab();
  useEffect(()=>{pickTag("");setFound(undefined);setQuery("")},[libraryTab]);
  function filterTag(value:string){
    pickTag(value);
    showMore(50);
    chooseFolder("");
    setKind("");
    setQuery("");
    setFound(undefined);
    if (rooms) {
      route.go(org, route.space, "", "directory");
      open("");
      setTab("directory");
    } else exit();
  }
  const tags=[...new Set(s?.items.filter(i=>!i.deleted&&(!rooms||!isResource(i.title))).flatMap(i=>i.tags??[]).flatMap(t=>{
    const parts=t.split("/");
    return parts.map((_,i)=>parts.slice(0,i+1).join("/"));
  }))].sort();
  const home=s?.items.find(i=>i.home&&!i.deleted);
  const list = (s?.items ?? []).filter((i) =>
    tab === "trash"
      ? !!i.deleted
      : !i.deleted &&
        (!tag||!tags.includes(tag)||i.tags?.some(value=>value===tag||value.startsWith(tag+"/"))) &&
        (!rooms || (!isResource(i.title) && (found || tag || libraryTab==="tags" || (i.kind==="table")===(libraryTab==="tables")))) &&
        (!kind || kind === formatOf(i.kind)) &&
        (!i.home || !!found || !!kind) &&
        (!folder || !folders.includes(folder) || dir(i) === folder) &&
        (!found || found.some((f) => f.id === i.id)),
  ).sort(directoryOrder);
  if (s && entry) return <>
    {node}{failure}{status}
    <Detail onTag={filterTag} onFiles={refresh} key={entry} {...{base,s,entry,native,counter,send,exit,go}}/>
  </>;
  const trash = (path:string) => run(async()=>{
    if (!s) return;
    // Count all nested files, including tables hidden by the current tab.
    const children=s.items.filter(i=>!i.deleted && i.title.startsWith(path+"/"));
    if(!admin&&children.some(i=>i.author!==s.actor))throw Error(t("文件夹里有你无权删除的内容，未作更改"));
    const count=children.length;
    const tables=children.filter(i=>i.kind==="table").length;
    if(!await ask(t("将文件夹移入回收站？"),{confirm:t("移入回收站"),
      body:t("「{path}」及其子目录共 {count} 项，含 {tables} 张表格。可从回收站逐项恢复。",{path,count,tables}),danger:true
    }))return;
    await send("trashFolder",{folder:path,count,revision:s.revision});
  });
  return directory(
    <>
      {node}
      <div className="room-toolbar">
        <button className="btn sm ghost" onClick={entry ? exit : back}>
          <ChevronLeft size={16} />
          {entry ? s?.name : rooms ? t("企业知识库") : t("全部空间")}
        </button>
        {s && <small className="room-members">{permissions()[s.role]} · {s.people.length} {t("成员")}</small>}
        {s && editor && <button className="btn primary sm" onClick={() => create(true)}><Plus size={15}/>{t("新建内容")}</button>}
        <button
          className="btn sm"
          aria-label={t("刷新")}
          onClick={() => {
            refresh();
            reload((n) => n + 1);
            setFound(undefined);
            setQuery("");
          }}
        >
          <RefreshCw size={15} />
        </button>
      </div>
      {status}
      {failure}
      {s && (
          <>
            <div className="room-heading">
              <h2>{s.name}</h2>
              <nav className="team-tabs room-tabs" aria-label={s.name}>
              {[
                ["items", rooms ? t("首页") : t("内容")],
                ...(rooms ? [["directory", t("目录")]] : []),
                ["members", t("成员")],
                ...(s.demoReader ? [] : [["inbox", t("通知")]]),
                ...(editor ? [["trash", t("回收站")]] : []),
              ].map(([id, name]) => (
                <button
                  key={id}
                  aria-pressed={tab === id}
                  onClick={() => {
                    route.go(route.org, route.space, "", id);
                    setTab(id);
                    setQuery("");
                    setFound(undefined);
                  }}
                >
                  {id === "inbox" && <Bell size={14} />}
                  {name}
                  {id === "inbox" && s.notices.some((n) => !n.seen) && " •"}
                  {id === "members" && !!s.pending.length && " •"}
                </button>
              ))}
              </nav>
            </div>
            {!rooms&&tags.length>0&&tab==="items"&&<div className="team-tabs">
              <button aria-pressed={!tag} onClick={()=>pickTag("")}>{t("全部标签")}</button>
              {tags.map(value=><button key={value} aria-pressed={tag===value} onClick={()=>pickTag(value)}>#{value}</button>)}
            </div>}
            {tab === "members" ? (
              <>
                {s.role === "owner" && <SpaceStructure key={s.version} {...{ base, s, send }} />}
                <Access {...{ s, send, back, admin: admin || !!s.manager }} />
              </>
            ) : tab === "inbox" ? (
              <>
                <button className="btn sm" onClick={() => run(() => send("seen"))}>
                  {t("全部已读")}
                </button>
                {!s.notices.length && <p>{t("暂无通知")}</p>}
                {s.notices.map((n) => {
                  const item = s.items.find((i) => i.id === n.item && !i.deleted);
                  return (
                    <button className="team-row" key={n.seq} disabled={!item} onClick={() => go(n.item)}>
                      <strong>
                        {!n.seen ? "• " : ""}
                        {person(s.people, n.author)} ·{" "}
                        {n.action === "due"
                          ? t("有记录即将到期")
                          : n.action === "mention"
                            ? t("提到了你")
                            : n.action === "task"
                              ? t("分派了任务")
                              : t("发表了评论")}
                      </strong>
                      <span>{item?.title ?? t("内容不可用")}</span>
                      <small>{formatTime(n.created)}</small>
                    </button>
                  );
                })}
              </>
            ) : (
              <>
                {rooms && (tab==="items" || tab==="directory") ? <>
                  <div className="space-start" hidden={tab!=="items"}>
                    {s.demoReader ? (home ? <Homepage {...{s,go,base}} key={home.id} item={home}/> :
                      <p className="hint">{t("空间首页尚未填写。")}</p>) :
                      <KnowledgeAsk key={base} base={base.slice(0,base.lastIndexOf("/"))} room={s} rooms={rooms}
                        welcome={home ? <Homepage {...{s,go,base}} key={home.id} item={home}/> :
                          <p className="hint">{t("空间首页尚未填写。")}</p>}
                        documents={s.items.filter(item=>!item.deleted&&!isResource(item.title))}
                        open={(sid,item)=>sid===s.id?go(item??""):navigate(sid,item)}/>}
                  </div>
                  {tab==="directory" && <div className="notes-home library-nav room-tree">
                    <div className="room-browser-tools">
                      <form className="notes-search notes-home-search" onSubmit={e=>{e.preventDefault();void run(search)}}>
                        <Search size={15}/>
                        <input type="search" placeholder={t("搜索标题、正文与讨论")} maxLength={100}
                          value={query} onChange={e=>{setQuery(e.target.value);setFound(undefined)}}/>
                        {query.trim()&&<button className="btn sm ghost" disabled={busy}>{t("搜索")}</button>}
                      </form>
                      <LibraryTabs/>
                    </div>
                    {tag && <button className="btn sm" onClick={()=>pickTag("")}>#{tag} ×</button>}
                    {!tag && libraryTab==="tags" && <div className="team-tabs">
                      {tags.map(value=><button key={value} onClick={()=>pickTag(value)}>#{value}</button>)}
                      {!tags.length&&<span>{t("暂无标签")}</span>}
                    </div>}
                    {home && !found && !tag && libraryTab==="files" &&
                      <button className="room-readme-link" onClick={()=>go(home.id)}><FileText size={15}/>README.md</button>}

                    {!found && !tag && rooms.filter(r=>r.parent===s.id&&!r.archived).map(r=>
                      <RoomTree key={r.id} s={r} {...{rooms,org}} open={navigate} tab={libraryTab}/>)}
                    {(libraryTab!=="tags"||tag||found) && <div className="library-folder">
                      <FolderItems key={libraryTab} items={list} folderKey={"space/"+org+"/"+s.id}
                        reveal={!!found||!!tag}
                        action={editor&&!found&&!tag?path=><button className="folder-overview folder-trash"
                          disabled={busy} onClick={()=>void trash(path)}
                          title={t("移入回收站")} aria-label={t("删除文件夹「{name}」",{name:path})}><Trash2 size={15}/></button>:undefined}
                        render={(name,i)=>{
                          const Icon=icons[i.kind];
                          return <button className="tree-row" onClick={()=>go(i.id)}>
                            <span className="chev-space"/><Icon size={16}/><span className="name">{name}</span>
                            {i.kind==="task"&&<small>{i.done?"✓":"○"} {person(s.people,i.assignee??"")} {i.due}</small>}
                            <small>{formatTime(i.modified)}</small>
                          </button>;
                        }}/>
                      {!list.length && (found || tag || libraryTab==="tables" || !home) && <p className="hint">{t("这里暂无内容")}</p>}
                    </div>}
                  </div>}
                </> : <>
                {tab === "items" && (
                  <form
                    className="team-line"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void run(search);
                    }}
                  >
                    <select
                      className="select"
                      aria-label={t("类型")}
                      value={kind}
                      onChange={(e) => setKind(e.target.value)}
                    >
                      <option value="">{t("全部")}</option>
                      {formats.map((k) => (
                        <option key={k} value={k}>
                          {formatNames()[k]}
                        </option>
                      ))}
                    </select>
                    {!!folders.length && (
                      <select
                        className="select"
                        aria-label={t("文件夹")}
                        value={folder}
                        onChange={(e) => chooseFolder(e.target.value)}
                      >
                        <option value="">{t("全部文件夹")}</option>
                        {folders.map((f) => (
                          <option key={f}>{f}</option>
                        ))}
                      </select>
                    )}
                    <input
                      type="search"
                      className="input"
                      placeholder={t("搜索标题、正文与讨论")}
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setFound(undefined);
                      }}
                    />
                    <button className="btn" disabled={busy}>
                      {t("搜索")}
                    </button>
                  </form>
                )}
                {!list.length && (
                  <div className="team-empty">
                    <Folder size={30} />
                    {t("这里暂无内容")}
                  </div>
                )}
                {list.slice(0, shown).map((i) => {
                  const Icon = icons[i.kind];
                  return (
                    <button
                      key={i.id}
                      className="team-row"
                      onClick={() =>
                        i.deleted
                          ? run(async () => {
                              if (await ask(t("恢复"), { body: i.title }))
                                await send("restore/" + i.id, { rev: i.rev });
                            })
                          : go(i.id)
                      }
                    >
                      <Icon size={18} />
                      <strong>{i.filename??i.title}</strong>
                      <small>
                        {i.deleted
                          ? t("恢复")
                          : i.kind === "task"
                            ? (i.done ? "✓ " : "○ ") + person(s.people, i.assignee ?? "") + " " + (i.due ?? "")
                            : names()[i.kind]}
                      </small>
                      <small>{formatTime(i.modified)}</small>
                      <ChevronRight size={14} />
                    </button>
                  );
                })}
                {shown < list.length && <button className="btn ghost" onClick={() => showMore(n => n + 50)}>{t("更多")} · {shown} / {list.length}</button>}
              </>}
              </>
            )}
            {creating && editor && (
              <NewItem
                folder={folder}
                {...{ base, s }}
                close={() => create(false)}
                saved={(id) => {
                  create(false);
                  go(id);
                  refresh();
                  setFound(undefined);
                }}
              />
            )}
          </>
        )}
    </>
  );
}

function Access({ s, send, back, admin }: { s: SpaceData; send: Send; back: () => void; admin: boolean }) {
  const [subject, choose] = useState("");
  const [role, setRole] = useState<SpaceRole>("reader");
  const { ask, node } = useConfirm();
  const { run, busy, failure } = useAction();
  const save = (subject: string, role: string) =>
    run(async () => {
      if (
        ["owner", "remove"].includes(role) &&
        !(await ask(role === "owner" ? t("转移所有权") : t("移除授权"), { body: label(subject), danger: true }))
      )
        return;
      await send("access", { subject, role, version: s.version });
      choose("");
    });
  const label = (sub: string) =>
    sub === "*" ? t("全体成员") : person(sub.startsWith("g:") ? s.groups : s.members, sub.slice(2));
  return (
    <div className="team-card">
      {node}
      {failure}
      <h3>
        {t("成员")} · {s.people.length}
      </h3>
      <div className="team-line">
        {s.people.map((p) => (
          <span key={p.id} className="team-tag">
            {p.name}
            {s.owner === p.id ? " · " + t("所有者") : ""}
          </span>
        ))}
      </div>
      {s.demoReader && !!s.grants.length && <>
        <h3>{t("访问权限")}</h3>
        {s.grants.map(g=><div className="team-line" key={g.subject}>
          <span>{label(g.subject)}</span><small>{permissions()[g.role]}</small>
        </div>)}
      </>}
      {admin && (
        <>
          <label>
            {t("空间编号")}
            <input className="input" readOnly onFocus={(e) => e.target.select()} value={s.id} />
          </label>
          {s.pending.map((p) => (
            <div className="team-line" key={p.id}>
              {p.name} · {t("申请访问")}
              <button className="btn" onClick={() => save("u:" + p.id, "reader")}>
                {t("允许阅读")}
              </button>
              <button className="btn" onClick={() => save("u:" + p.id, "remove")}>
                {t("拒绝")}
              </button>
            </div>
          ))}
          <div className="team-line">
            <select
              className="select"
              value={subject}
              aria-label={t("授权对象")}
              onChange={(e) => {
                choose(e.target.value);
                setRole("reader");
              }}
            >
              <option value="">{t("授权对象")}</option>
              <option value="*">{t("全体成员")}</option>
              {s.groups.map((g) => (
                <option key={g.id} value={"g:" + g.id}>
                  {t("用户组")} · {g.name}
                </option>
              ))}
              {s.members
                .filter((p) => p.id !== s.owner)
                .map((p) => (
                  <option key={p.id} value={"u:" + p.id}>
                    {p.name}
                  </option>
                ))}
            </select>
            <select
              className="select"
              aria-label={t("角色")}
              value={role}
              onChange={(e) => setRole(e.target.value as SpaceRole)}
            >
              {roles
                .filter(
                  (r, i) =>
                    i < 3 ||
                    ((s.manager || s.role === "owner") && subject !== "*" && (r !== "owner" || (subject.startsWith("u:") && !s.members.find(m => m.id === subject.slice(2))?.sample))),
                )
                .map((r) => (
                  <option key={r} value={r}>
                    {permissions()[r]}
                  </option>
                ))}
            </select>
            <button className="btn primary" disabled={busy || !subject} onClick={() => save(subject, role)}>
              {role === "owner" ? t("转移所有权") : t("保存授权")}
            </button>
          </div>
          {s.grants.map((g) => (
            <div className="team-line" key={g.subject}>
              <strong>{label(g.subject)}</strong>
              <small>{permissions()[g.role]}</small>
              <button className="btn sm danger" disabled={busy} onClick={() => save(g.subject, "remove")}>
                {t("移除授权")}
              </button>
            </div>
          ))}
          {s.category !== "common" && (s.manager || s.role === "owner") && (
            <button
              className="btn danger"
              onClick={() =>
                run(async () => {
                  if (await ask(t("归档空间"), { body: s.name, danger: true })) {
                    await send("archive", { version: s.version });
                    back();
                  }
                })
              }
            >
              {t("归档空间")}
            </button>
          )}
        </>
      )}
    </div>
  );
}

async function encode(file: File) {
  if (file.size > 6 * 1024 * 1024 || !file.size) throw new Error(t("请选择不超过 6 MB 的非空文件"));
  const bytes = new Uint8Array(await file.arrayBuffer());
  let value = "";
  for (let i = 0; i < bytes.length; i += 16384) value += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(value);
}

function CopyNote({ onSelect }: { onSelect: (title: string, text: string) => void }) {
  const { busy, run, failure } = useAction();
  const [show, open] = useState(false);
  const notes = useNotes((s) => s.notes);
  return (
    <>
      <button
        disabled={busy}
        className="btn"
        onClick={() =>
          run(async () => {
            await useNotes.getState().refresh();
            const { error } = useNotes.getState();
            if (error) throw new Error(error);
            open(true);
          })
        }
      >
        {t("从个人笔记复制")}
      </button>
      {failure}
      {show && (
        <>
          <select
            className="select"
            aria-label={t("选择个人笔记")}
            disabled={busy}
            value=""
            onChange={(e) => {
              const id = e.target.value;
              if (id)
                void run(async () => {
                  const { note, content } = await NotesAPI.read(id);
                  if (content === null) throw new Error(t("内容不可用"));
                  onSelect(note.title || note.path, content);
                  open(false);
                });
            }}
          >
            <option value="">{t("选择个人笔记")}</option>
            {Object.values(notes)
              .filter((n) => n.kind === "md")
              .map((n) => (
                <option key={n.id} value={n.id}>
                  {n.path}
                </option>
              ))}
          </select>
        </>
      )}
    </>
  );
}

function NewItem({
  base,
  s,
  close,
  saved,
  folder = "",
  resource = false,
  meeting,
}: {
  folder?: string;
  resource?:boolean;
  meeting?: Entry;
  base: string;
  s: SpaceData;
  close: () => void;
  saved: (id: string) => void;
}) {
  const [kind, setKind] = useState<ItemKind>(meeting ? "task" : "note");
  const [title, setTitle] = useState("");
  const [path, move] = useState(folder);
  const [textKey,resetText]=useState(0);
  const [text, setText] = useState(meeting ? t("会议纪要") + " · " + meeting.title : "");
  const [crm, template] = useState(false);
  const [columns, setColumns] = useState(t("名称,负责人,状态"));
  const [assignee, assign] = useState(s.actor);
  const [due, date] = useState("");
  const [file, select] = useState<File>();
  const { run, busy, failure } = useAction();
  return (
    <Modal protect title={t("新建内容")} onClose={close}>
      <div className="team-card">
        {!meeting && !resource && (
          <>
            <div className="team-tabs">
              {formats.map(f=><button key={f} aria-pressed={formatOf(kind)===f}
                onClick={()=>setKind(f==="markdown"?"note":f==="attachment"?"file":"table")}>
                {formatNames()[f]}
              </button>)}
            </div>
            {formatOf(kind)==="markdown"&&<label>文档用途
              <select className="select" value={kind} onChange={e=>setKind(e.target.value as ItemKind)}>
                {kinds.filter(k=>formatOf(k)==="markdown").map(k=><option key={k} value={k}>{names()[k]}</option>)}
              </select>
            </label>}
          </>
        )}
        {(kind === "note" || kind === "meeting") && !text && !title && (
          <CopyNote
            onSelect={(name, body) => {
              setTitle(name);
              resetText(n=>n+1);setText(body);
            }}
          />
        )}
        {kind === "file" && (
          <input
            type="file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              select(f);
              setTitle(f?.name ?? "");
            }}
          />
        )}
        <input
          className="input"
          value={path}
          disabled={resource}
          placeholder={t("文件夹路径（可选）")}
          onChange={(e) => move(e.target.value)}
        />
        <input
          className="input"
          placeholder={t("标题")}
          aria-label={t("标题")}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        {!resource && !meeting && formatOf(kind)==="markdown" && !text.trim() &&
          <SpaceTemplatePicker {...{base,title}} apply={body=>{setText(body);resetText(n=>n+1)}}/>}
        {kind === "table" ? (
          <>
            <CopyTables base={base} saved={saved} />
            <label>
              <input type="checkbox" checked={crm} onChange={(e) => template(e.target.checked)} />{" "}
              {t("使用销售订单模板")}
            </label>
            {!crm ? (
              <label>
                {t("列名，用逗号分隔")}
                <input className="input" value={columns} onChange={(e) => setColumns(e.target.value)} />
              </label>
            ) : (
              <small>
                {crmFields()
                  .map((f) => f.name)
                  .join(" · ")}
              </small>
            )}
          </>
        ) : (
          kind !== "file" && (
            <NetworkNote key={kind+":"+textKey} item={{id:"new",text,kind,rev:0,title:title||"新文档",author:s.actor,modified:0,deleted:0}}
              go={()=>{}} {...{s,base}} change={setText} editing/>
          )
        )}
        {kind === "task" && <TaskFields {...{ s, assignee, assign, due, date }} />}
        <small>{t("请核对正文和元数据。保存后空间成员可读，引用的个人附件不会复制。")}</small>
        {failure}
        <button
          className="btn primary"
          disabled={busy || !title.trim() || (kind === "file" && !file)}
          onClick={() =>
            run(async () => {
              const result = await api<{ id: string }>("POST", base + "/create", {
                kind,
                title: [path.trim().replace(/\/+$/, ""), title.trim()].filter(Boolean).join("/"),
                text: kind === "table" || kind === "file" ? "" : text,
                fields: crm ? crmFields() : columns.split(/[,，]/),
                assignee,
                due,
                bytes: kind === "file" && file ? await encode(file) : undefined,
              });
              saved(result.id);
            })
          }
        >
          {t("保存")}
        </button>
      </div>
    </Modal>
  );
}
function TaskFields({
  s,
  assignee,
  assign,
  due,
  date,
}: {
  s: SpaceData;
  assignee: string;
  assign: (v: string) => void;
  due: string;
  date: (v: string) => void;
}) {
  return (
    <div className="team-line">
      <select
        className="select"
        aria-label={t("负责人")}
        value={assignee}
        onChange={(e) => assign(e.target.value)}
      >
        {s.people
          .filter((p) => p.canEdit)
          .map((p) => (
            <option value={p.id} key={p.id}>
              {p.name}
            </option>
          ))}
      </select>
      <input
        className="input"
        type="date"
        aria-label={t("截止日期")}
        value={due}
        onChange={(e) => date(e.target.value)}
      />
    </div>
  );
}

function Detail({
  onTag,
  base,
  s,
  entry,
  onFiles,
  native,
  counter,
  send,
  exit,
  go,
}: {
  go: (id: string) => void;
  base: string;
  s: SpaceData;
  entry: string;
  onFiles:()=>void;
  onTag?:(tag:string)=>void;
  native: boolean;
  counter: number;
  send: Send;
  exit: () => void;
}) {
  const {
    data: item,
    status,
    refresh,
    update,
  } = useData<Entry>((signal) => api("GET", base + "/detail/" + entry, undefined, { signal }));
  const [task, createTask] = useState(false);
  const [title, rename] = useState<string>();
  const [edit,setEdit]=useState<boolean>();
  const [properties,inspect]=useState(false);
  const [panel,showPanel]=useState<"details"|"discussion">();
  const [initial,restore]=useState<string>();

  const { run, busy, failure } = useAction();
  const { ask, node } = useConfirm();
  useEffect(() => {
    if (counter) refresh();
  }, [counter]);
  // Direct grants have no parent room cursor. Recheck after tab switches
  // and while a shared document is open, including read-only previews.
  useEffect(()=>{
    const check=()=>{ if(!document.hidden) refresh(); };
    document.addEventListener("visibilitychange",check);
    const poll=!s.name ? window.setInterval(check,15000) : undefined;
    return ()=>{document.removeEventListener("visibilitychange",check);window.clearInterval(poll)};
  },[s.name,entry]);
  const [access,manage]=useState(false);
  const [draftTags,changeTags]=useState<string>();
  const effective=item?.documentRole??s.role;
  const rank = effective==="reviewer"?1.5:roles.indexOf(effective),
    editor = rank >= 2,
    admin = rank >= 3;
  useEffect(()=>{ if(item&&!editor)restore(undefined) },[editor,item]);
  const parent=s.name||t("与我共享");
  if(!item)return <><TopBar menu={<button className="icon-btn" aria-label={parent} onClick={exit}><ChevronLeft size={16}/></button>} title={parent}/>{status}</>;
  const folderRole=s.role;
  s={...s,role:effective==="reviewer"?"commenter":effective};
  const submit: Send = async (op, b = {}) => {
    await send(op + "/" + entry, b);
    refresh();
  };
  const download = () =>
    run(async () => {
      const { bytes } = await api<{ bytes: string }>("GET", base + "/file/" + entry);
      const filename = item.title.split("/").at(-1) || "file";
      if (native) post("spaceFile", { bytes, name: filename });
      else saveBlob(new Blob([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))]), filename);
    });
  const upload=async(file:File)=>{
    const name=file.name.replace(/[\/\[\]#|]/g,"_");
    await api<{id:string}>("POST",base+"/create",{kind:"file",title:name,bytes:await encode(file),text:""});
    onFiles();
    return name;
  };
  const fileActions=editor && roles.indexOf(folderRole)>=2 && !item.home && !item.directory && (
        <div className="team-line">
          {title === undefined ? (
            <button className="btn sm" onClick={() => rename(item.title)}>
              {t("重命名或移动")}
            </button>
          ) : (
            <>
              <input
                className="input"
                value={title}
                maxLength={240}
                onChange={(e) => rename(e.target.value)}
                aria-label={t("文件夹路径和标题")}
              />
              <button className="btn sm" onClick={() => rename(undefined)}>
                {t("取消")}
              </button>
              <button
                className="btn sm"
                disabled={busy || !title.trim()}
                onClick={() =>
                  run(async () => {
                    await submit("rename", { title, rev: item.rev });
                    rename(undefined);
                  })
                }
              >
                {t("保存")}
              </button>
            </>
          )}
          {item.kind === "meeting" && (
            <button className="btn" onClick={() => {showPanel(undefined);createTask(true)}}>
              {t("从纪要创建任务")}
            </button>
          )}
        </div>
      );
  const markdown=item.kind!=="file" && item.kind!=="table";
  const actions=(flush?:()=>Promise<boolean>)=><>
    {item.kind!=="table"&&<TeamActivity compact beforeOpen={flush} {...{base,item,s}}/>}
    <button className="icon-btn network-discussion" title={t("讨论")} aria-label={t("讨论")} onClick={()=>showPanel("discussion")}><MessageSquare size={16}/></button>
    <button className="icon-btn" title={t("更多")} aria-label={t("更多")} onClick={async()=>{if(!flush||await flush())showPanel("details")}}><Ellipsis size={17}/></button>
  </>;
  const footer=item.kind === "task" && <Task key={item.rev} {...{ item, s, editor, submit }} />;
  const heading=<NetworkTitle parent={parent} title={item.title} exit={exit}/>;
  return <>
    {status}{node}
    {panel==="details"&&<Modal title={t("文档属性")} onClose={()=>showPanel(undefined)} actions={<button className="btn ghost" onClick={()=>showPanel(undefined)}>{t("关闭")}</button>}>
      <section className="team-card document-properties">
        <strong>{item.title}</strong>
        <button className="btn sm narrow-discussion" onClick={()=>showPanel("discussion")}>{t("讨论")}</button>
        <small>{names()[item.kind]} · {person(s.people,item.author)} · v{item.rev} · {effective==="reviewer"?t("审阅"):permissions()[effective]}</small>
        {!!item.tags?.length&&<div>{item.tags.map(tag=>"#"+tag).join("  ")}</div>}
        <div className="team-line">
          {(admin||s.manager)&&!item.home&&!item.directory&&<button className="btn sm" onClick={()=>{showPanel(undefined);manage(true)}}>{t("文档访问权限")}</button>}
          {!s.demoReader&&item.kind!=="file"&&<button className="btn sm" disabled={busy} onClick={()=>run(async()=>{
            const r=await api<{name:string;content:string}>("GET",base+"/descriptor/"+entry);
            const name=r.name.split("/").at(-1)!;
            const file=new File([r.content],name,{type:item.kind==="table"?"application/json":"text/markdown"});
            if(native)post("spaceFile",{name,bytes:await encode(file)});else saveBlob(file,name);
          })}>{item.kind==="table"?t("导出表格定义（不含记录）"):t("导出含协作记录的 Markdown")}</button>}
        </div>
        {editor&&!item.directory&&roles.indexOf(folderRole)>=2&&item.kind==="table"&&<div className="team-line">
          <input className="input" aria-label={t("标签")} value={draftTags??item.tags?.join(", ")??""} onChange={e=>changeTags(e.target.value)}/>
          <button className="btn sm" disabled={draftTags===undefined||busy} onClick={()=>run(async()=>{await submit("tags",{rev:item.rev,tags:draftTags?.split(/[,，]/).map(x=>x.trim()).filter(Boolean)});changeTags(undefined)})}>{t("保存标签")}</button>
        </div>}
        {markdown&&editor&&(edit??!item.home)&&<button className="btn sm" onClick={()=>{inspect(!properties);showPanel(undefined)}}>{t("属性")}</button>}
        {fileActions}
        {item.home&&(admin||s.manager)&&<Access s={s} admin={admin} send={async(op,b)=>{await send(op,b);refresh()}} back={exit}/>}
        {markdown&&<>
          <div className="team-line">
            <button className="btn" disabled={busy||!item.text} onClick={()=>run(async()=>{
              const name=documentName(item.title,item.kind).split("/").at(-1)||"document.md";
              const md=new File([item.text],name,{type:"text/markdown;charset=utf-8"});
              if(native)post("spaceFile",{name,bytes:await encode(md)});
              else saveBlob(md,name);
            })}>{t("下载 Markdown")}</button>
            {item.kind === "memory" && (
              <>
                <span className="team-tag">{item.approved ? t("已批准") : t("待审核")}</span>
                {admin && (
                  <button className="btn" onClick={() => run(() => submit("approve", { rev: item.rev }))}>
                    {item.approved ? t("取消批准") : t("批准记忆")}
                  </button>
                )}
              </>
            )}

          </div>
          {item.history.length > 1 && (
            <details className="team-card document-versions">
              <summary>{t("历史版本")}</summary>
              {item.history.map((v) => (
                <div key={v.rev} className="team-line">
                  v{v.rev} · {person(s.people, v.author)} · {formatTime(v.modified)}
                  {editor && !item.directory && (
                    <button
                      className="btn sm"
                      onClick={() =>
                        run(async () => {
                          const r = await api<{ text: string }>("GET", base + "/version/" + entry + "/" + v.rev);
                          showPanel(undefined);restore(r.text);setEdit(true);
                        })
                      }
                    >
                      {t("载入为草稿")}
                    </button>
                  )}
                </div>
              ))}
            </details>
          )}
        </>}
      {editor && roles.indexOf(folderRole)>=2 && !item.home && !item.directory && (admin || s.actor === item.author) && (
        <button
          className="btn danger"
          onClick={() =>
            run(async () => {
              if (await ask(t("移入回收站"), { body: item.title, danger: true })) {
                await submit("delete", { rev: item.rev });
                exit();
              }
            })
          }
        >
          {t("移入回收站")}
        </button>
      )}
        {failure}
      </section>
    </Modal>}
    {panel==="discussion"&&<Discussion {...{s,item,submit}} canPost={rank>=1} editor={editor} close={()=>showPanel(undefined)}/>}
      {access&&<DocumentAccess s={s} path={base+"/documentAccess/"+entry} close={()=>manage(false)} done={()=>{refresh();onFiles()}}/>}
      {task && editor && (
        <NewItem
          base={base}
          s={s}
          meeting={item}
          close={() => createTask(false)}
          saved={(id) => {
            go(id);
          }}
        />
      )}
    {!panel&&failure}
    {markdown?(
          <NetworkNote key={initial!==undefined?"restoring":editor?"editable":"readonly"} exit={exit} actions={actions} footer={footer} native={native} properties={properties} closeProperties={()=>inspect(false)} {...{s,base,item,go,refresh,initial,onTag}} upload={roles.indexOf(folderRole)>=2?upload:undefined}
            saved={(rev,text)=>update(previous=>previous && previous.rev<rev?{...previous,rev,text}:previous)}
            editing={(edit??!item.home)&&editor} setEditing={editor?value=>{restore(undefined);setEdit(value)}:undefined}/>
    ):<>
      <TopBar bordered menu={null} title={heading}>{actions()}</TopBar>
      {item.kind==="table"?<TablePage>
        <TeamSheet {...{base,s,item,submit,counter,native}} editor={editor&&!item.directory} admin={admin&&!item.directory}/>
      </TablePage>:<div className="notes-page file-preview">
        <button className="btn" onClick={download}>{t("下载")}</button>
      </div>}
    </>}
  </>;
}

function Task({ item, s, editor, submit }: { item: Entry; s: SpaceData; editor: boolean; submit: Send }) {
  const [assignee, assign] = useState(item.assignee ?? s.actor);
  const [due, date] = useState(item.due ?? "");
  const { run, busy, failure } = useAction();
  return (
    <div className="team-card">
      <strong>
        {person(s.people, item.assignee ?? "")} · {item.due} · {item.done ? t("已完成") : t("待办")}
      </strong>
      {editor && (
        <>
          <TaskFields {...{ s, assignee, assign, due, date }} />
          <div className="team-line">
            {[false, true].map((toggle) => (
              <button
                key={String(toggle)}
                className="btn"
                disabled={busy}
                onClick={() =>
                  run(() =>
                    submit("task", { rev: item.rev, assignee, due, done: toggle ? !item.done : item.done }),
                  )
                }
              >
                {toggle ? (item.done ? t("重新打开") : t("标记完成")) : t("更新任务")}
              </button>
            ))}
          </div>
        </>
      )}
      {failure}
    </div>
  );
}

function Discussion({
  close,item,
  s,
  submit,
  canPost,
  editor,
}: {
  close:()=>void;
  item: Entry;
  s: SpaceData;
  submit: Send;
  canPost: boolean;
  editor: boolean;
}) {
  const [text, change] = useState("");
  const [reply, setReply] = useState("");
  const [mention, notify] = useState("");
  const [sources, include] = useState<string[]>([]);
  const { run, busy, failure } = useAction();
  const send = (op: string) =>
    run(async () => {
      await submit(op, { text, reply, mention, sources });
      change("");
      setReply("");
      notify("");
    });
  const quoted = (id: string) => item.comments.find((c) => c.id === id)?.text.slice(0, 120);
  const dismiss=()=>{if(!busy&&(!text||window.confirm(t("放弃未保存的修改？"))))close()};
  return (
    <Modal title={t("讨论")+" · "+item.comments.length} onClose={dismiss} actions={<button className="btn ghost" disabled={busy} onClick={dismiss}>{t("关闭")}</button>}>
    <section className="team-card document-thread">
      {item.comments.map((c) => (
        <div className="team-message" key={c.id}>
          <div className="team-line">
            <strong>{c.ai ? "AI" : person(s.people, c.author)}</strong>
            {c.mention && <span className="team-tag">@{person(s.people, c.mention)}</span>}
            <small>
              {formatTime(c.created)} {c.resolved ? t("已解决") : ""}
            </small>
          </div>
          {c.reply && <blockquote>{quoted(c.reply)}</blockquote>}
          <p>{c.text}</p>
          <div className="team-line">
            {canPost && (
              <button
                className="btn sm ghost"
                onClick={() => {
                  setReply(c.id);
                  notify(c.author);
                }}
              >
                {t("回复")}
              </button>
            )}
            {editor && (
              <button
                className="btn sm ghost"
                disabled={busy}
                onClick={() => run(() => submit("resolve", { comment: c.id }))}
              >
                {c.resolved ? t("重新打开") : t("解决")}
              </button>
            )}
          </div>
        </div>
      ))}
      {canPost && (
        <>
          {reply && (
            <button
              className="btn"
              onClick={() => {
                setReply("");
                notify("");
              }}
            >
              × {quoted(reply)}
            </button>
          )}
          <textarea
            className="textarea"
            rows={3}
            value={text}
            disabled={busy}
            placeholder={t("写下评论或问题")}
            onChange={(e) => change(e.target.value)}
          />
          {item.kind === "chat" && (
            <details>
              <summary>{t("附上空间资料")}</summary>
              <p className="hint">{t("组织模型将收到最近讨论、已批准的空间记忆及勾选的资料。")}</p>
              {s.items
                .filter((i) => !i.deleted && ["note", "meeting"].includes(i.kind))
                .map((i) => (
                  <label key={i.id}>
                    <input
                      type="checkbox"
                      checked={sources.includes(i.id)}
                      disabled={sources.length >= 5 && !sources.includes(i.id)}
                      onChange={(e) =>
                        include(e.target.checked ? [...sources, i.id] : sources.filter((x) => x !== i.id))
                      }
                    />{" "}
                    {i.title}
                  </label>
                ))}
            </details>
          )}
          {failure}
          <div className="team-line">
            <select
              className="select"
              aria-label={t("提及成员")}
              value={mention}
              onChange={(e) => notify(e.target.value)}
            >
              <option value="">@ {t("成员")}</option>
              {s.people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <button className="btn" disabled={busy || !text.trim()} onClick={() => send("comment")}>
              {t("发表评论")}
            </button>
            {item.kind === "chat" && (
              <button className="btn primary" disabled={busy || !text.trim()} onClick={() => send("ask")}>
                {t("询问团队 AI")}
              </button>
            )}
          </div>
        </>
      )}
    </section>
    </Modal>
  );
}
