// 侧栏：上面是主要去处（对话、笔记、日历；对话旁边显示正在运行的个数），中间是最近打开的页面，下面是工具和设置。
// 右上角「＋ 新建」（⌥N，哪个页面都能用）打开新建页面框，类型里包括今日手帐。
import { useCallback, useEffect, useMemo } from "react";
import { Link, useLocation } from "wouter";
import { Plus, Brain, AlarmClock, BarChart3, Settings, Languages, NotebookPen, CalendarDays, FileText, MessagesSquare } from "lucide-react";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { useNotes } from "../lib/notes";
import { useNewPageRequest } from "../lib/newPage";
import symbol from "../symbol.svg";

const RECENT = 8;

export function Sidebar({ open }: { open: boolean }) {
  const connection = useStore((s) => s.connection);
  const [location, navigate] = useLocation();
  const recentIds = useRecent((s) => s.ids);
  const notes = useNotes((s) => s.notes);
  const notesLoaded = useNotes((s) => s.loaded);
  useEffect(() => { if (!useNotes.getState().loaded) void useNotes.getState().refresh(); }, []);
  const recent = useMemo(() => recentIds.map((id) => notes[id]).filter((n) => n && !n.deleted).slice(0, RECENT), [recentIds, notes]);


  const newPage = useCallback(() => {
    useNewPageRequest.getState().request();
    if (!location.startsWith("/notes")) navigate("/notes");
  }, [location, navigate]);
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
  const main = [
    { href: "/", label: "对话", icon: MessagesSquare, active: location === "/" || location === "/chat" || location === "/chats" || location.startsWith("/c/"), badge: running },
    { href: "/notes", label: "笔记", icon: NotebookPen, active: location.startsWith("/notes") },
    { href: "/calendar", label: "日历", icon: CalendarDays, active: location.startsWith("/calendar") },
  ];
  const tools = [
    { href: "/translate", label: "翻译", icon: Languages, active: location.startsWith("/translate") },
    { href: "/memory", label: "记忆", icon: Brain, active: location.startsWith("/memory") },
    { href: "/tasks", label: "定时任务", icon: AlarmClock, active: location.startsWith("/tasks") },
    { href: "/stats", label: "运行统计", icon: BarChart3, active: location.startsWith("/stats") },
    { href: "/settings", label: "设置", icon: Settings, active: location.startsWith("/settings") },
  ];

  return (
    <aside className={`sidebar ${open ? "open" : ""}`}>
      <div className="sidebar-head">
        <div className="brand"><img src={symbol} alt="" />Ardelva</div>
        <div className="spacer" />
        <button className="btn ghost sm" onClick={newPage} title="新建页面（⌥N）"><Plus size={15} />新建</button>
      </div>
      <nav className="sidebar-main">
        {main.map(({ href, label, icon: Icon, active, badge }) => (
          <Link key={href} href={href} className={`nav-item ${active ? "active" : ""}`}><Icon size={16} strokeWidth={1.75} />{label}
            {!!badge && <span className="nav-badge" title={`${badge} 个对话在运行`}><i className="live-dot" />{badge}</span>}</Link>
        ))}
      </nav>
      <div className="conv-list">
        <div className="conv-group">最近打开</div>
        {notesLoaded && recent.length === 0 && <div className="empty">打开过的页面会列在这里</div>}
        {recent.map((n) => (
          <Link key={n.id} href={`/notes/${n.id}`} className={`conv-item ${location === `/notes/${n.id}` ? "active" : ""}`} title={n.path}>
            <div className="conv-title"><FileText size={12} className="conv-subject" aria-hidden /><span>{n.path.split("/").pop()!.replace(/\.md$/i, "")}</span></div>
          </Link>
        ))}
      </div>
      <nav className="sidebar-nav">
        {tools.map(({ href, label, icon: Icon, active }) => (
          <Link key={href} href={href} className={`nav-item ${active ? "active" : ""}`}>
            <Icon size={16} strokeWidth={1.75} />{label}
          </Link>
        ))}
      </nav>
      <div className={`conn ${connection}`}>
        <i />{connection === "online" ? "已连接" : connection === "connecting" ? "正在连接…" : "连接已断开，正在重试"}
      </div>
    </aside>
  );
}
