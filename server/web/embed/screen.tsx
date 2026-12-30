import { ConfigSections } from "../ui/ConfigEditors";
import { categories } from "../lib/presets";
import {useEffect,useState} from "react";
import {api} from "../lib/api";
import { initI18n, lang, t } from "../lib/i18n";
import {type CalEvent, type CalSetup} from "../lib/calendar";
import {defaultPrefs} from "../../src/calendar/slots";
import {CalendarPage,EventDialog,newEventFromDraft} from "../ui/Calendar";
import {enableNativeCalendarLibrary,type EventDraft} from "../lib/calendar";
import { NativeWriting } from "./NativeWriting";
import { setLibraryPreferences } from "../lib/libraryNavigation";
import "katex/dist/katex.min.css";
import { OrgPage, OrgSection } from "../ui/Org";
import { TeamSpaces } from "../ui/TeamSpaces";
import { SharePanel } from "../ui/LinkSharing";
// iPhone / iPad / Mac App 里整屏用网页的页面：记忆、定时任务、运行统计、技能、品牌设置、待办。
// 就是网页端的同一个页面（web/ui/*.tsx），原生只留导航栏。待办离线可用（App 用设备上的笔记库回答，见 TodoScreen）；其余的数据都在服务器上：
// /api/… 的请求交给 App（apiBridge.ts），App 带上登录信息转给服务器（Ardelva/Cloud/CloudBridge.swift）；
// 服务器推来的变化（WebSocket 在 App 手里）由 App 调 window.ardelva.changed 告诉页面；
// 跳到别的页面（对话、笔记）交给 App。要加一屏：在 SCREENS 里加一行，原生用 WebScreenView(path:) 打开。
import "../styles.css";
import "./embed.css";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Router, useSearch } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { MemoryPage } from "../ui/Memory";
import { TasksPage } from "../ui/Tasks";
import { StatsPage } from "../ui/Stats";
import { SkillsPage } from "../ui/KnowledgeAdmin";
import { BrandSection } from "../ui/BrandSettings";
import { TodoPanel } from "../ui/notes/Todos";
import { openTask } from "../ui/Plan";
import type { TaskItem } from "../lib/todo";
import { ConfirmHost, ToastHost } from "../ui/common";
import { useStore } from "../lib/store";
import { useNotes, type NoteMeta } from "../lib/notes";
import { DocumentPreview } from "../ui/notes/DocumentPreview";
import { applyLook, post, type Look } from "./bridge";
import { apiChunk, apiEnd, apiReply, apiStart, installFetchShim } from "./apiBridge";
import { nativeClipboard, speechHooks } from "./nativeSpeech";

installFetchShim();

/// 待办（网页「计划 → 待办」的那一页）。离线可用：App 用设备上的笔记库回答 /api/notes/…（server/core/local.ts），笔记的 id 就是路径。
/// 点一条待办：交给 App 打开那篇笔记，光标放到那一行
function TodoScreen({mail = false}: {mail?:boolean}) {
  const open = (task: TaskItem) => openTask((to) => post("nav", { href: to, line: to === `/notes/${task.noteId}` ? task.line : undefined }), task);
  return (
    <div className="page plan-page">
      <div className="plan-single"><TodoPanel key={String(mail)} mail={mail} native onOpen={open} /></div>
    </div>
  );
}

function SpaceScreen() {
  // The native host can open another document in the same WebView.
  return <TeamSpaces key={useSearch()} menu={null} native/>;
}

function LinkScreen() {
  const q = new URLSearchParams(useSearch());
  const kind = q.get("kind");
  const source = q.get("source");
  return <div className="page"><div className="page-inner">
    <SharePanel key={kind + "/" + source} nativeCopy={nativeClipboard.copy}
      target={source && (kind === "note" || kind === "chat" || kind === "table") ? { kind, source } : undefined} />
  </div></div>;
}

