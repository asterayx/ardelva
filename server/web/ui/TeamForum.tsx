import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { BookOpen, ChevronDown, Ellipsis, MessagesSquare, Search, Shield, Check, ChevronLeft, CircleHelp, Star, List, MessageSquare, Plus, Quote, RefreshCw, Settings, User } from "lucide-react";
import { APIError, newID } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { forumAPI, forumQuery, forumSearch, type ForumDetail,
  type ForumPage, type ForumQuery, type ForumReply, type ForumSettings, type ForumTopic } from "../lib/forum";
import { onTeamPageActive, isTeamPageActive } from "../lib/teamEmbed";
import { Modal, TopBar, errorText, formatTime, toast, useConfirm, useContextMenu, useDraftClose } from "./common";
import { TeamMarkdown } from "./TeamMarkdown";
import { TeamTabs, TeamTitle, teamPath, type TeamScope } from "./TeamNavigation";
import { boardName, useAction, type Scope } from "./forumActions";
import { ForumInbox, ForumReview, PostActions } from "./ForumModeration";
import { Features, FeatureActions, Withdrawals } from "./ForumFeatures";
import "./forum.css";

const filters = [
  ["all", t("全部讨论"), List], ["open", t("待解答"), CircleHelp],
  ["solved", t("已解决"), Check], ["mine", t("我的主题"), User], ["following", t("我的关注"), Star],
] as const;

function author(post: ForumTopic | ForumReply) {
  return post.mine ? t("我") : post.author ? t("成员 {code}", {code:post.author}) : t("已退出成员");
}

export function ForumShortcuts({orgId,readOnly}: {orgId:string;readOnly:boolean}) {
  const {filter} = forumQuery(useSearch());
  return <nav className="forum-shortcuts" aria-label={t("论坛筛选")}>
    {filters.filter(([id])=>!readOnly || (id!=="mine" && id!=="following")).map(([key,label,Icon]) => <Link className={"nav-item" + (filter === key ? " active" : "")}
      key={key} href={teamPath(orgId,"forum")+forumSearch({filter:key})}><Icon size={16} />{label}</Link>)}
  </nav>;
}

