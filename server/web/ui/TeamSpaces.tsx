import { DailyPacks } from "./DailyPacks";
import { acceptInvite } from "./OrgIdentity";
import { AttachmentImage } from "./AttachmentImage";
import { imageType } from "../lib/teamImage";
import { NoteIcon } from "./notes/NoteIcon";
import { TeamDocumentMenu } from "./TeamDocumentMenu";
import { taskDocument } from "../../src/org/taskMarkdown";
import { LibraryTabs } from "./notes/LibraryTabs";
import { locateTreeRow } from "./notes/locateTreeRow";
import { FileBreadcrumb } from "./notes/FileBreadcrumb";
import { expandSpacePath, useLibraryTab } from "../lib/libraryNavigation";
import {SpaceTemplatePicker} from "./notes/OrganizationTemplates";
import { directoryOrder } from "../../src/org/spaceTypes";
import {TablePage} from "./TableGrid";
import {cachedFolder,readFolder,type Page} from "../lib/networkFolder";
import {DocumentAccess} from "./DocumentAccess";
import { Link, useLocation, useSearch } from "wouter";
import { useStore } from "../lib/store";
import { CompanyTree, FolderItems, isResource, LocatedDocument, RoomTree } from "./Enterprise";
import { KNOWLEDGE_ID } from "../../src/org/model";
import { KnowledgeAsk } from "./KnowledgeAsk";
import { SpaceHomeOverview } from "./SpaceHomeOverview";
import { TeamAssistant } from "./TeamAssistant";
import { TeamDirectory, SpaceStructure, pathName } from "./TeamDirectory";
import { TeamActivity } from "./TeamActivity";
import { useState, useEffect, useRef, useMemo, useLayoutEffect, type ReactNode } from "react";
import {
  X, Download, Ellipsis, MessageSquare, Users, Trash2, LayoutTemplate, Puzzle, Search, Pencil,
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
import { api, APIError, auth, saveBlob } from "../lib/api";
import { NotesAPI, useNotes } from "../lib/notes";
import { Orgs, type MyOrgs } from "../lib/orgs";
import { lang, t } from "../lib/i18n";
import { TopBar, Modal, formatTime, errorText, useConfirm, askConfirm } from "./common";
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
function useData<T>(read: (s: AbortSignal) => Promise<T>, version: number | string = 0) {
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
  const policy=useData(async signal=>chosen && !demoReader ? Orgs.info(chosen,signal) : null,chosen+"-"+version).data;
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
          {policy && policy.id===org && policy.policies.teamPersonalApi==="on" &&
            (policy.managedServices===false || policy.policies.membersOwnProviders==="on") &&
            <p className="hint">{policy.policies.teamApiPriority==="organization"?t("组织优先"):t("个人优先")} · {t("使用个人 API 时，相关组织资料会发送到你选择的服务商，费用由你承担。")}</p>}
          {data && !paused && data.invites.map((i) => (
            <section className="team-card team-line" key={i.inviteId}>
              <strong>{i.orgName} · {t("邀请你加入")}</strong>
              <button className="btn primary" disabled={busy} onClick={() => run(async () => {
                const r = await acceptInvite(i.orgId, i.inviteId);
                select(r.org.id);
                refresh();
              })}>{t("接受")}</button>
            </section>
          ))}
          {data && !org && (
            <section className="team-card" role="status">
              <h2>{paused ? t("团队空间已暂停") : chosen ? t("当前组织已不可用") : t("与团队共享工作")}</h2>
              <p className="hint">{paused ? t("个人空间仍可使用，请联系管理员了解恢复时间。") :
                chosen && data.orgs.length ? t("请选择其他组织继续。") :
                data.communityAvailable ? t("在「组织」中加入 Ardelva Community，即可阅读和搜索 Ardelva Knowledge 公共库。") :
                data.canCreate ? t("在设置中打开「组织」，创建组织或通过邀请加入。") :
                t("在设置中打开「组织」，通过邀请链接加入，或联系管理员开通。")}</p>
              {!paused && <Link className="btn primary" style={{width:"fit-content"}} href={native?"/enterprise":"/settings#org"}>{t("组织")}</Link>}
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
  const [spaceModal, setSpaceModal] = useState<"create" | "request">();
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
        rooms={enterprise || org===KNOWLEDGE_ID ? data?.spaces : undefined} navigate={open}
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
      {org===KNOWLEDGE_ID && <p className="hint">{t("精选知识库仅供成员阅读，问答使用组织配置的服务。")}</p>}
      {!demoReader && org!==KNOWLEDGE_ID && (
        <div className="team-line">
          <button type="button" className="btn sm primary" onClick={() => setSpaceModal("create")}>
            <Plus size={15} />{t("新建空间")}
          </button>
          <TeamDirectory {...{ base, refresh }} />
          <button type="button" className="btn sm" onClick={() => setSpaceModal("request")}>
            {t("申请访问空间")}
          </button>
        </div>
      )}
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
      {!demoReader && org!==KNOWLEDGE_ID && hits && (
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
      {!demoReader && spaceModal === "create" && (
        <Modal
          title={t("新建空间")}
          onClose={() => { if (!busy) setSpaceModal(undefined); }}
          actions={<>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => setSpaceModal(undefined)}>{t("取消")}</button>
            <button type="submit" form="create-space-form" className="btn primary" disabled={busy || !name.trim()}>
              <Plus size={16} />{t("创建空间")}
            </button>
          </>}
        >
          <form
            id="create-space-form"
            className="app-copy"
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim()) return;
              void run(async () => {
                const s = await api<{ id: string }>("POST", base, { name, all });
                rename("");
                setAll(false);
                setSpaceModal(undefined);
                open(s.id);
              });
            }}
          >
            <input
              className="input"
              autoFocus
              aria-label={t("空间名称")}
              placeholder={t("空间名称")}
              required
              maxLength={100}
              value={name}
              onChange={(e) => rename(e.target.value)}
            />
            <label>
              <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />{" "}
              {t("允许全体组织成员阅读")}
            </label>
          </form>
        </Modal>
      )}
      {!demoReader && spaceModal === "request" && (
        <RequestSpaceModal
          base={base}
          existingRequests={data?.requests ?? []}
          onClose={() => setSpaceModal(undefined)}
          onRequested={() => {
            refresh();
            setSpaceModal(undefined);
          }}
        />
      )}
    </>
  );
}

