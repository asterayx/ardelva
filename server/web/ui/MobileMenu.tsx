import { InspirationButton } from "./notes/InspirationButton";
// 手机上的主菜单（和 iOS App 的 PhoneMainMenu 一样，见 Ardelva/App/AppSidebar.swift；样子学 Claude 手机版）：
// 点左上角的 Ardelva 图标，页面整体右移露出下面的主菜单。几块主要的去处在页面底部的四个图标里（MobileTabs），
// 这里是：最上面置顶的笔记和对话，然后一排小图标（灵感、记忆、定时任务、运行统计），再下面是最近打开的笔记和对话。
// 最下面左边是设置，右边是「新对话」。点页面露出的部分或往左拖关上。桌面上不显示（用左侧栏）。
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "wouter";
import { Brain, AlarmClock, BarChart3, Building2, FilePlus, ListPlus, Settings, MessageSquare, Plus, Search, SquarePen, type LucideIcon } from "lucide-react";
import { useStore } from "../lib/store";
import { useRecent } from "../lib/recent";
import { usePins, type PinItem } from "../lib/pins";
import { useNotes } from "../lib/notes";
import { useRunWatch } from "../lib/runWatch";
import { useSidebar } from "../lib/sidebar";
import { t } from "../lib/i18n";
import { QuickSwitcher } from "./notes/Palette";
import { treeActions } from "./notes/Tree";
import { NoteIcon } from "./notes/NoteIcon";
import { useBuildVersion } from "../lib/version";

const RECENT = 30;

interface Row { key: string; href: string; title: string; kind: "note" | "conv"; id: string; icon?: string }

export function MobileMenu({ open, adminOrg }: { open: boolean; adminOrg?: string }) {
  const [location, navigate] = useLocation();
  const version = useBuildVersion();
  const conversations = useStore((s) => s.conversations);
  const runs = useStore((s) => s.runs);
  const unread = useRunWatch((s) => s.unread);
  const recentItems = useRecent((s) => s.items);
  const pinItems = usePins((s) => s.items);
  const notes = useNotes((s) => s.notes);
  const [search, setSearch] = useState(false);
  const close = () => useSidebar.getState().setDrawer(false);
  const go = (href: string) => { close(); navigate(href); };

  // 置顶和最近打开里的一项：笔记、对话还在才列出（删掉的不列）
  const rowOf = useMemo(() => {
    const byId = new Map(conversations.map((c) => [c.id.toUpperCase(), c]));
    return (it: PinItem): Row | null => {
      if (it.kind === "note") {
        const n = notes[it.id] ?? notes[it.id.toUpperCase()];
        return n && !n.deleted ? { key: `n:${n.id}`, href: `/notes/${n.id}`, title: n.path.split("/").pop()!.replace(/\.md$/i, ""), kind: "note", id: n.id, icon: n.icon } : null;
      }
      const c = byId.get(it.id.toUpperCase());
      return c ? { key: `c:${c.id}`, href: `/c/${c.id}`, title: c.title || t("新对话"), kind: "conv", id: c.id } : null;
    };
  }, [conversations, notes]);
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
    <nav className={`mmenu ${open ? "open" : ""}`} aria-label={t("主菜单")} aria-hidden={!open} inert={!open}>
      <div className="mmenu-head">
        <span className="mmenu-brand">Ardelva</span>
        <button className="mmenu-round" onClick={() => setSearch(true)} aria-label={t("快速打开")}><Search size={20} /></button>
      </div>
      <div className="mmenu-scroll">
        {pinned.length > 0 && <>
          <div className="mmenu-label first" role="heading" aria-level={2}>{t("已置顶")}</div>
          {pinned.map(item)}
        </>}
        <div className="mmenu-tools">
          <InspirationButton mobile />
          {tools.map(({ href, label, icon: Icon }) => (
            <button key={href} className={location.startsWith(href) ? "active" : ""} onClick={() => go(href)}><Icon size={20} strokeWidth={1.6} /><span>{label}</span></button>
          ))}
        </div>
        {adminOrg && (
          <button className={`mmenu-row ${location === "/org/" + adminOrg ? "active" : ""}`} onClick={() => go("/org/" + adminOrg)}>
            <Building2 size={20} strokeWidth={1.6} /><span>{t("组织管理中心")}</span>
          </button>
        )}
        <div className="mmenu-label" role="heading" aria-level={2}>{t("最近")}</div>
        {recent.length === 0 && <p className="mmenu-empty">{t("打开过的笔记和对话会列在这里")}</p>}
        {recent.map(item)}
      </div>
      <div className="mmenu-foot">
        <button className={`mmenu-round lg ${location.startsWith("/settings") ? "active" : ""}`} onClick={() => go("/settings")} aria-label={t("设置")}><Settings size={22} /></button>
        {version && <span className="mmenu-ver" title={t("版本 {hash}，构建于 {time}", { hash: version.hash, time: new Date(version.builtAt).toLocaleString() })}>{version.hash.slice(0, 7)}</span>}
        <NewMenu open={open} go={go} close={close} />
      </div>
      {/* 放到 body 下：菜单这一层在页面下面，弹框放在里面会被页面盖住 */}
      {search && createPortal(<QuickSwitcher notes={Object.values(notes).filter((n) => !n.deleted)}
        onOpen={(n) => { setSearch(false); go(`/notes/${n.id}`); }}
        onCreate={() => { setSearch(false); close(); treeActions.newPage(); }}
        onClose={() => setSearch(false)} />, document.body)}
    </nav>
  );
}

/// 主菜单右下角的「新建」：弹出三种（同 iPhone App）——待办或日程（去「今天」页顶上的输入框，助理判断是哪种）、页面、对话
function NewMenu({ open, go, close }: { open: boolean; go: (href: string) => void; close: () => void }) {
  const [shown, setShown] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // 主菜单关上时收起；点到别处收起
  useEffect(() => { if (!open) setShown(false); }, [open]);
  useEffect(() => {
    if (!shown) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setShown(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [shown]);
  const pick = (run: () => void) => { setShown(false); run(); };
  const items: { label: string; icon: LucideIcon; run: () => void }[] = [
    { label: t("新建待办或日程"), icon: ListPlus, run: () => {
      go("/plan");
      // 等「今天」页出来再把光标放进顶上的输入框
      setTimeout(() => document.querySelector<HTMLInputElement>(".todo-add-input")?.focus(), 300);
    } },
    { label: t("新建页面"), icon: FilePlus, run: () => { close(); treeActions.newPage(); } },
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
