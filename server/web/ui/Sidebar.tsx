// 侧栏：上面是主要去处（首页 = 对话式的今日手帐、笔记、日历、对话），中间是最近打开的页面，下面是工具和设置。
// 问答的结论落在页面里，对话本身只是历史索引：全部对话在「对话」页，首页和笔记旁边的对话跟着各自的页面。
import { useEffect, useMemo } from "react";
import { Link, useLocation } from "wouter";
import { SquarePen, Brain, AlarmClock, BarChart3, Settings, Languages, NotebookPen, CalendarDays, FileText, NotebookTabs, MessagesSquare } from "lucide-react";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { useNotes } from "../lib/notes";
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


  const main = [
    { href: "/", label: "今日手帐", icon: NotebookTabs, active: location === "/" || location === "/chat" },
    { href: "/notes", label: "笔记", icon: NotebookPen, active: location.startsWith("/notes") },
    { href: "/calendar", label: "日历", icon: CalendarDays, active: location.startsWith("/calendar") },
    { href: "/chats", label: "对话", icon: MessagesSquare, active: location === "/chats" || location.startsWith("/c/") },
  ];
  const tools = [
    { href: "/translate", label: "翻译", icon: Languages },
    { href: "/memory", label: "记忆", icon: Brain },
    { href: "/tasks", label: "定时任务", icon: AlarmClock },
    { href: "/stats", label: "运行统计", icon: BarChart3 },
    { href: "/settings", label: "设置", icon: Settings },
  ];

  return (
    <aside className={`sidebar ${open ? "open" : ""}`}>
      <div className="sidebar-head">
        <div className="brand"><img src={symbol} alt="" />Ardelva</div>
        <div className="spacer" />
        <button className="icon-btn" onClick={() => navigate("/chat")} aria-label="新话题" title="新话题（记进今日手帐）"><SquarePen size={17} /></button>
      </div>
      <nav className="sidebar-main">
        {main.map(({ href, label, icon: Icon, active }) => (
          <Link key={href} href={href} className={`nav-item ${active ? "active" : ""}`}><Icon size={16} strokeWidth={1.75} />{label}</Link>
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
        {tools.map(({ href, label, icon: Icon }) => (
          <Link key={href} href={href} className={`nav-item ${location.startsWith(href) ? "active" : ""}`}>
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