// Use the raw query: useSearch decodes escapes before URLSearchParams and corrupts path-based IDs.
function OccurrenceScreen(){
  const query=mem.searchHook();
  const params=new URLSearchParams(query);
  const start=Number(params.get("start")),id=params.get("id");
  const [event,select]=useState<CalEvent>();
  const [error,fail]=useState("");
  useEffect(()=>{
    if(!id)return;
    let live=true;
    api<{events:CalEvent[]}>("GET","/notes/_events?from="+start+"&to="+(start+1)).then(r=>{
      if(!live)return;
      const found=r.events.find(e=>e.id===id);
      if(found)select(found);else fail(t("日程已变化，请刷新"));
    }).catch(e=>{if(live)fail(String(e))});
    return ()=>{live=false};
  },[id,start]);
  // 保存了（/plan/saved）和直接关掉（/plan/done）分开告诉 App：灵感里排出的几个日程，存了一个才接着下一个
  const close=()=>post("nav",{href:"/plan/done"}),saved=()=>post("nav",{href:"/plan/saved"});
  if(error)return <div className="occurrence-screen"><div className="empty"><p className="error-text">{error}</p><button className="btn" onClick={close}>{t("关闭")}</button></div></div>;
  if(id&&!event)return null;
  const setup:CalSetup={accounts:[],calendars:[{id:"internal",account:"internal",name:"Ardelva",remoteId:"internal",color:null,writable:true,enabled:true,busy:true,primary:false}],agentCalendar:"internal",prefs:defaultPrefs,google:false,logs:[]};
  // App 已经把这一屏放在一张面板里：这里用整页的一栏（顶上有关闭按钮），不再套一层带遮罩的网页弹窗
  // draft：助理按一句话排好的日程（App 的灵感、计划），打开时填好，用户确认后存进 Ardelva 日历
  let draft:Partial<EventDraft>|null=null;
  try{draft=params.get("draft")?JSON.parse(params.get("draft")!):null}catch{}
  const fresh=draft&&typeof draft.title==="string"?newEventFromDraft({title:"",allDay:false,location:"",description:"",attendees:[],note:"",...draft}):{new:true as const,start,end:start+3600000,title:params.get("title")??""};
  return <div className="occurrence-screen"><EventDialog panel value={event??fresh} setup={setup} onClose={close} onDone={saved}/></div>;
}

/// 文档（PDF、PPT、PPTX）：和网页知识库里打开文档是同一个页面（翻页、AI 摘要、要点、读书笔记、问这份文件）。
/// 原文由 App 从设备上的笔记库直接给（/api/notes/raw 不经过桥，支持分段读取）；摘要、读书笔记在服务器上，按服务器上的 id 取。
/// 还没同步、离线时只能看原文。「问这份文件」「分享」交给 App
function DocumentScreen() {
  const params = new URLSearchParams(mem.searchHook());
  const path = params.get("path") ?? "";
  const [note, setNote] = useState<NoteMeta | null>(null);
  useEffect(() => {
    let live = true;
    const offline = { id: path, path, kind: "file", rev: 0, hash: "", size: Number(params.get("size")) || 0, mtime: Number(params.get("mtime")) || 0 } as NoteMeta;
    api<{ note: NoteMeta }>("GET", "/notes/file?path=" + encodeURIComponent(path)).then((r) => {
      if (!live) return;
      // 归档（移到建议的文件夹）要核对知识库里的这一份
      useNotes.setState((s) => ({ notes: { ...s.notes, [r.note.id]: r.note } }));
      setNote(r.note);
    }, () => { if (live) setNote(offline); });
    return () => { live = false; };
  }, [path]);
  if (!note) return null;
  return <div className="page document-screen">
    <DocumentPreview key={note.id + note.hash} note={note} ask={() => post("ask", { path })}>
      <div className="file-actions"><button className="btn" onClick={() => post("shareFile", { path })}>{t("分享")}</button></div>
    </DocumentPreview>
  </div>;
}