function ForumAdmin({api,settings,checkAccess,updated,close}: Scope & {
  updated:(settings:ForumSettings)=>void; close:()=>void;
}) {
  const [name,setName] = useState("");
  const {ask,node} = useConfirm();
  const {busy,error,run} = useAction(checkAccess);
  const toggle = async () => {
    if (settings.enabled && !await ask(t("关闭论坛？"),{
      body:t("所有成员将暂时无法查看和发布讨论。再次开启后可继续访问原有内容。"),danger:true,confirm:t("关闭论坛"),
    })) return;
    void run(() => api.enable(!settings.enabled), result => { updated(result); close(); });
  };
  return <>
    <Modal title={t("论坛设置")} onClose={() => { if (!busy) close(); }} closeButton>
      <p className="hint">{t("启用后，组织成员可以阅读全部版块、发表主题和回复。")}</p>
      <button className={settings.enabled ? "btn danger" : "btn primary"} disabled={busy} onClick={toggle}>
        {settings.enabled ? t("关闭论坛") : t("开启论坛")}
      </button>
      {settings.enabled && <>
        <h4>{t("版块")}</h4>
        <div className="forum-meta">{settings.boards.map(b=><span key={b.id} className="chip">{boardName(b)}</span>)}</div>
        <form className="forum-actions" onSubmit={e=>{
          e.preventDefault();
          if (name.trim()) void run(()=>api.addBoard(name.trim()), result=>{ updated(result); setName(""); });
        }}>
          <input className="input" maxLength={30} value={name} disabled={busy} onChange={e=>setName(e.target.value)}
            aria-label={t("版块名称")} placeholder={t("版块名称")} />
          <button className="btn" disabled={busy || !name.trim()}>{t("添加版块")}</button>
        </form>
      </>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </Modal>
    {node}
  </>;
}

function article(link:string,org:string,space:string) {
  try {
    const url = new URL(link.trim(),location.origin);
    if (url.origin!==location.origin || url.pathname!=="/spaces" ||
        url.searchParams.get("org")!==org || url.searchParams.get("space")!==space) return null;
    return url.searchParams.get("item") || null;
  } catch {return null;}
}

type Draft =
  | { kind:"new"; board:string; link?:string }
  | { kind:"reply"; topic:ForumTopic; quote?:ForumReply }
  | { kind:"edit"; topic:ForumTopic; reply?:ForumReply };

function PostEditor({api,settings,checkAccess,draft,close,saved}: Scope & {
  draft:Draft; close:()=>void; saved:(id?:string)=>void;
}) {
  const editing = draft.kind === "edit" ? draft : null;
  const isTopic = draft.kind === "new" || (editing && !editing.reply);
  const initial = (editing?.reply ?? editing?.topic)?.body ?? "";
  const [title,setTitle] = useState(editing?.topic.title ?? "");
  const [body,setBody] = useState(initial);
  const [board,setBoard] = useState(draft.kind === "new"
    ? settings.boards.find(b=>b.id===draft.board)?.id ?? settings.boards[0]?.id ?? "" : draft.topic.board);
  const [requestId,renew] = useState(newID);
  const [duplicate,setDuplicate] = useState(false);
  const [link,setLink] = useState(draft.kind==="new" ? draft.link ?? "" : "");
  const reference = settings.knowledge && link.trim() ? article(link,api.org,settings.knowledge.space) : undefined;
  const {busy,error,run} = useAction(checkAccess);
  const cancel = useDraftClose(link !== (draft.kind==="new" ? draft.link ?? "" : "") || body !== initial || title !== (editing?.topic.title ?? ""),busy,close);
  const heading = draft.kind === "new" ? t("发起讨论") : editing ? (isTopic ? t("编辑主题") : t("编辑回复")) : t("回复主题");
  const submit = () => {
    if (draft.kind === "new" && !board) return;
    setDuplicate(false);
    if (draft.kind === "new") void run(()=>api.create(board,title,body,requestId,reference || undefined),r=>saved(r.id));
    else if (draft.kind === "reply") void run(()=>api.reply(draft.topic.id,body,requestId,draft.quote?.id,reference || undefined),()=>saved());
    else if (draft.reply) {
      const reply = draft.reply;
      void run(()=>api.editReply(draft.topic.id,reply.id,reply.version,body),()=>saved());
    } else void run(()=>api.editTopic(draft.topic.id,draft.topic.version,title,body),()=>saved());
  };
  const conflict = !editing && !duplicate && error === t("请求编号已使用");
  return <Modal title={heading} onClose={cancel} actions={<>
    <button className="btn ghost" onClick={cancel} disabled={busy}>{t("取消")}</button>
    {conflict ? <button className="btn" onClick={()=>{renew(newID());setDuplicate(true);}}>{t("改为新帖提交")}</button> :
    <button className="btn primary" disabled={busy || reference===null || (draft.kind==="new" && (!board || settings.boards.some(b=>b.id===board && b.mutedUntil>Date.now()))) || !body.trim() || !!isTopic && !title.trim()} onClick={submit}>
      {editing ? t("保存") : isTopic ? t("发布主题") : t("发布回复")}
    </button>}
  </>}>
    {conflict && <p role="alert">{t("上次提交可能已成功。请先核对论坛内容，避免重复发布。")}</p>}
    {draft.kind === "new" && <label className="field">{t("版块")}
      <select className="select" value={board} onChange={e=>setBoard(e.target.value)} disabled={busy}>
        {settings.boards.map(b=><option key={b.id} value={b.id}>{boardName(b)}{b.mutedUntil>Date.now() ? t("（禁言中）") : ""}</option>)}
      </select>
    </label>}
    {isTopic && <label className="field">{t("主题标题")}
      <input className="input" value={title} maxLength={120} onChange={e=>setTitle(e.target.value)} disabled={busy} />
    </label>}
    {draft.kind === "reply" && draft.quote && <blockquote className="forum-quote">{draft.quote.body.slice(0,120)}</blockquote>}
    <label className="field">{t("讨论正文")}
      <textarea rows={7} className="textarea" value={body} maxLength={8000} onChange={e=>setBody(e.target.value)} disabled={busy} />
    </label>
    {settings.knowledge && !editing && <label className="field">{t("关联公共库文档（可选）")}
      <input className="input" placeholder={t("粘贴本组织的公共库文档链接")} value={link} maxLength={2048}
        disabled={busy} onChange={e=>setLink(e.target.value)}/>
      {reference===null && <span className="error-text">{t("请使用本组织的公共库文档链接")}</span>}
    </label>}
    <p className="hint">{t("仅本组织成员可见。支持 Markdown 文本，请勿发布密钥或私人信息。")}</p>
    {editing && editing.topic.accepted && (!editing.reply || editing.topic.accepted === editing.reply.id) &&
      <p className="hint">{t("修改问题或已采纳的回答后，需要重新采纳。")}</p>}
    {!duplicate && !conflict && error && <p className="error-text" role="alert">{error}</p>}
  </Modal>;
}

function ForumManagement(props:Scope & {orgId:string; refresh:()=>void}) {
  const [panel,setPanel] = useState<"features" | "review" | null>(null);
  const menu = useContextMenu();
  const close = () => setPanel(null);
  const actions = [
    ...(props.settings.knowledge ? [{label:t("精选审核"),icon:BookOpen,run:()=>setPanel("features")}] : []),
    {label:t("版块管理"),icon:Shield,run:()=>setPanel("review")},
  ];
  return <>
    {actions.map(({label,icon:Icon,run})=><button key={label} className="btn sm ghost team-desktop-only" onClick={run}>
      <Icon size={15}/>{label}
    </button>)}
    <button className="icon-btn mobile-only" title={t("管理论坛")} aria-label={t("管理论坛")} aria-haspopup="menu"
      aria-expanded={!!menu.node} onClick={e=>menu.open(e.currentTarget,actions)}><Ellipsis size={20}/></button>
    {menu.node}
    {panel==="features" && props.settings.knowledge && <Features {...props} close={close}/>}
    {panel==="review" && <ForumReview {...props} close={close}/>}
  </>;
}

function ForumList({orgId,settings,query,page,actions,create,muted}: {
  orgId:string; settings:ForumSettings; query:ForumQuery; page?:ForumPage; actions:ReactNode; create:ReactNode; muted:number;
}) {
  const [,navigate] = useLocation();
  const [term,setTerm] = useState(query.q);
  const root = teamPath(orgId,"forum");
  const change = (patch: Partial<ForumQuery>) => navigate(root+forumSearch({...query,...patch}));
  const filtered = !!(query.q || query.board || query.filter !== "all");

  return <>
    <div className="forum-head">
      <h2 className="forum-heading">
        {filters.find(([id])=>id===query.filter)?.[1]}
        <ChevronDown className="mobile-only" size={17}/>
        <select className="forum-mobile-filter" aria-label={t("论坛筛选")}
          value={query.filter} onChange={e=>change({filter:e.target.value as ForumQuery["filter"]})}>
          {filters.filter(([id])=>!settings.readOnly || (id!=="mine" && id!=="following")).map(([id,name])=><option key={id} value={id}>{name}</option>)}
        </select>
      </h2>
      {actions}
      {(filtered || !!page?.topics.length) && create}
    </div>
    <div className="forum-tools">
      <select className="select" aria-label={t("版块")} value={query.board} onChange={e=>change({board:e.target.value})}>
        <option value="">{t("全部版块")}</option>
        {settings.boards.map(b=><option value={b.id} key={b.id}>{boardName(b)}</option>)}
      </select>
      <form role="search" onSubmit={e=>{e.preventDefault(); change({q:term.trim()});}}>
        <button className="icon-btn" aria-label={t("搜索")} title={t("搜索")}><Search size={17}/></button>
        <input className="input" type="search" enterKeyHint="search" aria-label={t("搜索讨论")} placeholder={lang==="en" ? t("搜索") : t("搜索讨论")} maxLength={100}
          value={term} onChange={e=>{setTerm(e.target.value); if (!e.target.value && query.q) change({q:""});}} />
      </form>
    </div>
    {!!muted && <p className="hint">{t("本版禁言至 {date}",{date:formatTime(muted)})}</p>}
    {page && (page.topics.length ? <div className="forum-list">
      {page.topics.map(topic=>{
        const board = settings.boards.find(b=>b.id===topic.board);
        return <Link className="forum-row" key={topic.id} href={root+"/"+topic.id+forumSearch(query)}>
          <span className="forum-row-main">
            <span className="forum-meta">
              {board && <span className="chip">{boardName(board)}</span>}
              {topic.pinned && <span className="chip">{t("已置顶")}</span>}
              {topic.locked && <span className="chip">{t("已锁定")}</span>}
              {topic.accepted && <span className="forum-accepted"><Check size={14} />{t("已解决")}</span>}
            </span>
            <strong>{topic.title}</strong>
            <span className="forum-meta">{author(topic)} · {formatTime(topic.updated)}</span>
          </span>
          <span className="forum-count"><MessageSquare size={15} />{t("{n} 条回复",{n:topic.replies})}</span>
        </Link>;
      })}
    </div> : <div className="forum-empty">
      {filtered ? <>
        <Search size={32} aria-hidden="true"/>
        <h3>{t("没有符合条件的讨论")}</h3>
        <Link className="btn" href={root}>{t("清除筛选")}</Link>
      </> : <>
        <div className="forum-illustration" aria-hidden="true"><MessagesSquare size={52} strokeWidth={1.5}/></div>
        <h3>{t("还没有讨论")}</h3>
        {create && <p>{t("提出一个问题，或分享你的经验。")}</p>}
        {create}
      </>}
    </div>)}
  </>;
}

function ForumThread({api,settings,checkAccess,page,edit,refresh}: Scope & {
  page:ForumDetail; edit:(draft:Draft)=>void; refresh:()=>void;
}) {
  const {topic,replies} = page;
  const {busy,error,run} = useAction(checkAccess);
  const board = settings.boards.find(b=>b.id===topic.board);
  const writable = !settings.readOnly && !topic.locked && !(board && board.mutedUntil > Date.now());
  const controls = {api,settings,checkAccess,topic,board,refresh};
  const meta = (post: ForumTopic | ForumReply) => <span className="forum-meta">
    {author(post)} · {formatTime(post.created)}
    {post.version > 1 && <span>{t("已编辑")}</span>}
  </span>;
  return <>
    <article className="team-section-card forum-post">
      <div className="forum-meta">
        {board && <span className="chip">{boardName(board)}</span>}
        {topic.pinned && <span className="chip">{t("已置顶")}</span>}
              {topic.locked && <span className="chip">{t("已锁定")}</span>}
              {topic.accepted && <span className="forum-accepted"><Check size={14}/>{t("已解决")}</span>}
        {meta(topic)}
      </div>
      <h2>{topic.title}</h2>
      <div className="md"><TeamMarkdown forum text={topic.body} /></div>
      {!settings.readOnly && <div className="forum-actions">
        <button className="btn sm" disabled={busy} onClick={()=>void run(()=>api.follow(topic.id,!topic.following),refresh)}>
          <Star size={14}/>{topic.following ? t("取消关注") : t("关注主题")}
        </button>
        <PostActions {...controls} />
      </div>}
      <FeatureActions {...controls} orgId={api.org} key={topic.version}/>
      {topic.mine && writable && <button className="btn sm ghost" onClick={()=>edit({kind:"edit",topic})}>{t("编辑主题")}</button>}
    </article>
    <h3>{t("{n} 条回复",{n:topic.replies})}</h3>
    {error && <p role="alert" className="error-text">{error}</p>}
    {replies.map(reply=>{
      const accepted = topic.accepted === reply.id;
      return <article className="team-section-card forum-post" key={reply.id} id={"forum-"+reply.id} tabIndex={-1}>
        <div className="forum-meta">
          {meta(reply)}
          {accepted && <span className="forum-accepted"><Check size={14}/>{t("已采纳")}</span>}
        </div>
        {reply.quotePreview && <blockquote className="forum-quote">{reply.quotePreview}</blockquote>}
        <div className="md"><TeamMarkdown forum text={reply.body} /></div>
        <FeatureActions {...controls} reply={reply} orgId={api.org} key={reply.version}/>
        {!settings.readOnly && <PostActions {...controls} reply={reply} />}
        {writable && <div className="forum-actions">
          <button className="btn sm ghost" onClick={()=>edit({kind:"reply",topic,quote:reply})}><Quote size={14}/>{t("引用回复")}</button>
          {reply.mine && <button className="btn sm ghost" onClick={()=>edit({kind:"edit",topic,reply})}>{t("编辑回复")}</button>}
          {topic.mine && <button className="btn sm" disabled={busy}
            onClick={()=>void run(()=>api.accept(topic.id,topic.version,accepted ? null : reply.id,reply.version),refresh)}>
            {accepted ? t("取消采纳") : t("采纳回答")}
          </button>}
        </div>}
      </article>;
    })}
  </>;
}

function ForumContent({orgId,topicId,query,...scope}: Scope & {orgId:string; topicId?:string; query:ForumQuery}) {
  const {api,settings,checkAccess} = scope;
  const [,navigate] = useLocation();
  const search = useSearch();
  const [draft,setDraft] = useState<Draft | null>(()=>{
    const ref=new URLSearchParams(search).get("article");
    if (topicId || !settings.knowledge || settings.readOnly || !ref || ref.length>128) return null;
    const link=new URL("/spaces?"+new URLSearchParams({org:orgId,space:settings.knowledge.space,item:ref}),location.origin);
    return {kind:"new",board:query.board,link:link.href};
  });
  const [page,setPage] = useState<ForumPage | ForumDetail>();
  const [error,setError] = useState("");
  const [history,setHistory] = useState([""]);
  const [revision,refresh] = useState(0);
  const cursor = history[history.length-1];
  const focus = new URLSearchParams(useSearch()).get("reply");
  useEffect(()=>{
    if (page && "topic" in page && !cursor && focus)
      document.getElementById("forum-"+focus)?.focus();
  },[page,cursor,focus]);
  const root = teamPath(orgId,"forum");

  useEffect(()=>{
    const controller = new AbortController();
    const {signal} = controller;
    setError("");
    setPage(undefined);
    const request = topicId ? api.detail(topicId,cursor,signal,focus) : api.list(query,cursor,signal);
    request.then(result=>{
      if (!signal.aborted) setPage(result);
    }).catch(e=>{
      if (signal.aborted) return;
      setError(t(errorText(e)));
      if (e instanceof APIError && [403,404].includes(e.status)) checkAccess();
    });
    return () => controller.abort();
  },[api,topicId,query,cursor,revision,checkAccess,focus]);

  const reload = () => refresh(x=>x+1);
  const thread = page && "topic" in page ? page : undefined;
  const next = page?.next;
  const mute = settings.boards.find(b=>b.id===(thread?.topic.board || query.board))?.mutedUntil;
  const muted = mute && mute>Date.now() ? mute : 0;
  const linked = new URLSearchParams(search).has("article");
  const closeDraft = () => {
    setDraft(null);
    if (linked) navigate(root+forumSearch(query),{replace:true});
  };
  const saved = (id?:string) => {
    setDraft(null);
    if (id) navigate(root+"/"+id,{replace:linked});
    else {
      if (next && draft?.kind === "reply") toast(t("回复已发布，可在最后一页查看。"));
      reload();
    }
  };
  return <>
    {topicId ? <div className="team-section-head">
      <Link href={root+forumSearch(query)} className="btn sm ghost"><ChevronLeft size={15}/>{t("返回讨论")}</Link>
      {!!muted && <span className="hint">{t("本版禁言至 {date}",{date:formatTime(muted)})}</span>}
      {!settings.readOnly && !muted && thread && !thread.topic.locked &&
        <button className="btn primary" onClick={()=>setDraft({kind:"reply",topic:thread.topic})}>{t("回复主题")}</button>}
    </div> : <ForumList muted={muted} orgId={orgId} settings={settings} query={query} page={page && "topics" in page ? page : undefined}
      actions={!settings.readOnly && <>
        <ForumInbox {...scope} root={root} />
        {settings.boards.some(b=>b.moderate) && <ForumManagement {...scope} orgId={orgId} refresh={reload}/>}
      </>}
      create={!settings.readOnly && !muted &&
        <button className="btn primary" aria-label={t("发起讨论")} title={t("发起讨论")} onClick={()=>setDraft({kind:"new",board:query.board})}>
          <Plus size={16}/><span>{t("发起讨论")}</span>
        </button>}
    />}
    {error ? <p role="alert" className="error-text">{error} <button className="btn sm" onClick={reload}>{t("重试")}</button></p>
      : !page ? <p role="status" className="hint">{t("正在加载…")}</p>
      : thread && <ForumThread {...scope} page={thread} edit={setDraft} refresh={reload} />}
    {topicId && focus && <Link href={root+"/"+topicId+forumSearch(query)}>{t("从第一条回复开始")}</Link>}
    {(history.length>1 || next) && <div className="forum-actions">
      <button className="btn sm" disabled={history.length===1} onClick={()=>setHistory(h=>h.slice(0,-1))}>{t("上一页")}</button>
      <button className="btn sm" disabled={!next} onClick={()=>next && setHistory(h=>[...h,next])}>{t("下一页")}</button>
    </div>}
    {draft && <PostEditor {...scope} draft={draft} close={closeDraft} saved={saved}/>}
  </>;
}

export function TeamForum({menu,orgId,orgName,orgs,topicId}: TeamScope & {
  menu:ReactNode; topicId?:string;
}) {
  const [,navigate] = useLocation();
  const search = useSearch();
  const query = useMemo(()=>forumQuery(search),[search]);
  const api = useMemo(()=>forumAPI(orgId),[orgId]);
  const [settings,setSettings] = useState<ForumSettings>();
  const [managing,setManaging] = useState(false);
  const [error,setError] = useState("");
  const [revision,refresh] = useState(0);
  const request = useRef<AbortController | null>(null);
  const root = teamPath(orgId,"forum");
  const checkAccess = useCallback(()=>{
    request.current?.abort();
    const controller = request.current = new AbortController();
    setError("");
    api.settings(controller.signal).then(result=>{
      if (controller.signal.aborted) return;
      setSettings(result);
      if (!result.admin) setManaging(false);
    }).catch(e=>{
      if (controller.signal.aborted) return;
      setSettings(undefined);
      setManaging(false);
      setError(t(errorText(e)));
    });
  },[api]);
  useEffect(()=>{
    checkAccess();
    const unsubscribe = onTeamPageActive(()=>{if (isTeamPageActive()) checkAccess();});
    return ()=>{unsubscribe(); request.current?.abort();};
  },[checkAccess,topicId]);
  const reload = () => { checkAccess(); refresh(x=>x+1); };
  const updated = (next:ForumSettings) => {
    request.current?.abort();
    setSettings(next);
    if (!next.enabled) navigate(root);
  };
  return <div className="team-page">
    <TopBar menu={menu} title={<TeamTitle section="forum" orgId={orgId} orgName={orgName} orgs={orgs}/>}>
      <button className="icon-btn" aria-label={t("刷新论坛")} title={t("刷新论坛")} onClick={reload}><RefreshCw size={16}/></button>
      {settings?.admin && <button className="icon-btn" aria-label={t("论坛设置")} title={t("论坛设置")} onClick={()=>setManaging(true)}>
        <Settings size={17}/>
      </button>}
    </TopBar>
    <TeamTabs mobile section="forum" orgId={orgId}/>
    <div className="team-scroll" key={topicId+":"+search+":"+revision}>
      <div className="team-forum">
        {error ? <p className="error-text" role="alert">{error} <button className="btn sm" onClick={reload}>{t("重试")}</button></p>
          : !settings ? <p role="status" className="hint">{t("正在加载…")}</p>
          : !settings.enabled ? <section className="team-section-card forum-closed">
            <MessageSquare size={28} />
            <h2>{t("此组织尚未开启论坛")}</h2>
            <p className="hint">{t("组织管理员可在论坛设置中开启。消息和通讯录仍可使用。")}</p>
            {settings.admin && <button onClick={()=>setManaging(true)} className="btn">{t("管理论坛")}</button>}
            {settings.withdrawals && <Withdrawals api={api} checkAccess={checkAccess}/>}
          </section> : topicId && !/^t-[a-z0-9]{20}$/.test(topicId)
            ? <p className="error-text" role="alert">{t("主题不存在")} <Link href={root}>{t("返回讨论")}</Link></p>
            : <ForumContent api={api} orgId={orgId} topicId={topicId} query={query} settings={settings} checkAccess={checkAccess}/>}
      </div>
    </div>
    {managing && settings?.admin && <ForumAdmin api={api} settings={settings} checkAccess={checkAccess}
      updated={updated} close={()=>setManaging(false)}/>}
  </div>;
}
