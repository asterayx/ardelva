// 侧栏：上面是主要去处（对话、笔记、计划；对话旁边显示正在运行的个数），中间是最近打开的笔记和对话（图标区分），下面是工具和设置。
// ⌥N（哪个页面都能用）打开新建页面框；新建对话、新建页面各在对话页和笔记页里。
import { useCallback, useEffect, useMemo } from "react";
import { Link, useLocation } from "wouter";
import { Brain, AlarmClock, BarChart3, Settings, Languages, NotebookPen, CalendarCheck, FileText, MessagesSquare, MessageSquare } from "lucide-react";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { useNotes } from "../lib/notes";
import { useNewPageRequest } from "../lib/newPage";
import { t } from "../lib/i18n";
import symbol from "../symbol.svg";

const RECENT = 10;

export function Sidebar({ open }: { open: boolean }) {
  const connection = useStore((s) => s.connection);
  const [location, navigate] = useLocation();
  const recentItems = useRecent((s) => s.items);
  const conversations = useStore((s) => s.conversations);
  const runs = useStore((s) => s.runs);
  const notes = useNotes((s) => s.notes);
  const notesLoaded = useNotes((s) => s.loaded);
  useEffect(() => { if (!useNotes.getState().loaded) void useNotes.getState().refresh(); }, []);
  // 笔记和对话按打开时间混排；删掉的不显示
  const recent = useMemo(() => {
    const byId = new Map(conversations.map((c) => [c.id, c]));
    const out: { key: string; href: string; title: string; tip: string; kind: "note" | "conv"; id: string }[] = [];
    for (const it of recentItems) {
      if (it.kind === "note") {
        const n = notes[it.id];
        if (n && !n.deleted) out.push({ key: `n:${n.id}`, href: `/notes/${n.id}`, title: n.path.split("/").pop()!.replace(/\.md$/i, ""), tip: n.path, kind: "note", id: n.id });
      } else {
        const c = byId.get(it.id);
        if (c) out.push({ key: `c:${c.id}`, href: `/c/${c.id}`, title: c.title || t("新对话"), tip: t("对话：{title}", { title: c.title || t("新对话") }), kind: "conv", id: c.id });
      }
      if (out.length >= RECENT) break;
    }
    return out;
  }, [recentItems, notes, conversations]);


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
    { href: "/", label: t("助理"), icon: MessagesSquare, active: location === "/" || location === "/chat" || location === "/chats" || location.startsWith("/c/"), badge: running },
    { href: "/notes", label: t("知识库"), icon: NotebookPen, active: location.startsWith("/notes") },
    { href: "/plan", label: t("计划"), icon: CalendarCheck, active: location.startsWith("/plan") || location.startsWith("/calendar") },
  ];
  const tools = [
    { href: "/translate", label: t("翻译"), icon: Languages, active: location.startsWith("/translate") },
    { href: "/memory", label: t("记忆"), icon: Brain, active: location.startsWith("/memory") },
    { href: "/tasks", label: t("定时任务"), icon: AlarmClock, active: location.startsWith("/tasks") },
    { href: "/stats", label: t("运行统计"), icon: BarChart3, active: location.startsWith("/stats") },
    { href: "/settings", label: t("设置"), icon: Settings, active: location.startsWith("/settings") },
  ];

  return (
    <aside className={`sidebar ${open ? "open" : ""}`}>
      <div className="sidebar-head">
        <div className="brand"><img src={symbol} alt="" />Ardelva</div>
      </div>
      <nav className="sidebar-main">
        {main.map(({ href, label, icon: Icon, active, badge }) => (
          <Link key={href} href={href} className={`nav-item ${active ? "active" : ""}`}><Icon size={16} strokeWidth={1.75} />{label}
            {!!badge && <span className="nav-badge" title={t("{n} 个对话在运行", { n: badge })}><i className="live-dot" />{badge}</span>}</Link>
        ))}
      </nav>
      <div className="conv-list">
        <div className="conv-group">{t("最近打开")}</div>
        {notesLoaded && recent.length === 0 && <div className="empty">{t("打开过的笔记和对话会列在这里")}</div>}
        {recent.map((r) => (
          <Link key={r.key} href={r.href} className={`conv-item recent-item ${location === r.href ? "active" : ""}`} title={r.tip}>
            <div className="conv-title">
              {r.kind === "note"
                ? <FileText size={13} className="recent-icon" aria-label={t("笔记")} />
                : <MessageSquare size={13} className="recent-icon conv" aria-label={t("对话")} />}
              <span>{r.title}</span>
              {r.kind === "conv" && runs[r.id] && <i className="live-dot" title={t("正在运行")} />}
            </div>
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
        <i />{connection === "online" ? t("已连接") : connection === "connecting" ? t("正在连接…") : t("连接已断开，正在重试")}
      </div>
    </aside>
  );
}
