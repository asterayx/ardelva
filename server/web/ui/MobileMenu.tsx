// 手机上的主菜单（和 iOS App 的 PhoneMainMenu 一样，见 Ardelva/App/AppSidebar.swift；样子同宽屏侧栏、Claude 手机版）：
// 点左上角的 Ardelva 图标，页面整体右移露出下面的主菜单。顶上是 Ardelva、后退 / 前进、快速打开；
// 下面三个图标切换知识库、助理、计划，点图标只换下面的列表（菜单不关），点列表里的才过去。
// 再下面一排小图标是翻译、记忆、定时任务、运行统计，然后是那块的「最近」：知识库是最近打开的笔记，助理是最近的对话。
// 最下面左边是设置，右边是「新对话」（知识库里是「新建页面」）。点页面露出的部分或往左拖关上。桌面上不显示（用左侧栏）。
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "wouter";
import {
  Brain, AlarmClock, BarChart3, Settings, Languages, CalendarDays, FileText, FolderOpen, List, ListTodo, MessageSquare, Plus, Search, Sun, Table2,
  type LucideIcon,
} from "lucide-react";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { NotesAPI, useNotes } from "../lib/notes";
import { useRunWatch } from "../lib/runWatch";
import { modeOf, useSidebar, type Mode } from "../lib/sidebar";
import { t } from "../lib/i18n";
import { QuickSwitcher } from "./notes/Palette";
import { treeActions } from "./notes/Tree";
import { HistoryButtons, MODE_ITEMS } from "./Sidebar";
import { errorText } from "./common";
import { floatTip } from "../lib/pdfExports";

const RECENT_NOTES = 20;
const RECENT_CONVS = 30;

