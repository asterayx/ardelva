import { BrowserFullscreen } from "./BrowserFullscreen";
import { useOriginMismatch } from "./OriginNotice";
import { InspirationButton } from "./notes/InspirationButton";
import { newPersonalTable } from "../lib/libraryNavigation";
import { LibraryNav } from "./notes/LibraryNav";
// 侧栏（同 Claude 桌面版）：最上面一行是 Ardelva 和后退 / 前进；下面三个图标切换知识库、助理、计划，
// 切到哪块就去那块上次停的页面，下面的列表也换成那块的：知识库是新建页面、新建表格、今日手帐、文件树、表格、模板、技能；
// 助理是新对话和最近的对话；计划是今天、日历、待办。打开不属于三块的页面（翻译、记忆、设置……）时侧栏停在原来那块。
// 最下面固定灵感、记忆、定时任务、运行统计、设置。右边缘可以拖动调整宽度。
// ⌥N（哪个页面都能用）打开新建页面框。
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Link, useLocation } from "wouter";
import {
  Brain, History, AlarmClock, BarChart3, Settings, NotebookPen, CalendarCheck, CalendarDays, FileText, MessagesSquare, MessageSquare, Users,
  ChevronDown, ChevronLeft, ChevronRight, Plus, FileUp, FolderPlus, Trash2, Settings2, Table2, SquarePen, Sun, ListTodo, Mail, Pencil,
  type LucideIcon,
} from "lucide-react";
import { NoteIcon } from "./notes/NoteIcon";
import { API, type ConversationSummary } from "../lib/api";
import { useStore } from "../lib/store";
import { useMenuRow } from "./useMenuRow";
import { useRecent } from "../lib/recent";
import {populateTemplates} from "./notes/Templates";
import { useNotes } from "../lib/notes";
import { usePins } from "../lib/pins";
import { openTodayJournal, todayJournalId } from "./MobileTabs";
import { useRunWatch } from "../lib/runWatch";
import { DEFAULT_WIDTH, clampWidth, modeOf, useSidebar, type Mode } from "../lib/sidebar";
import { t } from "../lib/i18n";
import { Modal, errorText, toast, useConfirm, useEscape, useFocusTrap } from "./common";
import { RowMenu, TreeDialogs, treeActions } from "./notes/Tree";
import { inNote, lastConversationHref, noteTitle } from "./Conversations";
import { useImStore } from "../lib/im";
import type { MyOrgs } from "../lib/orgs";

const TeamSidebar = lazy(() => import("./Team").then((m) => ({ default: m.TeamSidebar })));

import symbol from "../symbol.svg";
import { BuildVersions } from "./BuildVersions";

const RECENT = 5;
/// 侧栏里列出的对话个数（其余的在「全部对话」页）
const CONVS = 30;

const modeItems = (): { mode: Mode; label: string; icon: LucideIcon }[] => [
  { mode: "notes", label: t("资料"), icon: NotebookPen },
  { mode: "chats", label: t("助理"), icon: MessagesSquare },
  { mode: "team", label: t("团队"), icon: Users },
  { mode: "plan", label: t("计划"), icon: CalendarCheck },
];