export const SCREENS: Record<string, () => ReactNode> = {
  "/document": () => <DocumentScreen />,
  "/memory": () => <MemoryPage menu={null} />,
  "/tasks": () => <TasksPage menu={null} />,
  "/stats": () => <StatsPage menu={null} />,
  "/skills": () => <SkillsPage menu={null} />,
  // 设置里的一节（网页设置页的同一个组件）
  "/plan/occurrence":()=>{enableNativeCalendarLibrary();return <OccurrenceScreen/>},
  "/plan/calendar": () => {enableNativeCalendarLibrary();return <div className="page plan-page"><CalendarPage/></div>},
  "/plan/todo": () => <TodoScreen />,
  "/plan/mail": () => <TodoScreen mail />,
  "/enterprise": () => <div className="page"><div className="page-inner"><OrgSection /></div></div>,
  "/spaces": () => <SpaceScreen/>,
  "/links": () => <LinkScreen />,
  "/note-writing": () => <NativeWriting/>,
  "/settings/providers": () => <div className="page"><div className="page-inner"><ConfigSections section="providers" /></div></div>,
  ...Object.fromEntries(categories.map(({ id }) => ["/settings/services/" + id, () =>
    <div className="page"><div className="page-inner"><ConfigSections key={id} section="services" initialCategory={id} /></div></div>])),
  "/settings/brand": () => <div className="page"><div className="page-inner"><BrandSection /></div></div>,
};

const mem = memoryLocation({ path: "/" });
const bare = (path: string) => path.split(/[?#]/)[0];

/// 这一屏以内的地址在这里切换；别的（/c/<id>、/notes/<id> 等）交给 App
function go(to: string, opts?: { replace?: boolean }) {
  if (SCREENS[bare(to)] || /^\/org\/o-[a-z0-9]+$/.test(bare(to))) mem.navigate(to, opts);
  else post("nav", { href: to });
}

const useLocation = (): [string, (to: string, opts?: { replace?: boolean }) => void] => {
  const [path] = mem.hook();
  return [path, go];
};

function App() {
  const [path] = mem.hook();
  const screen = SCREENS[bare(path)];
  return (
    <Router hook={useLocation} searchHook={mem.searchHook}>
      {bare(path).startsWith("/org/") ? <OrgPage id={bare(path).slice(5)} menu={null}/> : screen?.()}
      <ToastHost />
      <ConfirmHost />
    </Router>
  );
}

const mount = () => createRoot(document.getElementById("root")!).render(<App />);
if (lang === "en") void initI18n().then(mount);
else mount();

/// 服务器推来的变化（和 web/lib/sync.ts 里同名的事件一样处理）
const bump = (key: "memoryVersion" | "tasksVersion" | "calendarVersion" | "mailVersion" | "meetingsVersion" | "configVersion") =>
  useStore.setState((s) => ({ [key]: s[key] + 1 }) as Partial<ReturnType<typeof useStore.getState>>);
const CHANGED: Record<string, () => void> = {
  memory: () => bump("memoryVersion"),
  tasks: () => bump("tasksVersion"),
  calendar: () => bump("calendarVersion"),
  mail: () => bump("mailVersion"),
  meeting: () => bump("meetingsVersion"),
  config: () => bump("configVersion"),
  notes: () => void useNotes.getState().refresh(),
};

Object.assign(window, {
  ardelva: {
    /// 显示哪一屏（/memory、/tasks…）
    libraryPreferences: (values:Record<string,string>) => setLibraryPreferences(values,
      (key,value)=>post("libraryPreference",{key,value})),
    go: (path: string) => mem.navigate(path, { replace: true }),
    look: (l: Look) => applyLook(l),
    changed: (kind: string) => CHANGED[kind]?.(),
    apiReply,
    apiStart,
    apiChunk,
    apiEnd,
    ...speechHooks,
  },
});
post("ready");