export function MobileMenu({ open }: { open: boolean }) {
  const [location, navigate] = useLocation();
  const conversations = useStore((s) => s.conversations);
  const runs = useStore((s) => s.runs);
  const unread = useRunWatch((s) => s.unread);
  const recentItems = useRecent((s) => s.items);
  const notes = useNotes((s) => s.notes);
  const stored = useSidebar((s) => s.mode);
  const [search, setSearch] = useState(false);
  /// 菜单里点图标看的那块（还没去那块的页面）；打开菜单、换了页面时回到当前页面所在的那块
  const [shown, setShown] = useState<Mode | null>(null);
  useEffect(() => { setShown(null); }, [open, location]);
  const mode = shown ?? modeOf(location) ?? stored;
  const close = () => useSidebar.getState().setDrawer(false);
  const go = (href: string) => { close(); navigate(href); };

  const recentNotes = useMemo(() => recentItems.filter((x) => x.kind === "note").map((x) => notes[x.id]).filter((n) => n && !n.deleted && n.kind === "md").slice(0, RECENT_NOTES)
    .map((n) => ({ id: n!.id, href: `/notes/${n!.id}`, title: n!.path.split("/").pop()!.replace(/\.md$/i, "") })), [recentItems, notes]);

  const running = Object.values(runs).filter(Boolean).length;
  const activeConv = /^\/c\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const activeNote = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();

  /// 今日手帐：有就打开，没有就按日记模板新建
  const openToday = () => {
    close();
    NotesAPI.today().then((n) => navigate(`/notes/${n.id}`)).catch((e) => floatTip(errorText(e), undefined, true));
  };

  const rows: { key: string; label: string; icon: LucideIcon; active: boolean; run: () => void }[] =
    mode === "notes" ? [
      { key: "today", label: t("今日手帐"), icon: CalendarDays, active: false, run: openToday },
      { key: "notes", label: t("全部文档"), icon: FolderOpen, active: location === "/notes", run: () => go("/notes") },
      { key: "tables", label: t("表格"), icon: Table2, active: location.startsWith("/tables"), run: () => go("/tables") },
    ] : mode === "chats" ? [
      { key: "chats", label: t("全部对话"), icon: List, active: location === "/chats", run: () => go("/chats") },
    ] : ([["/plan", t("今天"), Sun], ["/plan/calendar", t("日历"), CalendarDays], ["/plan/todo", t("待办"), ListTodo]] as [string, string, LucideIcon][])
      .map(([href, label, icon]) => ({ key: href, label, icon, active: location === href, run: () => go(href) }));
  const tools: { href: string; label: string; icon: LucideIcon }[] = [
    { href: "/translate", label: t("翻译"), icon: Languages },
    { href: "/memory", label: t("记忆"), icon: Brain },
    { href: "/tasks", label: t("定时任务"), icon: AlarmClock },
    { href: "/stats", label: t("运行统计"), icon: BarChart3 },
  ];

  return (
    <nav className={`mmenu ${open ? "open" : ""}`} aria-label={t("主菜单")} aria-hidden={!open} inert={!open}>
      <div className="mmenu-head">
        <span className="mmenu-brand">Ardelva</span>
        <HistoryButtons onGo={close} />
        <button className="mmenu-round" onClick={() => setSearch(true)} aria-label={t("快速打开")}><Search size={20} /></button>
      </div>
      <div className="mode-switch mmenu-modes" role="tablist" aria-label={t("主菜单")}>
        {MODE_ITEMS.map(({ mode: m, label, icon: Icon }) => (
          <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? "on" : ""} title={label} aria-label={label} onClick={() => setShown(m)}>
            <Icon size={20} strokeWidth={1.7} />
            {m === "chats" && running > 0 && <i className="live-dot" title={t("{n} 个对话在运行", { n: running })} />}
          </button>
        ))}
      </div>
      <div className="mmenu-scroll">
        {rows.map((r) => (
          <button key={r.key} className={`mmenu-row ${r.active ? "active" : ""}`} onClick={r.run} aria-current={r.active ? "page" : undefined}>
            <r.icon size={22} strokeWidth={1.6} /><span>{r.label}</span>
          </button>
        ))}
        <div className="mmenu-tools">
          {tools.map(({ href, label, icon: Icon }) => (
            <button key={href} className={location.startsWith(href) ? "active" : ""} onClick={() => go(href)}><Icon size={20} strokeWidth={1.6} /><span>{label}</span></button>
          ))}
        </div>
        {mode === "notes" && <>
          <div className="mmenu-label" role="heading" aria-level={2}>{t("最近打开")}</div>
          {recentNotes.length === 0 && <p className="mmenu-empty">{t("打开过的笔记会列在这里")}</p>}
          {recentNotes.map((r) => (
            <button key={r.id} className={`mmenu-row recent ${activeNote === r.id ? "active" : ""}`} onClick={() => go(r.href)} aria-current={activeNote === r.id ? "page" : undefined}>
              <FileText size={20} strokeWidth={1.6} /><span>{r.title}</span>
            </button>
          ))}
        </>}
        {mode === "chats" && <>
          <div className="mmenu-label" role="heading" aria-level={2}>{t("最近")}</div>
          {conversations.length === 0 && <p className="mmenu-empty">{t("还没有对话")}</p>}
          {conversations.slice(0, RECENT_CONVS).map((c) => {
            const active = activeConv === c.id.toUpperCase();
            return (
              <button key={c.id} className={`mmenu-row recent ${active ? "active" : ""}`} onClick={() => go(`/c/${c.id}`)} aria-current={active ? "page" : undefined}>
                <MessageSquare size={20} strokeWidth={1.6} /><span>{c.title || t("新对话")}</span>
                {runs[c.id] ? <i className="live-dot" aria-label={t("正在运行")} /> : unread[c.id] ? <i className="mmenu-unread" aria-label={t("有新回复")} /> : null}
              </button>
            );
          })}
        </>}
      </div>
      <div className="mmenu-foot">
        <button className={`mmenu-round lg ${location.startsWith("/settings") ? "active" : ""}`} onClick={() => go("/settings")} aria-label={t("设置")}><Settings size={22} /></button>
        {mode === "notes"
          ? <button className="mmenu-new" onClick={() => { close(); treeActions.newPage(); }}><Plus size={18} />{t("新建页面")}</button>
          : <button className="mmenu-new" onClick={() => go("/chat")}><Plus size={18} />{t("新对话")}</button>}
      </div>
      {/* 放到 body 下：菜单这一层在页面下面，弹框放在里面会被页面盖住 */}
      {search && createPortal(<QuickSwitcher notes={Object.values(notes).filter((n) => !n.deleted)}
        onOpen={(n) => { setSearch(false); go(`/notes/${n.id}`); }}
        onCreate={() => { setSearch(false); close(); treeActions.newPage(); }}
        onClose={() => setSearch(false)} />, document.body)}
    </nav>
  );
}
