import { auth } from "../lib/api";
import { CompanyNav, LibraryFolder } from "./Enterprise";
import { Orgs } from "../lib/orgs";
// 侧栏（同 Claude 桌面版）：最上面一行是 Ardelva 和后退 / 前进；下面三个图标切换知识库、助理、计划，
// 切到哪块就去那块上次停的页面，下面的列表也换成那块的：知识库是新建页面、今日手帐、最近打开的笔记、文件树、表格、模板、技能；
// 助理是新对话和最近的对话；计划是今天、日历、待办。打开不属于三块的页面（翻译、记忆、设置……）时侧栏停在原来那块。
// 最下面固定翻译、记忆、定时任务、运行统计、设置。右边缘可以拖动调整宽度。
// ⌥N（哪个页面都能用）打开新建页面框。
import { useCallback, useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Link, useLocation } from "wouter";
import {
  Users, Brain, AlarmClock, BarChart3, Settings, Languages, NotebookPen, CalendarCheck, CalendarDays, FileText, MessagesSquare, MessageSquare,
  ChevronDown, ChevronLeft, ChevronRight, Plus, FileUp, FolderPlus, Trash2, Settings2, Table2, LayoutTemplate, Puzzle, SquarePen, Sun, ListTodo,
  type LucideIcon,
} from "lucide-react";
import { NoteIcon } from "./notes/NoteIcon";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { useNotes } from "../lib/notes";
import { usePins } from "../lib/pins";
import { openTodayJournal } from "./MobileTabs";
import { useRunWatch } from "../lib/runWatch";
import { DEFAULT_WIDTH, useSidebar, type Mode } from "../lib/sidebar";
import { t } from "../lib/i18n";
import { KnowledgeTree, RowMenu, TreeDialogs, treeActions } from "./notes/Tree";
import { inNote, lastConversationHref, noteTitle } from "./Conversations";
import { Tables, useTablesVersion, type TableMeta } from "../lib/tables";
import symbol from "../symbol.svg";
import { useBuildVersion } from "../lib/version";

const RECENT = 10;
/// 侧栏里列出的对话个数（其余的在「全部对话」页）
const CONVS = 30;

const MODE_ITEMS: { mode: Mode; label: string; icon: LucideIcon }[] = [
  { mode: "notes", label: t("知识库"), icon: NotebookPen },
  { mode: "chats", label: t("助理"), icon: MessagesSquare },
  { mode: "plan", label: t("计划"), icon: CalendarCheck },
];

export function useShowSpaces() {
  const configVersion = useStore((s) => s.configVersion);
  const [showSpaces, setShowSpaces] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    Orgs.mine(c.signal).then((d) => {
      if (!c.signal.aborted) setShowSpaces(d.spacesEnabled !== false && !!(d.orgs.length || d.invites.length));
    }).catch(() => { /* 旧服务器没有组织接口，仍可用个人功能 */ });
    return () => c.abort();
  }, [configVersion]);
  return showSpaces;
}

