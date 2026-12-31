import { BrowserFullscreen } from "./BrowserFullscreen";
import { InspirationButton } from "./notes/InspirationButton";
// 手机上的主菜单（和 iOS App 的 PhoneMainMenu 一样，见 Ardelva/App/AppSidebar.swift；样子学 Claude 手机版）：
// 点左上角的 Ardelva 图标，页面整体右移露出下面的主菜单。几块主要的去处在页面底部的四个图标里（MobileTabs），
// 这里是：最上面置顶的笔记和对话，然后一排小图标（灵感、记忆、定时任务、运行统计），再下面是最近打开的笔记和对话。
// 最下面左边是设置，右边是「新建」。点关闭、点页面露出的部分或往左拖关上。桌面上不显示（用左侧栏）。
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { newPersonalTable } from "../lib/libraryNavigation";
import { useLocation } from "wouter";
import { AppWindow, Brain, AlarmClock, BarChart3, FilePlus, Table2, ListPlus, Settings, MessageSquare, Plus, Search, X, SquarePen, type LucideIcon } from "lucide-react";
import { canMakeApp, openApps } from "../lib/lightApps";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { useMenuRow, type MenuRow as Row } from "./useMenuRow";
import { usePins } from "../lib/pins";
import { useNotes } from "../lib/notes";
import { useRunWatch } from "../lib/runWatch";
import { useSidebar } from "../lib/sidebar";
import { t } from "../lib/i18n";
import { QuickSwitcher } from "./notes/Palette";
import { treeActions } from "./notes/Tree";
import { NoteIcon } from "./notes/NoteIcon";
import { BuildVersions } from "./BuildVersions";
import { MobileTabs } from "./MobileTabs";
import { useEscape, useFocusTrap } from "./common";

const RECENT = 30;

export function MobileMenu({ open }: { open: boolean }) {
  const [location, navigate] = useLocation();
  const [mounted, setMounted] = useState(open);
  const [search, setSearch] = useState(false);
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (open) { setMounted(true); return; }
    const timer = window.setTimeout(() => setMounted(false), 320);
    return () => window.clearTimeout(timer);
  }, [open]);
  const close = () => useSidebar.getState().setDrawer(false);
  const go = (href: string) => { close(); navigate(href); };
  useEscape(close, open);
  useFocusTrap(navRef, open);
  return (
    <nav ref={navRef} tabIndex={-1} className={`mmenu ${open ? "open" : ""}`} aria-label={t("主菜单")} aria-hidden={!open} inert={!open}>
      <div className="mmenu-head">
        <span className="mmenu-brand">Ardelva</span>
        <BrowserFullscreen onMobileClose={close} />
        <button className="mmenu-round" onClick={() => setSearch(true)} aria-label={t("快速打开")}><Search size={20} /></button>
        <button className="mmenu-round mmenu-close" onClick={close} aria-label={t("关闭主菜单")}><X size={20} /></button>
      </div>
      <div className="mmenu-scroll">
        {mounted ? <MobileMenuLists location={location} go={go} /> : null}
      </div>
      <div className="mmenu-foot">
        <button className={`mmenu-round lg ${location.startsWith("/settings") ? "active" : ""}`} onClick={() => go("/settings")} aria-label={t("设置")}><Settings size={22} /></button>
        <BuildVersions className="mmenu-ver" />
        <NewMenu open={open} go={go} close={close} />
      </div>
      {/* 放到 body 下：菜单这一层在页面下面，弹框放在里面会被页面盖住 */}
      {search && createPortal(<QuickSwitcher notes={Object.values(useNotes.getState().notes).filter((n) => !n.deleted)}
        onOpen={(n) => { setSearch(false); go(`/notes/${n.id}`); }}
        onCreate={() => { setSearch(false); close(); treeActions.newPage(); }}
        onClose={() => setSearch(false)} />, document.body)}
    </nav>
  );
}