function RequestSpaceModal({
  base,
  existingRequests,
  onClose,
  onRequested,
}: {
  base: string;
  existingRequests: string[];
  onClose: () => void;
  onRequested: () => void;
}) {
  const [discovered, setDiscovered] = useState<{ spaces: { id: string; name: string; category?: string }[]; requests: string[] } | null>(null);
  const [loadError, setLoadError] = useState("");
  const [filter, setFilter] = useState("");
  const [code, setCode] = useState("");
  const { run, busy, failure } = useAction();

  useEffect(() => {
    const c = new AbortController();
    api<{ spaces: { id: string; name: string; category?: string }[]; requests: string[] }>("GET", base + "/discover", undefined, { signal: c.signal })
      .then((res) => { if (!c.signal.aborted) { setDiscovered(res); setLoadError(""); } })
      .catch((e) => { if (!c.signal.aborted) setLoadError(errorText(e)); });
    return () => c.abort();
  }, [base]);

  const pendingSet = useMemo(() => new Set([...existingRequests, ...(discovered?.requests ?? [])]), [existingRequests, discovered]);
  const q = filter.trim().toLowerCase();
  const spaces = useMemo(
    () => (discovered?.spaces ?? []).filter((sp) => !q || sp.name.toLowerCase().includes(q)),
    [discovered, q],
  );
  const alreadyRequested = !!code && pendingSet.has(code);

  return (
    <Modal
      title={t("申请访问空间")}
      onClose={() => { if (!busy) onClose(); }}
      actions={<>
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button
          type="button"
          className="btn primary"
          disabled={busy || !code || alreadyRequested}
          onClick={() =>
            run(async () => {
              await api("POST", base + "/" + encodeURIComponent(code) + "/request", {});
              onRequested();
            })
          }
        >
          {alreadyRequested ? t("等待审批") : t("申请访问")}
        </button>
      </>}
    >
      {failure}
      <input
        className="input"
        type="search"
        autoFocus
        aria-label={t("按空间名称搜索")}
        placeholder={t("按空间名称搜索")}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {loadError && <p className="error-text" role="alert">{loadError}</p>}
      {!discovered && !loadError && <p className="hint" role="status">{t("正在加载…")}</p>}
      {discovered && (
        <div className="pick-list">
          {spaces.map((sp) => {
            const pending = pendingSet.has(sp.id);
            return (
              <button
                key={sp.id}
                type="button"
                className={code === sp.id ? "active" : ""}
                disabled={busy}
                onClick={() => setCode(sp.id)}
              >
                <b>{sp.name}</b>
                {pending && <small>{t("等待审批")}</small>}
              </button>
            );
          })}
          {spaces.length === 0 && (
            <p className="hint">{q ? t("没有找到") : t("暂无可申请的空间")}</p>
          )}
        </div>
      )}
      <details className="space-code-fallback" style={{ marginTop: 10 }}>
        <summary>{t("输入空间编号")}</summary>
        <input
          className="input"
          style={{ marginTop: 6 }}
          aria-label={t("空间编号")}
          placeholder={t("空间编号")}
          value={code}
          onChange={(e) => setCode(e.target.value.trim())}
        />
      </details>
    </Modal>
  );
}