export function Sidebar({ open, showSpaces }: { open: boolean; showSpaces: boolean }) {
  const connection = useStore((s) => s.connection);
  const version = useBuildVersion();
  const [location, navigate] = useLocation();
  const recentItems = useRecent((s) => s.items);
  const notes = useNotes((s) => s.notes);
  const notesLoaded = useNotes((s) => s.loaded);
  const mode = useSidebar((s) => s.mode);
  const recentOpen = useSidebar((s) => s.recentOpen);
  const width = useSidebar((s) => s.width);
  useEffect(() => { if (!useNotes.getState().loaded) void useNotes.getState().refresh(); }, []);
  // 打开了哪块的页面（链接、推送、后退……）：侧栏跟着切到那块，并记下那块停在哪
  useEffect(() => { useSidebar.getState().visit(location); }, [location]);
  // 最近打开的笔记（对话在「助理」下面按时间列着）；删掉的不显示
  const recent = useMemo(() => {
    const out: { id: string; href: string; title: string; tip: string; icon?: string }[] = [];
    for (const it of recentItems) {
      if (it.kind !== "note") continue;
      const n = notes[it.id];
      if (n && !n.deleted) out.push({ id: n.id, href: `/notes/${n.id}`, title: n.path.split("/").pop()!.replace(/\.md$/i, ""), tip: n.path, icon: n.icon });
      if (out.length >= RECENT) break;
    }
    return out;
  }, [recentItems, notes]);

  const newPage = useCallback(() => treeActions.newPage(), []);
  // ⌥N 哪个页面都能新建（浏览器不让网页用 ⌘N，装成应用后 ⌘N 也行）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "KeyN" || e.shiftKey) return;
      const alt = e.altKey && !e.metaKey && !e.ctrlKey, cmd = (e.metaKey || e.ctrlKey) && !e.altKey;
      if (alt || cmd) { e.preventDefault(); newPage(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newPage]);

  const running = useStore((s) => Object.values(s.runs).filter(Boolean).length);
  const activeNote = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const activeConv = /^\/c\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const tools = [
    ...(showSpaces || location === "/spaces" ? [{ href: "/spaces", label: t("团队空间"), icon: Users, active: location === "/spaces" }] : []),
    { href: "/translate", label: t("翻译"), icon: Languages, active: location.startsWith("/translate") },
    { href: "/memory", label: t("记忆"), icon: Brain, active: location.startsWith("/memory") },
    { href: "/tasks", label: t("定时任务"), icon: AlarmClock, active: location.startsWith("/tasks") },
    { href: "/stats", label: t("运行统计"), icon: BarChart3, active: location.startsWith("/stats") },
    { href: "/settings", label: t("设置"), icon: Settings, active: location.startsWith("/settings") },
  ];

  /// 点顶上的图标：切到那块，去它上次停的页面（没有就是那块的首页）；已经在那块里时回到那块的首页
  const switchTo = (m: Mode) => {
    const sb = useSidebar.getState();
    const here = sb.mode === m && location === sb.lastHref[m];
    sb.setMode(m);
    const home = m === "notes" ? "/notes" : m === "plan" ? "/plan" : lastConversationHref(useStore.getState().conversations);
    navigate(here || !sb.lastHref[m] ? home : sb.lastHref[m]!);
  };

  const openToday = () => openTodayJournal(navigate);
  const pins = usePins((s) => s.items);
  const pinnedNotes = useMemo(() => pins.filter((p) => p.kind === "note").map((p) => notes[p.id]).filter((n) => n && !n.deleted)
    .map((n) => ({ id: n!.id, href: `/notes/${n!.id}`, title: n!.path.split("/").pop()!.replace(/\.md$/i, ""), tip: n!.path, icon: n!.icon })), [pins, notes]);

  return (
    <aside className={`sidebar ${open ? "open" : ""}`} style={{ ["--sidebar-w" as string]: `${width}px` }}>
      <div className="sidebar-head">
        <div className="brand"><img src={symbol} alt="" />Ardelva</div>
        <span className="spacer" />
        <HistoryButtons />
      </div>
      <div className="mode-switch" role="tablist" aria-label={t("主菜单")}>
        {MODE_ITEMS.map(({ mode: m, label, icon: Icon }) => (
          <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? "on" : ""} title={label} aria-label={label}
            onClick={() => switchTo(m)}>
            <Icon size={17} strokeWidth={1.75} /><span>{label}</span>
            {m === "chats" && running > 0 && <i className="live-dot" title={t("{n} 个对话在运行", { n: running })} />}
          </button>
        ))}
      </div>
      <div className="sidebar-scroll">
        {mode === "notes" ? <>
          <nav className="sidebar-main">
            <div className="nav-row">
              <button className="nav-item" onClick={newPage} title={t("新建页面（⌥N）")}><Plus size={16} strokeWidth={1.75} /><span className="nav-label">{t("新建页面")}</span></button>
              <span className="nav-actions">
                <RowMenu items={[
                  { label: t("新建文件夹"), icon: FolderPlus, run: () => treeActions.newFolder("") },
                  { label: t("导入文档…"), icon: FileUp, run: () => treeActions.importDocs("") },
                  { label: t("回收站"), icon: Trash2, run: treeActions.trash },
                  { label: t("笔记设置"), icon: Settings2, run: treeActions.settings },
                ]} />
              </span>
            </div>
            <button className="nav-item" onClick={openToday}><CalendarDays size={16} strokeWidth={1.75} />{t("今日手帐")}</button>
          </nav>
          {pinnedNotes.length > 0 && <div className="conv-list side-recent">
            <div className="side-group-label">{t("已置顶")}</div>
            {pinnedNotes.map((r) => (
              <Link key={r.id} href={r.href} className={`conv-item recent-item ${location === r.href ? "active" : ""}`} title={r.tip}>
                <div className="conv-title"><NoteIcon icon={r.icon} size={13} className="recent-icon" /><span>{r.title}</span></div>
              </Link>
            ))}
          </div>}
          {(!auth.localLibrary||recent.length>0)&&<div className="conv-list side-recent">
            <button className="side-group-toggle" onClick={() => useSidebar.getState().toggleRecent()} aria-expanded={recentOpen}>
              {recentOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{t("最近打开")}
            </button>
            {recentOpen && notesLoaded && recent.length === 0 && <div className="empty">{t("打开过的笔记会列在这里")}</div>}
            {recentOpen && recent.filter((r) => !pins.some((p) => p.kind === "note" && p.id === r.id)).map((r) => (
              <Link key={r.id} href={r.href} className={`conv-item recent-item ${location === r.href ? "active" : ""}`} title={r.tip}>
                <div className="conv-title"><NoteIcon icon={r.icon} size={13} className="recent-icon" /><span>{r.title}</span></div>
              </Link>
            ))}
          </div>}
          <div className="side-kb">
            <LibraryFolder name="个人知识库" storage={auth.localLibrary?"本机":"网络"} initial={!auth.localLibrary||!!activeNote||location.startsWith("/tables")||!showSpaces}>
              <KnowledgeTree activeId={activeNote} />
              <SideTables location={location} />
            </LibraryFolder>
            {showSpaces && <CompanyNav/>}
            <div className="kb-fixed">
              <Link href="/templates" className={`kb-link ${location.startsWith("/templates") ? "active" : ""}`}><LayoutTemplate size={14} />{t("模板")}</Link>
              <Link href="/skills" className={`kb-link ${location.startsWith("/skills") ? "active" : ""}`}><Puzzle size={14} />{t("技能")}</Link>
            </div>
          </div>
        </> : mode === "chats" ? <>
          <nav className="sidebar-main">
            <Link href="/chat" className={`nav-item ${location === "/chat" ? "active" : ""}`}><SquarePen size={16} strokeWidth={1.75} />{t("新对话")}</Link>
            <Link href="/chats" className={`nav-item ${location === "/chats" ? "active" : ""}`}><MessageSquare size={16} strokeWidth={1.75} />{t("全部对话")}</Link>
          </nav>
          <SideConversations activeId={activeConv} />
        </> : (
          <nav className="sidebar-main">
            {([["/plan", t("今天"), Sun], ["/plan/calendar", t("日历"), CalendarDays], ["/plan/todo", t("待办"), ListTodo]] as [string, string, LucideIcon][]).map(([href, label, Icon]) => (
              <Link key={href} href={href} className={`nav-item ${location === href ? "active" : ""}`}><Icon size={16} strokeWidth={1.75} />{label}</Link>
            ))}
          </nav>
        )}
      </div>
      <nav className="sidebar-nav">
        {tools.map(({ href, label, icon: Icon, active }) => (
          <Link key={href} href={href} className={`nav-item ${active ? "active" : ""}`}>
            <Icon size={16} strokeWidth={1.75} />{label}
          </Link>
        ))}
      </nav>
      <div className={`conn ${connection}`}>
        <i />{connection === "online" ? t("已连接") : connection === "connecting" ? t("正在连接…") : t("连接已断开，正在重试")}
        {version && <span className="conn-ver" title={t("版本 {hash}，构建于 {time}", { hash: version.hash, time: new Date(version.builtAt).toLocaleString() })}>{version.hash.slice(0, 7)}</span>}
      </div>
      <ResizeHandle />
      <TreeDialogs />
    </aside>
  );
}