function MobileMenuLists({ location, go }: { location: string; go: (href: string) => void }) {
  const runs = useStore((s) => s.runs);
  const unread = useRunWatch((s) => s.unread);
  const recentItems = useRecent((s) => s.items);
  const pinItems = usePins((s) => s.items);

  const rowOf = useMenuRow();
  const pinned = useMemo(() => pinItems.map(rowOf).filter((x): x is Row => !!x), [pinItems, rowOf]);
  const recent = useMemo(() => {
    const skip = new Set(pinned.map((r) => r.key));
    return recentItems.map(rowOf).filter((x): x is Row => !!x && !skip.has(x.key)).slice(0, RECENT);
  }, [recentItems, rowOf, pinned]);

  const activeConv = /^\/c\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const activeNote = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const tools: { href: string; label: string; icon: LucideIcon }[] = [
    { href: "/memory", label: t("记忆"), icon: Brain },
    { href: "/tasks", label: t("定时任务"), icon: AlarmClock },
    { href: "/stats", label: t("运行统计"), icon: BarChart3 },
  ];

  const item = (r: Row) => {
    const active = r.kind === "conv" ? activeConv === r.id.toUpperCase() : activeNote === r.id.toUpperCase();
    return (
      <button key={r.key} className={`mmenu-row recent ${active ? "active" : ""}`} onClick={() => go(r.href)} aria-current={active ? "page" : undefined}>
        {r.kind === "note" ? <NoteIcon icon={r.icon} size={20} /> : <MessageSquare size={20} strokeWidth={1.6} />}
        <span>{r.title}</span>
        {r.kind === "conv" && (runs[r.id] ? <i className="live-dot" aria-label={t("正在运行")} /> : unread[r.id] ? <i className="mmenu-unread" aria-label={t("有新回复")} /> : null)}
      </button>
    );
  };

  return (
    <>
      {pinned.length > 0 && <>
        <div className="mmenu-label first" role="heading" aria-level={2}>{t("已置顶")}</div>
        {pinned.map(item)}
      </>}
      <MobileTabs onGo={() => useSidebar.getState().setDrawer(false)} />
      <div className="mmenu-tools">
        <InspirationButton mobile />
        {tools.map(({ href, label, icon: Icon }) => (
          <button key={href} className={location.startsWith(href) ? "active" : ""} onClick={() => go(href)}><Icon size={20} strokeWidth={1.6} /><span>{label}</span></button>
        ))}
      </div>
      {canMakeApp() && (
        <button className="mmenu-row" onClick={() => { useSidebar.getState().setDrawer(false); openApps(); }}>
          <AppWindow size={20} strokeWidth={1.6} /><span>{t("我的应用")}</span>
        </button>
      )}
      <div className="mmenu-label" role="heading" aria-level={2}>{t("最近")}</div>
      {recent.length === 0 && <p className="mmenu-empty">{t("打开过的笔记和对话会列在这里")}</p>}
      {recent.map(item)}
    </>
  );
}

/// 主菜单右下角的「新建」：弹出四种（同 iPhone App）——待办或日程（去「今天」页顶上的输入框，助理判断是哪种）、页面、表格、对话
function NewMenu({ open, go, close }: { open: boolean; go: (href: string) => void; close: () => void }) {
  const [shown, setShown] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // 主菜单关上时收起；点到别处收起
  useEffect(() => { if (!open) setShown(false); }, [open]);
  useEffect(() => {
    if (!shown) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setShown(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setShown(false); } };
    document.addEventListener("pointerdown", away);
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", away); window.removeEventListener("keydown", onKey); };
  }, [shown]);
  const pick = (run: () => void) => { setShown(false); run(); };
  const items: { label: string; icon: LucideIcon; run: () => void }[] = [
    { label: t("新建待办或日程"), icon: ListPlus, run: () => {
      go("/plan");
      // 等「今天」页出来再把光标放进顶上的输入框
      setTimeout(() => document.querySelector<HTMLInputElement>(".todo-add-input")?.focus(), 300);
    } },
    { label: t("新建页面"), icon: FilePlus, run: () => { close(); treeActions.newPage(); } },
    { label: t("新建表格"), icon: Table2, run: () => newPersonalTable(go) },
    { label: t("新对话"), icon: SquarePen, run: () => go("/chat") },
  ];
  return (
    <div className="mmenu-new-wrap" ref={box}>
      {shown && (
        <div className="mmenu-newmenu" role="menu">
          {items.map(({ label, icon: Icon, run }) => (
            <button key={label} role="menuitem" onClick={() => pick(run)}><Icon size={18} strokeWidth={1.7} />{label}</button>
          ))}
        </div>
      )}
      <button className="mmenu-new" aria-haspopup="menu" aria-expanded={shown} onClick={() => setShown((v) => !v)}><Plus size={18} />{t("新建")}</button>
    </div>
  );
}
