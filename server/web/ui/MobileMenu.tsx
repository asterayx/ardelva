// 手机上的主菜单（和 iOS App 的 PhoneMainMenu 一样，见 Ardelva/App/AppSidebar.swift）：
// 点左上角的 Ardelva 图标，页面整体右移露出下面的主菜单；上面是各个去处（大行），下面「最近」是最近的对话和笔记，
// 最下面左边是设置，右边是「新对话」。点页面露出的部分或往左拖关上。桌面上不显示（用左侧栏）。
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "wouter";
import {
  Brain, AlarmClock, BarChart3, Settings, Languages, NotebookPen, CalendarCheck, FileText, MessagesSquare, MessageSquare, Plus, Search, Table2,
  type LucideIcon,
} from "lucide-react";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { useNotes } from "../lib/notes";
import { useRunWatch } from "../lib/runWatch";
import { useSidebar, type NavKey } from "../lib/sidebar";
import { t } from "../lib/i18n";
import { QuickSwitcher } from "./notes/Palette";
import { treeActions } from "./notes/Tree";

const RECENT = 30;

export function MobileMenu({ open }: { open: boolean }) {
  const [location, navigate] = useLocation();
  const conversations = useStore((s) => s.conversations);
  const runs = useStore((s) => s.runs);
  const unread = useRunWatch((s) => s.unread);
  const recentItems = useRecent((s) => s.items);
  const notes = useNotes((s) => s.notes);
  const [search, setSearch] = useState(false);
  const close = () => useSidebar.getState().setDrawer(false);
  const go = (href: string) => { close(); navigate(href); };

  // 最近的对话（按更新时间）和最近打开的笔记（按修改时间）合在一起排
  const recent = useMemo(() => {
    const convs = conversations.slice(0, 20).map((c) => ({ key: `c:${c.id}`, href: `/c/${c.id}`, title: c.title || t("新对话"), at: c.updatedAt, kind: "conv" as const, id: c.id }));
    const ns = recentItems.filter((x) => x.kind === "note").map((x) => notes[x.id]).filter((n) => n && !n.deleted && n.kind === "md").slice(0, 10)
      .map((n) => ({ key: `n:${n!.id}`, href: `/notes/${n!.id}`, title: n!.path.split("/").pop()!.replace(/\.md$/i, ""), at: n!.mtime, kind: "note" as const, id: n!.id }));
    return [...convs, ...ns].sort((a, b) => b.at - a.at).slice(0, RECENT);
  }, [conversations, recentItems, notes]);

  const running = Object.values(runs).filter(Boolean).length;
  const activeConv = /^\/c\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const activeNote = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const order = useSidebar((s) => s.order);
  // 最上面几项按侧栏里拖好的顺序（同一个浏览器里记的顺序）
  const top: Record<NavKey, { href: string; label: string; icon: LucideIcon; active: boolean; badge?: number }> = {
    chats: { href: "/chats", label: t("助理"), icon: MessagesSquare, active: location === "/" || location === "/chat" || location === "/chats" || location.startsWith("/c/"), badge: running },
    notes: { href: "/notes", label: t("知识库"), icon: NotebookPen, active: location.startsWith("/notes") },
    tables: { href: "/tables", label: t("表格"), icon: Table2, active: location.startsWith("/tables") },
    plan: { href: "/plan", label: t("计划"), icon: CalendarCheck, active: location.startsWith("/plan") },
    translate: { href: "/translate", label: t("翻译"), icon: Languages, active: location.startsWith("/translate") },
  };
  const rows: { href: string; label: string; icon: LucideIcon; active: boolean; badge?: number }[] = [
    ...order.map((k) => top[k]),
    { href: "/memory", label: t("记忆"), icon: Brain, active: location.startsWith("/memory") },
    { href: "/tasks", label: t("定时任务"), icon: AlarmClock, active: location.startsWith("/tasks") },
    { href: "/stats", label: t("运行统计"), icon: BarChart3, active: location.startsWith("/stats") },
  ];

  return (
    <nav className={`mmenu ${open ? "open" : ""}`} aria-label={t("主菜单")} aria-hidden={!open} inert={!open}>
      <div className="mmenu-head">
        <span className="mmenu-brand">Ardelva</span>
        <button className="mmenu-round" onClick={() => setSearch(true)} aria-label={t("快速打开")}><Search size={20} /></button>
      </div>
      <div className="mmenu-scroll">
        {rows.map((r) => (
          <button key={r.href} className={`mmenu-row ${r.active ? "active" : ""}`} onClick={() => go(r.href)} aria-current={r.active ? "page" : undefined}>
            <r.icon size={22} strokeWidth={1.6} /><span>{r.label}</span>
            {!!r.badge && <span className="nav-badge" title={t("{n} 个对话在运行", { n: r.badge })}><i className="live-dot" />{r.badge}</span>}
          </button>
        ))}
        <div className="mmenu-label" role="heading" aria-level={2}>{t("最近")}</div>
        {recent.length === 0 && <p className="mmenu-empty">{t("最近的对话和打开过的笔记会列在这里")}</p>}
        {recent.map((r) => {
          const active = r.kind === "conv" ? activeConv === r.id : activeNote === r.id;
          const Icon = r.kind === "conv" ? MessageSquare : FileText;
          return (
            <button key={r.key} className={`mmenu-row recent ${active ? "active" : ""}`} onClick={() => go(r.href)} aria-current={active ? "page" : undefined}>
              <Icon size={20} strokeWidth={1.6} /><span>{r.title}</span>
              {r.kind === "conv" && (runs[r.id] ? <i className="live-dot" aria-label={t("正在运行")} /> : unread[r.id] ? <i className="mmenu-unread" aria-label={t("有新回复")} /> : null)}
            </button>
          );
        })}
      </div>
      <div className="mmenu-foot">
        <button className={`mmenu-round lg ${location.startsWith("/settings") ? "active" : ""}`} onClick={() => go("/settings")} aria-label={t("设置")}><Settings size={22} /></button>
        <button className="mmenu-new" onClick={() => go("/chat")}><Plus size={18} />{t("新对话")}</button>
      </div>
      {/* 放到 body 下：菜单这一层在页面下面，弹框放在里面会被页面盖住 */}
      {search && createPortal(<QuickSwitcher notes={Object.values(notes).filter((n) => !n.deleted)}
        onOpen={(n) => { setSearch(false); go(`/notes/${n.id}`); }}
        onCreate={() => { setSearch(false); close(); treeActions.newPage(); }}
        onClose={() => setSearch(false)} />, document.body)}
    </nav>
  );
}