/// 浏览器的 Navigation API（Chromium、Safari 26、Firefox 147 起有）：用来知道能不能后退 / 前进
interface NavigationAPI { canGoBack: boolean; canGoForward: boolean }
const navigationAPI = (): NavigationAPI | undefined => (window as unknown as { navigation?: NavigationAPI }).navigation;

/// 后退 / 前进（同浏览器的，装成应用、没有浏览器按钮时也能用）。地址变了组件会重画，所以每次画时读一下能不能点
function HistoryButtons() {
  useLocation();
  const nav = navigationAPI();
  return (
    <span className="history-btns">
      <button className="icon-btn" disabled={nav ? !nav.canGoBack : false} onClick={() => history.back()} title={t("后退")} aria-label={t("后退")}><ChevronLeft size={17} /></button>
      <button className="icon-btn" disabled={nav ? !nav.canGoForward : false} onClick={() => history.forward()} title={t("前进")} aria-label={t("前进")}><ChevronRight size={17} /></button>
    </span>
  );
}

/// 属于知识库的页面：文档（笔记）、表格、模板、技能
export const KB_PATHS = ["/notes", "/tables", "/templates", "/skills"];

/// 知识库下面的「表格」分组：列出全部表格，标题点进表格首页，＋ 新建
function SideTables({ location }: { location: string }) {
  const version = useTablesVersion((s) => s.list);
  const [list, setList] = useState<TableMeta[] | null>(null);
  const [, navigate] = useLocation();
  useEffect(() => { Tables.list().then((r) => setList(r.tables)).catch(() => setList([])); }, [version]);
  const go = (href: string) => { useSidebar.getState().setDrawer(false); navigate(href); };
  return (
    <div className="side-tables">
      <div className="side-group kb-group kb-group-row">
        <Link href="/tables" className={location === "/tables" ? "active" : ""}>{t("表格")}</Link>
        <button className="icon-btn xs" title={t("新建表格")} aria-label={t("新建表格")} onClick={() => go("/tables?new=1")}><Plus size={13} /></button>
      </div>
      {list && list.length === 0 && <button className="side-empty kb-empty" onClick={() => go("/tables")}>{t("还没有表格")}</button>}
      {list?.map((tb) => (
        <Link key={tb.id} href={`/tables/${tb.id}`} className={`kb-link ${location.startsWith(`/tables/${tb.id}`) ? "active" : ""}`} title={tb.description || tb.name}>
          <Table2 size={14} /><span>{tb.name}</span>
        </Link>
      ))}
    </div>
  );
}

