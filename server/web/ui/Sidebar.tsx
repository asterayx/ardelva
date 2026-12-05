// 侧栏：上面是主要去处（今日手帐、笔记、日历、对话），中间是最近几个对话，下面是工具和设置。
// 问答的结论落在页面里，对话本身只是历史索引：全部对话在「对话」页。
import { useEffect, useMemo } from "react";
import { Link, useLocation } from "wouter";
import { SquarePen, Brain, AlarmClock, BarChart3, Settings, Languages, NotebookPen, CalendarDays, FileText, NotebookTabs, MessagesSquare, StickyNote } from "lucide-react";
import { useStore } from "../lib/store";
import { useJot } from "../lib/jot";
import { groupConversations } from "./Chats";
import symbol from "../symbol.svg";

const RECENT = 8;

export function Sidebar({ open }: { open: boolean }) {
  const conversations = useStore((s) => s.conversations);
  const loaded = useStore((s) => s.listLoaded);
  const connection = useStore((s) => s.connection);
  const [location, navigate] = useLocation();
  const groups = useMemo(() => groupConversations(conversations.slice(0, RECENT)), [conversations]);

  // ⌘⇧J 在哪个页面都能记一笔
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") { e.preventDefault(); useJot.getState().show(); }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  const main = [
    { href: "/", label: "今日手帐", icon: NotebookTabs, active: location === "/" },
    { href: "/notes", label: "笔记", icon: NotebookPen, active: location.startsWith("/notes") },
    { href: "/calendar", label: "日历", icon: CalendarDays, active: location.startsWith("/calendar") },
    { href: "/chats", label: "对话", icon: MessagesSquare, active: location === "/chats" || location === "/chat" || location.startsWith("/c/") },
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
        <button className="icon-btn" onClick={() => useJot.getState().show()} aria-label="记一笔" title="记一笔到今日手帐（⌘⇧J）"><StickyNote size={17} /></button>
        <button className="icon-btn" onClick={() => navigate("/chat")} aria-label="新对话" title="新对话"><SquarePen size={17} /></button>
      </div>
      <nav className="sidebar-main">
        {main.map(({ href, label, icon: Icon, active }) => (
          <Link key={href} href={href} className={`nav-item ${active ? "active" : ""}`}><Icon size={16} strokeWidth={1.75} />{label}</Link>
        ))}
      </nav>
      <div className="conv-list">
        <div className="conv-group">最近对话</div>
        {loaded && conversations.length === 0 && <div className="empty">还没有对话</div>}
        {groups.flatMap((g) => g.items).map((c) => (
          <Link key={c.id} href={`/c/${c.id}`} className={`conv-item ${location === `/c/${c.id}` ? "active" : ""}`}>
            <div className="conv-title">{c.run && <i className="live-dot" title="正在运行" />}{c.subject && <FileText size={12} className="conv-subject" aria-label="笔记里的对话" />}<span>{c.title || "新对话"}</span></div>
          </Link>
        ))}
        {conversations.length > RECENT && <Link href="/chats" className="conv-more">全部 {conversations.length} 个对话 →</Link>}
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
