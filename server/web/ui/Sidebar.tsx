import { useMemo } from "react";
import { Link, useLocation } from "wouter";
import { SquarePen, Brain, AlarmClock, BarChart3, Settings, Languages, NotebookPen, CalendarDays , FileText } from "lucide-react";
import { useStore } from "../lib/store";
import type { ConversationSummary } from "../lib/api";
import symbol from "../symbol.svg";

function groupOf(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  if (ts >= today.getTime()) return "今天";
  if (ts >= today.getTime() - day) return "昨天";
  if (ts >= today.getTime() - 6 * day) return "最近 7 天";
  if (d.getFullYear() === today.getFullYear()) return `${d.getMonth() + 1} 月`;
  return `${d.getFullYear()} 年`;
}

export function Sidebar({ open }: { open: boolean }) {
  const conversations = useStore((s) => s.conversations);
  const loaded = useStore((s) => s.listLoaded);
  const connection = useStore((s) => s.connection);
  const [location, navigate] = useLocation();

  const groups = useMemo(() => {
    const out: { label: string; items: ConversationSummary[] }[] = [];
    for (const c of conversations) {
      const g = groupOf(c.updatedAt);
      if (out[out.length - 1]?.label !== g) out.push({ label: g, items: [] });
      out[out.length - 1].items.push(c);
    }
    return out;
  }, [conversations]);

  const nav = [
    { href: "/notes", label: "笔记", icon: NotebookPen },
    { href: "/calendar", label: "日历", icon: CalendarDays },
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
        <button className="icon-btn" onClick={() => navigate("/")} aria-label="新对话" title="新对话"><SquarePen size={17} /></button>
      </div>
      <div className="conv-list">
        {loaded && conversations.length === 0 && <div className="empty">还没有对话</div>}
        {groups.map((g) => (
          <div key={g.label}>
            <div className="conv-group">{g.label}</div>
            {g.items.map((c) => (
              <Link key={c.id} href={`/c/${c.id}`} className={`conv-item ${location === `/c/${c.id}` ? "active" : ""}`}>
                <div className="conv-title">{c.run && <i className="live-dot" title="正在运行" />}{c.subject && <FileText size={12} className="conv-subject" aria-label="笔记里的对话" />}<span>{c.title || "新对话"}</span></div>
                {c.preview && <div className="conv-preview">{c.preview}</div>}
              </Link>
            ))}
          </div>
        ))}
      </div>
      <nav className="sidebar-nav">
        {nav.map(({ href, label, icon: Icon }) => (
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