export function Sidebar({ open, demoReader = false, userEmail, mine }: { open: boolean; demoReader?: boolean; userEmail?: string | null; mine?: MyOrgs | null }) {
  const connection = useStore((s) => s.connection);
  const mismatch = useOriginMismatch();
  const [location, navigate] = useLocation();
  const recentItems = useRecent((s) => s.items);
  const rowOf = useMenuRow();
  const [showMore, setShowMore] = useState(false);
  const notesLoaded = useNotes((s) => s.loaded);
  const storedMode = useSidebar((s) => s.mode);
  const mode = storedMode;
  // 记忆、设置、统计等不属于四块：下面的列表停在原来那块，但顶上不高亮任何一块（高亮的是底部那一项）
  const outside = modeOf(location) === null;
  const recentOpen = useSidebar((s) => s.recentOpen);
  const width = useSidebar((s) => s.width);
  const teamUnread = useImStore((s) => s.totalUnread);
  useEffect(() => { if (!useNotes.getState().loaded) void useNotes.getState().refresh(); }, []);
  // Seed on library startup, even when the first URL is /templates or a shared document.
  useEffect(()=>{
    if(!notesLoaded)return;
    let live=true;
    populateTemplates().then(r=>{
      if(live&&r.seeded.length)void useNotes.getState().refresh();
    }).catch(()=>{ /* Retry the next time the library starts. */ });
    return ()=>{live=false};
  },[notesLoaded]);
  // 打开了哪块的页面（链接、推送、后退……）：侧栏跟着切到那块，并记下那块停在哪（/spaces 与今日手帐不覆写「资料」上次落点，和手机底栏一致）
  useEffect(() => {
    const noteId = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
    const skipLast = location === "/spaces" || (!!noteId && noteId === todayJournalId()?.toUpperCase());
    useSidebar.getState().visit(location, { skipLast });
  }, [location]);
  // 几个标签共用打开顺序，先跳过已删除的条目，再截取前五项。
  // 助理那块下面紧接着就是对话列表，「最近打开」里不再重复列对话。
  const recent = useMemo(() => recentItems.map(rowOf).filter((r) => r !== null).filter((r) => mode !== "chats" || r.kind === "note"), [recentItems, rowOf, mode]);

  const newPage = useCallback(() => treeActions.newPage(), []);
  // ⌥N 哪个页面都能新建（浏览器不让网页用 ⌘N，装成应用后 ⌘N 也行）；输入中或有弹窗时不抢快捷键
  useEffect(() => {
    const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "KeyN" || e.shiftKey || e.isComposing) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select, [contenteditable='true'], [contenteditable=''], .cm-editor")) return;
      if (document.querySelector(".modal-scrim, .palette-backdrop, .ctx-menu")) return;
      const alt = e.altKey && !e.metaKey && !e.ctrlKey;
      const cmd = (isMac ? e.metaKey && !e.ctrlKey : (e.metaKey || e.ctrlKey)) && !e.altKey;
      if (alt || cmd) { e.preventDefault(); newPage(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newPage]);

  const running = useStore((s) => {
    let n = 0;
    for (const k in s.runs) if (s.runs[k]) n++;
    return n;
  });
  const activeNote = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const activeConv = /^\/c\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const tools = [
    { href: "/memory", label: t("记忆"), icon: Brain, active: location.startsWith("/memory") },
    { href: "/tasks", label: t("定时任务"), icon: AlarmClock, active: location.startsWith("/tasks") },
    { href: "/stats", label: t("运行统计"), icon: BarChart3, active: location.startsWith("/stats") },
    { href: "/settings", label: t("设置"), icon: Settings, active: location.startsWith("/settings") },
  ];

  /// 点顶上的图标：切到那块，去它上次停的页面（没有就是那块的首页）；已经在那块里时回到那块的首页
  const switchTo = (m: Mode) => {
    const sb = useSidebar.getState();
    const last = sb.lastHref[m];
    const here = sb.mode === m && location === last;
    sb.setMode(m);
    const home = m === "notes" ? "/notes" : m === "team" ? "/team" : m === "plan" ? "/plan" : lastConversationHref(useStore.getState().conversations);
    navigate(here || !last || modeOf(last) !== m ? home : last);
  };

  const openToday = () => openTodayJournal(navigate);
  const pins = usePins((s) => s.items);
  const pinnedNotes = useMemo(() => pins.filter((p) => p.kind === "note").map(rowOf).filter((r) => r !== null), [pins, rowOf]);
  const asideRef = useRef<HTMLElement>(null);
  useEscape(() => useSidebar.getState().setTree(false), open);
  useFocusTrap(asideRef, open);

  return (
    <aside ref={asideRef} tabIndex={open ? -1 : undefined} className={`sidebar ${open ? "open" : ""}`} style={{ ["--sidebar-w" as string]: `${width}px` }}>
      <div className="sidebar-head">
        <div className="brand"><img src={symbol} alt="" />{width >= 248 && "Ardelva"}</div>
        <span className="spacer" />
        <HistoryButtons />
      </div>
      <div className="mode-switch" role="tablist" aria-label={t("主菜单")}>
        {modeItems().map(({ mode: m, label, icon: Icon }) => (
          <button key={m} role="tab" aria-selected={mode === m && !outside} className={mode === m && !outside ? "on" : ""} title={label} aria-label={label}
            onClick={() => switchTo(m)}>
            <span className="mode-icon"><Icon size={17} strokeWidth={1.75} />
              {m === "team" && teamUnread > 0 && <i className="team-tab-badge">{teamUnread > 99 ? "99+" : teamUnread}</i>}
            </span><span>{label}</span>
            {m === "chats" && running > 0 && <i className="live-dot" title={t("{n} 个对话在运行", { n: running })} />}
          </button>
        ))}
      </div>
      <div className="sidebar-scroll">
        {mode !== "team" && <div className="conv-list side-recent shared-recent">
          <button className="side-group-toggle" aria-expanded={recentOpen} onClick={() => {
            setShowMore(false);
            useSidebar.getState().toggleRecent();
          }}>
            {recentOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{t("最近打开")}
          </button>
          {recentOpen && (showMore ? recent : recent.slice(0, RECENT)).map((r) => (
            <Link key={r.key} href={r.href} className={`conv-item recent-item ${(r.kind === "note" ? activeNote : activeConv) === r.id.toUpperCase() ? "active" : ""}`} title={r.tip ?? r.title}>
              <div className="conv-title">
                {r.kind === "note" ? <NoteIcon icon={r.icon} size={13} className="recent-icon" /> : <MessageSquare size={13} className="recent-icon" />}
                <span>{r.title}</span>
              </div>
            </Link>
          ))}
          {recentOpen && notesLoaded && !recent.length && <div className="side-empty">{t("打开过的笔记和对话会列在这里")}</div>}
          {recentOpen && recent.length > RECENT && <button className="side-more" aria-expanded={showMore} onClick={() => setShowMore(!showMore)}>
            {showMore ? t("收起") : t("更多")}
          </button>}
        </div>}
        {mode === "notes" ? <>
          <nav className="sidebar-main">
            <div className="nav-row">
              <button className="nav-item" onClick={newPage} title={t("新建页面（⌥N）")}><Plus size={16} strokeWidth={1.75} /><span className="nav-label">{t("新建页面")}</span></button>
              <span className="nav-actions">
                <RowMenu items={[
                  { label: t("新建文件夹"), icon: FolderPlus, run: () => treeActions.newFolder("") },
                  { label: t("导入文档…"), icon: FileUp, run: () => treeActions.importDocs("") },
              { label: t("最近导入"), icon: History, run: treeActions.recent },
              { label: t("整理历史资料"), icon: FolderPlus, run: treeActions.organizeHistory },
                  { label: t("回收站"), icon: Trash2, run: treeActions.trash },
                  { label: t("笔记设置"), icon: Settings2, run: treeActions.settings },
                ]} />
              </span>
            </div>
            <button className="nav-item" onClick={() => newPersonalTable(navigate)}><Table2 size={16} strokeWidth={1.75} />{t("新建表格")}</button>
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
          <LibraryNav sidebar activeId={activeNote}/>
        </> : mode === "chats" ? <>
          <nav className="sidebar-main">
            <Link href="/chat" className={`nav-item ${location === "/chat" ? "active" : ""}`}><SquarePen size={16} strokeWidth={1.75} />{t("新对话")}</Link>
            <Link href="/chats" className={`nav-item ${location === "/chats" ? "active" : ""}`}><MessageSquare size={16} strokeWidth={1.75} />{t("全部对话")}</Link>
          </nav>
          <SideConversations activeId={activeConv} />
        </> : mode === "team" ? (
          <Suspense fallback={<div className="side-empty">{t("正在加载…")}</div>}>
            <TeamSidebar mine={mine} />
          </Suspense>
        ) : (
          <nav className="sidebar-main">
            {([["/plan", t("今天"), Sun], ["/plan/calendar", t("日历"), CalendarDays], ["/plan/todo", t("待办"), ListTodo], ["/plan/mail", t("邮件"), Mail]] as [string, string, LucideIcon][]).map(([href, label, Icon]) => (
              <Link key={href} href={href} className={`nav-item ${location === href ? "active" : ""}`}><Icon size={16} strokeWidth={1.75} />{label}</Link>
            ))}
          </nav>
        )}
      </div>
      <nav className="sidebar-nav">
        <InspirationButton />
        {tools.filter(tool=>!demoReader || tool.href!=="/settings").map(({ href, label, icon: Icon, active }) => (
          <Link key={href} href={href} title={label} aria-current={active ? "page" : undefined} className={`nav-item ${active ? "active" : ""}`}>
            <Icon size={16} strokeWidth={1.75} /><span>{label}</span>
          </Link>
        ))}
      </nav>
      <div className={`conn ${connection}`}>
        {demoReader ? <>
          <Link href="/settings" className="icon-btn" title={t("设置")} aria-label={t("设置")} aria-current={location.startsWith("/settings")?"page":undefined}><Settings size={16}/></Link>
          <span className="demo-account"><span>{t("演示成员")}</span>{userEmail && <span className="demo-account-email" title={userEmail}>{userEmail}</span>}</span>
        </> : <><i />{connection === "online" ? t("已连接") : mismatch ? t("访问地址不对，连不上（见页面顶部）") : connection === "connecting" ? t("正在连接…") : t("连接已断开，正在重试")}</>}
        <BuildVersions className="conn-ver" />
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
      <BrowserFullscreen />
    </span>
  );
}

/// 属于知识库的页面：文档（笔记）、表格、模板、技能
export const KB_PATHS = ["/notes", "/tables", "/templates", "/skills"];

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
  const [, navigate] = useLocation();
  const all = useStore((s) => s.conversations);
  const pins = usePins((s) => s.items);
  // 置顶的对话单独一组放最上面，下面按天分组时不再重复
  const pinnedIds = useMemo(() => new Set(pins.filter((p) => p.kind === "conv").map((p) => p.id.toUpperCase())), [pins]);
  const pinned = useMemo(() => pins.filter((p) => p.kind === "conv").map((p) => all.find((c) => c.id.toUpperCase() === p.id.toUpperCase())).filter((c) => !!c), [pins, all]);
  const conversations = useMemo(() => all.filter((c) => !pinnedIds.has(c.id.toUpperCase())), [all, pinnedIds]);
  const loaded = useStore((s) => s.listLoaded);
  const runs = useStore((s) => s.runs);
  const unread = useRunWatch((s) => s.unread);
  const [renaming, setRenaming] = useState<{ conv: ConversationSummary; title: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = useConfirm();

  const saveRename = async () => {
    if (!renaming || !renaming.title.trim() || busy) return;
    setBusy(true);
    try {
      const nextTitle = renaming.title.trim();
      await API.rename(renaming.conv.id, nextTitle);
      useStore.getState().upsertConversation({ ...renaming.conv, title: nextTitle });
      setRenaming(null);
    } catch (e) { toast(errorText(e)); }
    finally { setBusy(false); }
  };

  const removeConv = async (c: ConversationSummary) => {
    if (busy) return;
    setBusy(true);
    try {
      const linked = (await API.tasks().catch(() => [])).find((task) => task.convId === c.id);
      let pause = !!linked?.enabled;
      const body = <>
        {t("对话里的附件和生成的文件也会一起删除，无法恢复。")}
        {linked && <p>{t("定时任务「{title}」会获得一个新的空对话。", { title: linked.title })}</p>}
        {linked?.enabled && <label><input type="checkbox" defaultChecked onChange={(e) => { pause = e.target.checked; }} />
          {t("同时停用任务。取消勾选后，任务仍会按计划执行。")}</label>}
      </>;
      if (!(await confirm.ask(t("永久删除这个对话？"), { body, confirm: t("永久删除"), danger: true }))) return;
      await API.remove(c.id, linked ? { taskId: linked.id, taskRevision: String(linked.revision ?? 0), taskAction: pause ? "pause" : "keep" } : undefined);
      useStore.getState().removeConversation(c.id);
      if (c.id.toUpperCase() === activeId) navigate("/", { replace: true });
    } catch (e) { toast(errorText(e)); }
    finally { setBusy(false); }
  };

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
            <div key={c.id} className={`nav-row side-conv-row ${c.id.toUpperCase() === activeId ? "active" : ""}`}>
              <Link href={`/c/${c.id}`} className={`side-conv ${c.id.toUpperCase() === activeId ? "active" : ""}`}
                title={inNote(c) ? t("在「{path}」的助理面板里开始的对话", { path: c.subject!.path }) : c.title || t("新对话")}>
                {runs[c.id] ? <i className="live-dot" title={t("正在运行")} /> : unread[c.id] ? <i className="unread-dot" title={t("有新回复")} /> : <span className="dot-space" />}
                <span className="side-conv-title">{c.title || t("新对话")}</span>
                {inNote(c) && (c.subject!.kind === "table" ? <Table2 size={12} className="side-conv-note" aria-label={c.subject!.path} /> : <FileText size={12} className="side-conv-note" aria-label={noteTitle(c.subject!.path)} />)}
              </Link>
              <span className="nav-actions side-conv-actions">
                <RowMenu items={[
                  { label: t("重命名"), icon: Pencil, run: () => setRenaming({ conv: c, title: c.title || "" }) },
                  { label: t("永久删除"), icon: Trash2, danger: true, run: () => void removeConv(c) },
                ]} />
              </span>
            </div>
          ))}
        </section>
      ))}
      {loaded && all.length > 0 && <Link href="/chats" className="side-more">{t("全部对话…")}</Link>}
      {renaming && (
        <Modal title={t("重命名")} onClose={() => { if (!busy) setRenaming(null); }} actions={<>
          <button className="btn ghost" disabled={busy} onClick={() => setRenaming(null)}>{t("取消")}</button>
          <button className="btn primary" disabled={busy || !renaming.title.trim()} onClick={() => void saveRename()}>{t("保存")}</button>
        </>}>
          <input className="input" autoFocus disabled={busy} value={renaming.title} onChange={(e) => setRenaming({ ...renaming, title: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void saveRename(); } }} />
        </Modal>
      )}
      {confirm.node}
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
    const aside = el.closest<HTMLElement>(".sidebar");
    let latestW = startW;
    el.setPointerCapture(e.pointerId);
    document.body.classList.add("sidebar-resizing");
    const move = (ev: PointerEvent) => {
      latestW = clampWidth(startW + ev.clientX - startX);
      if (aside) aside.style.setProperty("--sidebar-w", `${latestW}px`);
    };
    const up = (ev: PointerEvent) => {
      latestW = clampWidth(startW + ev.clientX - startX);
      useSidebar.getState().setWidth(latestW, true);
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
