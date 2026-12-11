// 侧栏：上面是主要去处（助理、知识库、计划）。「助理」「知识库」旁边有折叠箭头，展开后在下面列出最近的对话 / 知识库文件树；
// 展开一组会收起另一组（按住 ⌥/Alt 点箭头可以两组都展开），展开状态记在本机。点名字照常进那个页面。
// 再下面是「最近打开」的笔记和对话（图标区分，可收起），最下面是工具和设置。右边缘可以拖动调整宽度。
// ⌥N（哪个页面都能用）打开新建页面框；新对话、新页面在两组的标题行上各有一个 ＋。
import { Fragment, useCallback, useEffect, useMemo, useState, type DragEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import {
  Brain, AlarmClock, BarChart3, Settings, Languages, NotebookPen, CalendarCheck, FileText, MessagesSquare, MessageSquare,
  ChevronDown, ChevronRight, Plus, FileUp, FolderPlus, Trash2, Settings2, Table2, LayoutTemplate, Puzzle, type LucideIcon,
} from "lucide-react";
import { NoteIcon } from "./notes/NoteIcon";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { useNotes } from "../lib/notes";
import { useRunWatch } from "../lib/runWatch";
import { DEFAULT_WIDTH, NAV_KEYS, useSidebar, type NavKey, type Section } from "../lib/sidebar";
import { t } from "../lib/i18n";
import { KnowledgeTree, RowMenu, TreeDialogs, treeActions } from "./notes/Tree";
import { inNote, noteTitle } from "./Conversations";
import { Tables, useTablesVersion, type TableMeta } from "../lib/tables";
import symbol from "../symbol.svg";

const RECENT = 10;
/// 侧栏里列出的对话个数（其余的在「全部对话」页）
const CONVS = 20;

/// 线上部署的版本（提交 hash，构建时写进 /version.json）：读不到或没有 git 信息时不显示
let versionPromise: Promise<{ hash: string; builtAt: string } | null> | null = null;
function useBuildVersion() {
  const [v, setV] = useState<{ hash: string; builtAt: string } | null>(null);
  useEffect(() => {
    versionPromise ??= fetch("/version.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    let live = true;
    void versionPromise.then((x) => { if (live && x?.hash) setV(x); });
    return () => { live = false; };
  }, []);
  return v;
}

export function Sidebar({ open }: { open: boolean }) {
  const connection = useStore((s) => s.connection);
  const version = useBuildVersion();
  const [location, navigate] = useLocation();
  const recentItems = useRecent((s) => s.items);
  const conversations = useStore((s) => s.conversations);
  const runs = useStore((s) => s.runs);
  const notes = useNotes((s) => s.notes);
  const notesLoaded = useNotes((s) => s.loaded);
  const expanded = useSidebar((s) => s.expanded);
  const recentOpen = useSidebar((s) => s.recentOpen);
  const width = useSidebar((s) => s.width);
  useEffect(() => { if (!useNotes.getState().loaded) void useNotes.getState().refresh(); }, []);
  // 笔记和对话按打开时间混排；删掉的不显示
  const recent = useMemo(() => {
    const byId = new Map(conversations.map((c) => [c.id, c]));
    const out: { key: string; href: string; title: string; tip: string; kind: "note" | "conv"; id: string; icon?: string }[] = [];
    for (const it of recentItems) {
      if (it.kind === "note") {
        const n = notes[it.id];
        if (n && !n.deleted) out.push({ key: `n:${n.id}`, href: `/notes/${n.id}`, title: n.path.split("/").pop()!.replace(/\.md$/i, ""), tip: n.path, kind: "note", id: n.id, icon: n.icon });
      } else {
        const c = byId.get(it.id);
        if (c) out.push({ key: `c:${c.id}`, href: `/c/${c.id}`, title: c.title || t("新对话"), tip: t("对话：{title}", { title: c.title || t("新对话") }), kind: "conv", id: c.id });
      }
      if (out.length >= RECENT) break;
    }
    return out;
  }, [recentItems, notes, conversations]);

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
  const order = useSidebar((s) => s.order);
  const activeNote = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const activeConv = /^\/c\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const tools = [
    { href: "/translate", label: t("翻译"), icon: Languages, active: location.startsWith("/translate") },
    { href: "/memory", label: t("记忆"), icon: Brain, active: location.startsWith("/memory") },
    { href: "/tasks", label: t("定时任务"), icon: AlarmClock, active: location.startsWith("/tasks") },
    { href: "/stats", label: t("运行统计"), icon: BarChart3, active: location.startsWith("/stats") },
    { href: "/settings", label: t("设置"), icon: Settings, active: location.startsWith("/settings") },
  ];

  return (
    <aside className={`sidebar ${open ? "open" : ""}`} style={{ ["--sidebar-w" as string]: `${width}px` }}>
      <div className="sidebar-head">
        <div className="brand"><img src={symbol} alt="" />Ardelva</div>
      </div>
      <div className="sidebar-scroll">
        <nav className="sidebar-main">
          {order.filter((k) => k !== "translate").map((k) => k === "chats" ? (
            <Fragment key={k}>
              <NavDrag item="chats">
                <NavSection section="conv" href="/" label={t("助理")} icon={MessagesSquare}
                  active={location === "/" || location === "/chat" || location === "/chats" || location.startsWith("/c/")}
                  badge={running ? <span className="nav-badge" title={t("{n} 个对话在运行", { n: running })}><i className="live-dot" />{running}</span> : null}
                  actions={<button className="icon-btn xs" onClick={() => navigate("/chat")} title={t("新对话")} aria-label={t("新对话")}><Plus size={14} /></button>} />
              </NavDrag>
              {expanded.conv && <SideConversations activeId={activeConv} />}
            </Fragment>
          ) : k === "notes" ? (
            <Fragment key={k}>
              <NavDrag item="notes">
                <NavSection section="notes" href="/notes" label={t("知识库")} icon={NotebookPen} active={KB_PATHS.some((p) => location.startsWith(p))}
                  actions={<>
                    <button className="icon-btn xs" onClick={newPage} title={t("新建页面（⌥N）")} aria-label={t("新建页面")}><Plus size={14} /></button>
                    <RowMenu items={[
                      { label: t("新建文件夹"), icon: FolderPlus, run: () => treeActions.newFolder("") },
                      { label: t("导入文档…"), icon: FileUp, run: () => treeActions.importDocs("") },
                      { label: t("回收站"), icon: Trash2, run: treeActions.trash },
                      { label: t("笔记设置"), icon: Settings2, run: treeActions.settings },
                    ]} />
                  </>} />
              </NavDrag>
              {expanded.notes && <>
                <div className="side-group kb-group">{t("文档")}</div>
                <KnowledgeTree activeId={activeNote} />
                <SideTables location={location} />
                <div className="kb-fixed">
                  <Link href="/templates" className={`kb-link ${location.startsWith("/templates") ? "active" : ""}`}><LayoutTemplate size={14} />{t("模板")}</Link>
                  <Link href="/skills" className={`kb-link ${location.startsWith("/skills") ? "active" : ""}`}><Puzzle size={14} />{t("技能")}</Link>
                </div>
              </>}
            </Fragment>
          ) : (
            <NavDrag key={k} item="plan">
              <Link href="/plan" className={`nav-item ${location.startsWith("/plan") || location.startsWith("/calendar") ? "active" : ""}`}>
                <CalendarCheck size={16} strokeWidth={1.75} />{t("计划")}
              </Link>
            </NavDrag>
          ))}
        </nav>
        <div className="conv-list side-recent">
          <button className="side-group-toggle" onClick={() => useSidebar.getState().toggleRecent()} aria-expanded={recentOpen}>
            {recentOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{t("最近打开")}
          </button>
          {recentOpen && notesLoaded && recent.length === 0 && <div className="empty">{t("打开过的笔记和对话会列在这里")}</div>}
          {recentOpen && recent.map((r) => (
            <Link key={r.key} href={r.href} className={`conv-item recent-item ${location === r.href ? "active" : ""}`} title={r.tip}>
              <div className="conv-title">
                {r.kind === "note"
                  ? <NoteIcon icon={r.icon} size={13} className="recent-icon" />
                  : <MessageSquare size={13} className="recent-icon conv" aria-label={t("对话")} />}
                <span>{r.title}</span>
                {r.kind === "conv" && runs[r.id] && <i className="live-dot" title={t("正在运行")} />}
              </div>
            </Link>
          ))}
        </div>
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

const NAV_MIME = "application/x-ardelva-nav";

/// 主菜单顶层的一项：拖到另一项上换位置（顺序记在本机，见 lib/sidebar.ts 的 order）
function NavDrag({ item, children }: { item: NavKey; children: ReactNode }) {
  const [over, setOver] = useState(false);
  const accepts = (e: DragEvent) => e.dataTransfer.types.includes(NAV_MIME);
  return (
    <div className={`nav-drag ${over ? "drop" : ""}`} draggable title={t("拖动调整顺序")}
      onDragStart={(e) => { e.dataTransfer.setData(NAV_MIME, item); e.dataTransfer.effectAllowed = "move"; }}
      onDragOver={(e) => { if (accepts(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const k = e.dataTransfer.getData(NAV_MIME) as NavKey;
        if (!NAV_KEYS.includes(k)) return;
        e.preventDefault();
        useSidebar.getState().moveNav(k, item);
      }}>
      {children}
    </div>
  );
}

/// 主要去处的一行：点名字进页面，双击名字或点箭头展开 / 收起下面的列表（⌥/Alt 可以两组同时展开）
function NavSection({ section, href, label, icon: Icon, active, badge, actions }: {
  section: Section; href: string; label: string; icon: LucideIcon; active: boolean; badge?: ReactNode; actions?: ReactNode;
}) {
  const open = useSidebar((s) => s.expanded[section]);
  const tip = (open ? t("收起") : t("展开")) + t("（按住 ⌥ 点击可同时展开两组）");
  return (
    <div className={`nav-row ${active ? "active" : ""} ${open ? "expanded" : ""}`}>
      <Link href={href} className={`nav-item ${active ? "active" : ""}`} title={t("双击展开 / 收起")}
        onDoubleClick={(e) => { e.preventDefault(); window.getSelection()?.removeAllRanges(); useSidebar.getState().toggle(section, e.altKey); }}><Icon size={16} strokeWidth={1.75} /><span className="nav-label">{label}</span>{badge}</Link>
      {actions && <span className="nav-actions">{actions}</span>}
      <button className="icon-btn xs nav-chev" aria-expanded={open} aria-label={tip} title={tip}
        onClick={(e) => useSidebar.getState().toggle(section, e.altKey)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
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
  const conversations = useStore((s) => s.conversations);
  const loaded = useStore((s) => s.listLoaded);
  const runs = useStore((s) => s.runs);
  const unread = useRunWatch((s) => s.unread);
  const groups = useMemo(() => {
    const out: { label: string; items: typeof conversations }[] = [];
    for (const c of conversations.slice(0, CONVS)) {
      const g = dayGroup(c.updatedAt);
      if (out[out.length - 1]?.label !== g) out.push({ label: g, items: [] });
      out[out.length - 1].items.push(c);
    }
    return out;
  }, [conversations]);
  return (
    <div className="side-convs">
      {loaded && conversations.length === 0 && <div className="side-empty">{t("还没有对话")}</div>}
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
      {loaded && conversations.length > 0 && <Link href="/chats" className="side-more">{t("全部对话…")}</Link>}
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