function CompanyOverview({org,rooms,open}:{org:string;rooms:SpaceHome["spaces"];open:(id:string,item?:string)=>void}){
  const tab=useLibraryTab();
  return <div className="notes-home library-nav room-tree">
    <h1 className="page-title">{t("企业知识库")}</h1>
    <DailyPacks org={org} hideWhenEmpty/>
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
    <p className="page-sub">{templates?t("新建文档时可选择有权访问的企业模板。"):t("有权限的成员可在个人助理中直接使用企业技能，企业更新后自动生效。企业品牌规范默认供全公司使用。")}</p>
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
  const route = useSpaceRoute(native);
  const [localEntry, open] = useState(initial);
  const [target, locate] = useState<string>();
  const treeRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (target && treeRoot.current) return locateTreeRow(treeRoot.current, target, row => row.classList.add("active"));
  }, [target]);
  const entry = native ? localEntry : route.item;
  const [folder, chooseFolder] = useState("");
  const [localTab, setTab] = useState("items");
  const section = native ? localTab : route.tab;
  const [creating, create] = useState(false);
  const overview = org===KNOWLEDGE_ID && !entry && !creating && (!section || section==="items");
  const needSearch = !entry && !creating && (!section || section==="items");
  const roomMeta = rooms?.find((r) => base.endsWith("/" + r.id));
  const cacheScope = roomMeta ? { role: roomMeta.role, version: roomMeta.version } : undefined;
  const cached = useRef<Page | undefined>(undefined);
  const { data, status, refresh } = useData<Page>(async signal => {
    const prev = cached.current ?? (overview ? undefined : cachedFolder(base, cacheScope));
    try {
      const page=await readFolder(base,signal,prev,overview,undefined,cacheScope,needSearch);
      if(!signal.aborted && !page.unchanged && !page.overview)
        window.dispatchEvent(new CustomEvent("folder-items",{detail:{base,page}}));
      if (!signal.aborted) cached.current = page.overview ? undefined : page;
      return page;
    } catch (e) {
      if (!signal.aborted) cached.current = undefined;
      throw e;
    }
  }, [overview ? "overview" : needSearch ? "home" : "folder", roomMeta?.role ?? "", roomMeta?.version ?? ""].join(":"));
  // Do not let editing, document navigation or folder operations use a partial list.
  const s = !overview && data?.overview ? undefined : data;
  const tab = rooms && section === "directory" ? "directory"
    : (s?.demoReader ? ["members"] : ["members","inbox","trash"]).includes(section) ? section : "items";
  const [kind, setKind] = useState("");
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Item[]>();
  useEffect(() => {
    setFound(undefined);
  }, [s?.version, s?.role]);
  const [renamingSpace, setRenamingSpace] = useState(false);
  const [counter, reload] = useState(0);
  const { run, busy, failure } = useAction();
  const { ask, node } = useConfirm();
  useEffect(() => {
    let last = Date.now();
    const focus = (force = false) => {
      if (document.hidden) return;
      const now = Date.now();
      if (!force && now - last < 3000) return;
      last = now;
      refresh();
      reload((n) => n + 1);
    };
    const onEvent = () => focus(false);
    // Spread periodic refreshes when an entire team opens a space together.
    const timer = window.setInterval(() => focus(true), 55000 + Math.random() * 10000);
    window.addEventListener("focus", onEvent);
    document.addEventListener("visibilitychange", onEvent);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onEvent);
      document.removeEventListener("visibilitychange", onEvent);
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
    {target && rooms && <Modal title={t("企业知识库")} onClose={()=>locate(undefined)}
      actions={<button className="btn ghost" onClick={()=>locate(undefined)}>{t("关闭")}</button>}>
      <div ref={treeRoot} className="library-nav located-tree">
        <div data-tree-key="library"><LibraryTabs/></div>
        <LocatedDocument.Provider value={entry}>
          <CompanyTree org={org} rooms={rooms} tab={libraryTab} open={(room,id)=>{
            locate(undefined);
            if (room === s.id) go(id ?? "");
            else navigate(room,id);
          }}/>
        </LocatedDocument.Provider>
      </div>
    </Modal>}
    <Detail tree={rooms ? {rooms,org,onLocate:native ? locate : undefined} : undefined} onTag={filterTag} onFiles={refresh} key={entry} {...{base,s,entry,native,counter,send,exit,go}}/>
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
        {s && <small className="room-members">{permissions()[s.role]} · {t("{n} 位成员", { n: s.people.length })}</small>}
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
      {status ?? (!s && data?.overview && <p role="status">{t("正在加载…")}</p>)}
      {failure}
      {s && (
          <>
            <div className="room-heading">
              <div className="team-line" style={{ gap: 6 }}>
                <h2>{s.name}</h2>
                {s.category !== "common" && !auth.demoReader && !s.demoReader && (s.manager || rank === 4) && (
                  <button
                    type="button"
                    className="icon-btn sm"
                    title={t("重命名空间")}
                    aria-label={t("重命名空间")}
                    onClick={() => setRenamingSpace(true)}
                  >
                    <Pencil size={14} />
                  </button>
                )}
              </div>
              <nav className="team-tabs room-tabs" aria-label={s.name}>
              {[
                ["items", rooms ? t("首页") : t("内容")],
                ...(rooms ? [["directory", t("目录")]] : []),
                ["members", t("成员")],
                ...(s.demoReader || org===KNOWLEDGE_ID ? [] : [["inbox", t("通知")]]),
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
                {org!==KNOWLEDGE_ID && s.role === "owner" && <SpaceStructure key={s.version} {...{ base, s, send }} />}
                <Access {...{ s, send, back, admin: org!==KNOWLEDGE_ID && (admin || !!s.manager), onRename: () => setRenamingSpace(true) }} />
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
                    <KnowledgeAsk key={base} base={base.slice(0,base.lastIndexOf("/"))} room={s} rooms={rooms}
                        welcome={<SpaceHomeOverview
                          spaceName={s.name}
                          curated={org===KNOWLEDGE_ID}
                          overview={s.overview}
                          search={s.search}
                          documents={s.items.filter(item=>!item.deleted&&!isResource(item.title))}
                          tagCount={tags.length}
                          subspaceCount={rooms.filter(r=>r.parent===s.id&&!r.archived).length}
                          readme={org!==KNOWLEDGE_ID && home ? <Homepage {...{s,go,base}} key={home.id} item={home}/> : undefined}
                          onOpenItem={go}
                          onOpenDirectory={dirName=>{
                            if(dirName)expandSpacePath(org,[s.id],[dirName],"files");
                            route.go(route.org,route.space,"","directory");
                            setTab("directory");
                            setQuery("");
                            setFound(undefined);
                          }}
                        />}
                        open={(sid,item)=>sid===s.id?go(item??""):navigate(sid,item)}/>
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

                    {(libraryTab!=="tags"||tag||found) && <div className="library-folder">
                      <FolderItems key={libraryTab} items={list} folderKey={"space/"+org+"/"+s.id}
                        subspaces={found||tag ? [] : rooms.filter(r=>r.parent===s.id&&!r.archived).map(r=>({
                          name:r.name, node:<RoomTree key={"space/"+r.id} s={r} {...{rooms,org}} open={navigate} tab={libraryTab}/>
                        }))}
                        reveal={!!found||!!tag}
                        action={editor&&!found&&!tag?path=><button className="folder-overview folder-trash"
                          disabled={busy} onClick={()=>void trash(path)}
                          title={t("移入回收站")} aria-label={t("删除文件夹「{name}」",{name:path})}><Trash2 size={15}/></button>:undefined}
                        render={(name,i)=>{
                          const Icon=icons[i.kind];
                          return <button className="tree-row" onClick={()=>go(i.id)}>
                            <span className="chev-space"/><NoteIcon icon={i.icon} fallback={Icon} size={16}/><span className="name">{name}</span>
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
                      <NoteIcon icon={i.icon} fallback={Icon} size={18} />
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
            {renamingSpace && s.category !== "common" && !auth.demoReader && !s.demoReader && (s.manager || rank === 4) && (
              <RenameSpaceModal
                s={s}
                onClose={() => setRenamingSpace(false)}
                onSave={async (nextName) => {
                  await send("rename", { name: nextName, version: s.version });
                  setRenamingSpace(false);
                }}
              />
            )}
          </>
        )}
    </>
  );
}

function RenameSpaceModal({
  s,
  onClose,
  onSave,
}: {
  s: SpaceData;
  onClose: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(s.name);
  const { run, busy, failure } = useAction();
  const trimmed = name.trim();
  const submit = () => {
    if (!trimmed || trimmed === s.name || busy) return;
    void run(() => onSave(trimmed));
  };
  return (
    <Modal
      title={t("重命名空间")}
      onClose={() => { if (!busy) onClose(); }}
      actions={<>
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="button" className="btn primary" disabled={busy || !trimmed || trimmed === s.name} onClick={submit}>
          {t("保存")}
        </button>
      </>}
    >
      {failure}
      <label className="field">
        <span>{t("空间名称")}</span>
        <input
          className="input"
          autoFocus
          disabled={busy}
          maxLength={100}
          placeholder={t("空间名称")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
      </label>
    </Modal>
  );
}

function Access({ s, send, back, admin, onRename }: { s: SpaceData; send: Send; back: () => void; admin: boolean; onRename?: () => void }) {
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
            <div className="team-line">
              {!auth.demoReader && !s.demoReader && onRename && (
                <button type="button" className="btn" disabled={busy} onClick={onRename}>
                  {t("重命名空间")}
                </button>
              )}
              <button
                className="btn danger"
                onClick={() =>
                  run(async () => {
                    if (await ask(t("归档空间"), { body: t("归档「{name}」后，普通成员将无法打开空间。内容会保留，所有者或有管理权限的人可以在团队空间列表中恢复。", { name: s.name }), confirm: t("归档空间") })) {
                      await send("archive", { version: s.version });
                      back();
                    }
                  })
                }
              >
                {t("归档空间")}
              </button>
            </div>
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
  const [filter, setFilter] = useState("");
  const notes = useNotes((s) => s.notes);
  const q = filter.trim().toLowerCase();
  const shown = useMemo(
    () =>
      Object.values(notes)
        .filter((n) => n.kind === "md" && !n.deleted && (!q || `${n.title ?? ""} ${n.path}`.toLowerCase().includes(q)))
        .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0)),
    [notes, q],
  );
  return (
    <>
      <button
        type="button"
        disabled={busy}
        className="btn"
        onClick={() =>
          run(async () => {
            await useNotes.getState().refresh();
            const { error } = useNotes.getState();
            if (error) throw new Error(error);
            setFilter("");
            open((v) => !v);
          })
        }
      >
        {t("从个人笔记复制")}
      </button>
      {failure}
      {show && (
        <div>
          <input
            className="input"
            type="search"
            autoFocus
            aria-label={t("搜索个人笔记")}
            placeholder={t("搜索笔记标题或路径")}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="pick-list">
            {shown.map((n) => (
              <button
                key={n.id}
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const { note, content } = await NotesAPI.read(n.id);
                    if (content === null) throw new Error(t("内容不可用"));
                    onSelect(note.title || note.path, content);
                    open(false);
                  })
                }
              >
                <b>{n.title || n.path.split("/").pop()?.replace(/\.md$/i, "") || n.path}</b>
                <small>{n.path}</small>
              </button>
            ))}
            {shown.length === 0 && <p className="hint">{q ? t("没有找到") : t("还没有笔记")}</p>}
          </div>
        </div>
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
  const [text, setText] = useState(meeting ? taskDocument(t("会议纪要") + " · " + meeting.title, { title: meeting.title, assignee: s.actor }, s.people) : "");
  const [crm, template] = useState(false);
  const [columns, setColumns] = useState(t("名称,负责人,状态"));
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
            {formatOf(kind)==="markdown"&&<label>{t("文档用途")}
              <select className="select" value={kind} onChange={e=>{ const kind=e.target.value as ItemKind; setKind(kind); if(kind==="task"){setText(taskDocument(text,{title:title||t("任务"),assignee:s.actor},s.people));resetText(n=>n+1)} }}>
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
function Detail({
  tree,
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
  tree?: { rooms: SpaceHome["spaces"]; org: string; onLocate?: (key:string)=>void };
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
  const [activity,setActivity]=useState(false);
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
  const downloadFile = (file: Item) =>
    run(async () => {
      const { bytes } = await api<{ bytes: string }>("GET", base + "/file/" + file.id);
      const filename = file.title.split("/").at(-1) || "file";
      if (native) post("spaceFile", { bytes, name: filename });
      else saveBlob(new Blob([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))]), filename);
    });
  const download = () => downloadFile(item);
  const upload=async(file:File)=>{
    const name=file.name.replace(/[\/\\[\]#|\r\n]/g,"_");
    const result=await api<{id:string;title:string}>("POST",base+"/create",{
      kind:"file",title:name,attachmentSource:item.id,bytes:await encode(file),text:""
    });
    onFiles();
    return result.title;
  };
  const canUpload = editor && roles.indexOf(folderRole)>=2;
  const attachments = {
    download: downloadFile,
    canDelete: (file:Item) => canUpload && (roles.indexOf(folderRole)>=3 || file.author===s.actor),
    remove: async (file:Item, unlink:()=>Promise<boolean>) => {
      if (!await ask(t("删除附件？"), {danger:true, confirm:t("删除"),
        body:t("移除本页对「{name}」的所有引用。若没有其他文档引用该文件，将它移入回收站。",{name:file.title})})) return;
      await run(async()=>{
        if (!await unlink()) return;
        await send("delete/"+file.id,{rev:file.rev,onlyIfUnused:true});
      });
    },
  };
  const markdown=item.kind!=="file" && item.kind!=="table";
  const actions=(flush?:()=>Promise<boolean>)=><>
    {item.kind!=="table"&&<TeamActivity compact visible={activity} onClose={()=>setActivity(false)} beforeOpen={flush} {...{base,item,s}}/>}
    <button className="icon-btn network-discussion" title={t("讨论")} aria-label={t("讨论")} aria-expanded={panel==="discussion"} onClick={()=>showPanel("discussion")}><MessageSquare size={16}/></button>
    <TeamDocumentMenu {...{item,s,base,editor,flush,download,native}}
      refresh={()=>{refresh();onFiles()}}
      canManage={(admin||!!s.manager)&&!item.home&&!item.directory}
      canOrganize={editor&&roles.indexOf(folderRole)>=2&&!item.home&&!item.directory}
      canDelete={editor&&roles.indexOf(folderRole)>=2&&!item.home&&!item.directory&&(admin||s.actor===item.author)}
      remove={async()=>{const current=await api<Entry>("GET",base+"/detail/"+entry);await submit("delete",{rev:current.rev});exit()}}
      discussion={()=>showPanel("discussion")} activity={()=>setActivity(true)} access={()=>manage(true)}
      properties={()=>{inspect(true);setEdit(true)}} details={()=>showPanel("details")} createTask={()=>createTask(true)}/>
  </>;
  const discussion=panel==="discussion" ? <Discussion key={item.id} {...{s,item,submit,base}} canPost={rank>=1} editor={editor} close={()=>showPanel(undefined)}/> : undefined;
  let breadcrumb: ReactNode;
  if (tree && !isResource(item.title)) {
    const rooms = new Map(tree.rooms.filter(room=>!room.archived).map(room=>[room.id,room]));
    const chain: SpaceHome["spaces"] = [];
    let room = rooms.get(s.id);
    while (room) {
      chain.unshift(room);
      rooms.delete(room.id);
      room = room.parent ? rooms.get(room.parent) : undefined;
    }
    if (chain.length) {
      const file = item.home ? "README.md" : item.filename ?? documentName(item.title,item.kind);
      const parts = [t("企业知识库"), ...chain.map(r=>r.name), ...file.split("/")];
      breadcrumb = <FileBreadcrumb onLocate={tree.onLocate} parts={parts} title={file.split("/").at(-1)!.replace(/\.md$/i,"")}
        reveal={index=>{
          const folder = expandSpacePath(tree.org, chain.slice(0,index).map(r=>r.id),
            parts.slice(chain.length+1,Math.min(index+1,parts.length-1)), item.kind==="table"?"tables":"files");
          return index === parts.length-1 ? item.id : folder;
        }} />;
    }
  }
  const heading=<NetworkTitle breadcrumb={breadcrumb} parent={parent} title={item.title} exit={exit}/>;
  return <>
    {status}{node}
    {panel==="details"&&<Modal title={t("文档属性")} onClose={()=>showPanel(undefined)} actions={<button className="btn ghost" onClick={()=>showPanel(undefined)}>{t("关闭")}</button>}>
      <section className="team-card document-properties">
        <strong>{item.title}</strong>
        <small>{names()[item.kind]} · {person(s.people,item.author)} · v{item.rev} · {effective==="reviewer"?t("审阅"):permissions()[effective]}</small>
        {!!item.tags?.length&&<div>{item.tags.map(tag=>"#"+tag).join("  ")}</div>}
        {editor&&!item.directory&&roles.indexOf(folderRole)>=2&&item.kind==="table"&&<div className="team-line">
          <input className="input" aria-label={t("标签")} value={draftTags??item.tags?.join(", ")??""} onChange={e=>changeTags(e.target.value)}/>
          <button className="btn sm" disabled={draftTags===undefined||busy} onClick={()=>run(async()=>{await submit("tags",{rev:item.rev,tags:draftTags?.split(/[,，]/).map(x=>x.trim()).filter(Boolean)});changeTags(undefined)})}>{t("保存标签")}</button>
        </div>}
        {markdown&&editor&&(edit??!item.home)&&<button className="btn sm" onClick={()=>{inspect(!properties);showPanel(undefined)}}>{t("属性")}</button>}
        {item.home&&(admin||s.manager)&&<Access s={s} admin={admin} send={async(op,b)=>{await send(op,b);refresh()}} back={exit}/>}
        {failure}
      </section>
    </Modal>}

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
          <NetworkNote breadcrumb={breadcrumb} sidePanel={discussion} key={initial!==undefined?"restoring":editor?"editable":"readonly"} exit={exit} actions={actions} native={native} properties={properties} closeProperties={()=>inspect(false)} {...{s,base,item,go,refresh,initial,onTag}} attachments={attachments} upload={canUpload?upload:undefined}
            saved={(rev,text)=>{
              update(previous=>previous && previous.rev<rev?{...previous,rev,text}:previous);
              if (text.includes("[[") || item.text.includes("[[")) onFiles();
            }}
            editing={(edit??!item.home)&&editor} setEditing={editor?value=>{restore(undefined);setEdit(value)}:undefined}/>
    ):<div className="team-document-layout"><div className="team-document-main">
      <TopBar bordered menu={null} title={heading}>{actions()}</TopBar>
      {item.kind==="table"?<TablePage>
        <TeamSheet {...{base,s,item,submit,counter,native}} editor={editor&&!item.directory} admin={admin&&!item.directory}/>
      </TablePage>:<div className="notes-scroll"><div className="notes-page file-preview">
        <h2>{item.title.split("/").at(-1)}</h2>
        {imageType(item.title) && <AttachmentImage key={item.id+":"+item.rev} base={base} id={item.id} path={item.title}/>}
        <div className="file-actions">
          <button className="btn" onClick={download}><Download size={15}/>{t("下载")}</button>
        </div>
      </div></div>}
    </div>{discussion}</div>}
  </>;
}

function Discussion({
  close,item,base,
  s,
  submit,
  canPost,
  editor,
}: {
  close:()=>void;
  base:string;
  item: Entry;
  s: SpaceData;
  submit: Send;
  canPost: boolean;
  editor: boolean;
}) {
  const pane = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    pane.current?.querySelector<HTMLButtonElement>(".discussion-head button")?.focus({preventScroll:true});
    const viewport = window.visualViewport;
    const resize = () => {
      pane.current?.style.setProperty("--discussion-height", `${viewport?.height ?? window.innerHeight}px`);
      pane.current?.style.setProperty("--discussion-top", `${viewport?.offsetTop ?? 0}px`);
    };
    resize();
    viewport?.addEventListener("resize", resize);
    viewport?.addEventListener("scroll", resize);
    return () => {
      viewport?.removeEventListener("resize", resize);
      viewport?.removeEventListener("scroll", resize);
      if (opener?.isConnected) opener.focus({preventScroll:true});
    };
  }, []);
  type Page = Pick<Entry,"comments"|"commentsBefore">;
  const [older,setOlder] = useState<Page & {source:Entry}>();
  const previous = older?.source===item ? older : undefined;
  const cursor = previous ? previous.commentsBefore : item.commentsBefore;
  const anchor = useRef(0);
  const comments = useMemo(()=>[...(previous?.comments ?? []),...item.comments],[previous,item]);
  const byID = useMemo(()=>new Map(comments.map(c=>[c.id,c.text.slice(0,120)])),[comments]);
  useLayoutEffect(() => {
    const el=list.current;
    if (el) el.scrollTop = el.scrollHeight - (previous ? anchor.current : 0);
  }, [comments,previous]);
  async function earlier() {
    if (!cursor) return;
    const page = await api<Page>("GET",base+"/detail/"+item.id+"?commentsBefore="+cursor);
    if (!list.current) return;
    anchor.current = list.current.scrollHeight-list.current.scrollTop;
    setOlder({source:item, comments:[...page.comments,...(previous?.comments??[])],commentsBefore:page.commentsBefore});
  }
  const [text, change] = useState("");
  const [reply, setReply] = useState("");
  const [mention, notify] = useState("");
  const [sources, include] = useState<string[]>([]);
  const { run, busy, failure } = useAction();
  const attempt=useRef<{key:string;id:string} | null>(null);
  function operation(key:string) {
    if (attempt.current?.key!==key) attempt.current={key,id:crypto.randomUUID()};
    return attempt.current.id;
  }
  const send = (op: string) =>
    run(async () => {
      const key=JSON.stringify([item.id,op,text,reply,mention]);
      await submit(op, { text, reply, mention, sources, ...(op==="comment"?{operation:operation(key)}:{}) });
      attempt.current=null;
      change("");
      setReply("");
      notify("");
    });
  const quoted = (id: string) => byID.get(id);
  const dismiss=async()=>{if(!busy&&(!text||await askConfirm(t("放弃未保存的修改？"),{confirm:t("放弃"),danger:true})))close()};
  return (
    <aside ref={pane} className="discussion-pane" aria-label={t("讨论")} onKeyDown={e=>{
      if(e.key==="Escape"){e.stopPropagation();dismiss()}
      if(e.key==="Tab" && window.matchMedia("(max-width: 1000px)").matches){
        const controls=Array.from(pane.current?.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, input:not(:disabled)')??[]).filter(el=>el.getClientRects().length);
        const first=controls[0],last=controls.at(-1);
        if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus()}
        else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus()}
      }
    }}>
      <header className="discussion-head"><MessageSquare size={17}/><strong>{t("讨论")}</strong><span className="discussion-count">{item.commentCount ?? item.comments.length}</span>
        <button className="icon-btn" aria-label={t("关闭")} disabled={busy} onClick={dismiss}><X size={18}/></button>
      </header>
      <div className="discussion-context" title={item.title}>{item.title.split("/").at(-1)}</div>
      <div className="discussion-messages" ref={list}>
      {!item.comments.length && <div className="discussion-empty"><MessageSquare size={28} strokeWidth={1.25}/><p>{t("暂无评论")}</p><small>{t("在下方写下评论或问题，开始讨论。")}</small></div>}
      {cursor && <button type="button" className="btn sm ghost" disabled={busy} onClick={()=>run(earlier)}>{t("查看更早的消息")}</button>}
      {comments.map((c) => (
        <div className="team-message" key={c.id}>
          <div className="team-line">
            <strong>{c.ai ? "AI" : person(s.people, c.author)}</strong>
            {c.mention && <span className="team-tag">@{person(s.people, c.mention)}</span>}
            <small>
              {formatTime(c.created)} {c.resolved ? t("已解决") : ""}
            </small>
          </div>
          {c.reply && <blockquote>{quoted(c.reply) ?? c.quoted}</blockquote>}
          <p>{c.text}</p>
          <div className="team-line">
            {canPost && (
              <button
                className="btn sm ghost"
                onClick={() => {
                  setReply(c.id);
                  notify(c.author);
                  input.current?.focus();
                }}
              >
                {t("回复")}
              </button>
            )}
            {editor && (
              <button
                className="btn sm ghost"
                disabled={busy}
                onClick={() => run(() => submit("resolve", { comment:c.id, resolved:!c.resolved, version:c.version??0, operation:operation(JSON.stringify([item.id,c.id,c.version])) }))}
              >
                {c.resolved ? t("重新打开") : t("解决")}
              </button>
            )}
          </div>
        </div>
      ))}
      </div>
      {canPost && (
        <div className="discussion-composer">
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
            ref={input}
            aria-label={t("写下评论或问题")}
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
              <p className="hint">{t("当前模型将收到最近讨论、已批准的空间记忆及勾选的资料。")}</p>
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
            <button className="btn primary" disabled={busy || !text.trim()} onClick={() => send("comment")}>
              {t("发表评论")}
            </button>
            {item.kind === "chat" && (
              <button className="btn primary" disabled={busy || !text.trim()} onClick={() => send("ask")}>
                {t("询问团队 AI")}
              </button>
            )}
          </div>
        </div>
      )}
      {!canPost && <div className="discussion-readonly">{t("你有此文档的阅读权限，可以查看讨论。")}</div>}
    </aside>
  );
}