/// 按天分组：今天 / 昨天 / 更早
function dayGroup(ts: number): string {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (ts >= today.getTime()) return t("今天");
  if (ts >= today.getTime() - 86_400_000) return t("昨天");
  return t("更早");
}

/// 侧栏「助理」下面：最近的对话（正在运行的带脉冲点，跑完没看的带未读点），最后一行进全部对话
function SideConversations({ activeId }: { activeId?: string }) {
  const all = useStore((s) => s.conversations);
  const pins = usePins((s) => s.items);
  // 置顶的对话单独一组放最上面，下面按天分组时不再重复
  const pinnedIds = useMemo(() => new Set(pins.filter((p) => p.kind === "conv").map((p) => p.id.toUpperCase())), [pins]);
  const pinned = useMemo(() => pins.filter((p) => p.kind === "conv").map((p) => all.find((c) => c.id.toUpperCase() === p.id.toUpperCase())).filter((c) => !!c), [pins, all]);
  const conversations = useMemo(() => all.filter((c) => !pinnedIds.has(c.id.toUpperCase())), [all, pinnedIds]);
  const loaded = useStore((s) => s.listLoaded);
  const runs = useStore((s) => s.runs);
  const unread = useRunWatch((s) => s.unread);
  const groups = useMemo(() => {
    const out: { label: string; items: typeof conversations }[] = pinned.length ? [{ label: t("已置顶"), items: pinned }] : [];
    for (const c of conversations.slice(0, CONVS)) {
      const g = dayGroup(c.updatedAt);
      if (out[out.length - 1]?.label !== g) out.push({ label: g, items: [] });
      out[out.length - 1].items.push(c);
    }
    return out;
  }, [conversations, pinned]);
  return (
    <div className="side-convs">
      {loaded && all.length === 0 && <div className="side-empty">{t("还没有对话")}</div>}
      {groups.map((g) => (
        <section key={g.label}>
          <div className="side-group">{g.label}</div>
          {g.items.map((c) => (
            <Link key={c.id} href={`/c/${c.id}`} className={`side-conv ${c.id.toUpperCase() === activeId ? "active" : ""}`}
              title={inNote(c) ? t("在「{path}」的助理面板里开始的对话", { path: c.subject!.path }) : c.title || t("新对话")}>
              {runs[c.id] ? <i className="live-dot" title={t("正在运行")} /> : unread[c.id] ? <i className="unread-dot" title={t("有新回复")} /> : <span className="dot-space" />}
              <span className="side-conv-title">{c.title || t("新对话")}</span>
              {inNote(c) && (c.subject!.kind === "table" ? <Table2 size={12} className="side-conv-note" aria-label={c.subject!.path} /> : <FileText size={12} className="side-conv-note" aria-label={noteTitle(c.subject!.path)} />)}
            </Link>
          ))}
        </section>
      ))}
      {loaded && all.length > 0 && <Link href="/chats" className="side-more">{t("全部对话…")}</Link>}
    </div>
  );
}

/// 右边缘：拖动调整侧栏宽度（双击恢复默认）
function ResizeHandle() {
  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX, startW = useSidebar.getState().width;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    document.body.classList.add("sidebar-resizing");
    const move = (ev: PointerEvent) => useSidebar.getState().setWidth(startW + ev.clientX - startX);
    const up = (ev: PointerEvent) => {
      useSidebar.getState().setWidth(startW + ev.clientX - startX, true);
      document.body.classList.remove("sidebar-resizing");
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  return <div className="sidebar-resize" role="separator" aria-orientation="vertical" aria-label={t("拖动调整侧栏宽度")} title={t("拖动调整侧栏宽度（双击恢复默认）")}
    onPointerDown={onDown} onDoubleClick={() => useSidebar.getState().setWidth(DEFAULT_WIDTH, true)} />;
}
