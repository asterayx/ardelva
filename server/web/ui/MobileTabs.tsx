import { accountKey } from "../lib/account";
// 手机底部四个图标（位置同 Claude 手机版，App 的 PhoneTabBar 与这里一致）：资料、助理、团队回到上次停的页面，再点一次回到那块的首页；
// 计划的图标是写着今天几号的日历，点了总是到计划首页（今天）。
// 放在页面最下面（和页面一起被主菜单推开），键盘弹出时收起。桌面上不显示（用左侧栏）。
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { MessagesSquare, NotebookPen, Users, type LucideIcon, type LucideProps } from "lucide-react";
import { NotesAPI } from "../lib/notes";
import { useStore } from "../lib/store";
import { useImStore } from "../lib/im";
import { modeOf, useSidebar, type Mode } from "../lib/sidebar";
import { t } from "../lib/i18n";
import { lastConversationHref } from "./Conversations";
import { errorText } from "./common";
import { teamEmbed } from "../lib/teamEmbed";
import { floatTip } from "../lib/pdfExports";

const TODAY = "ardelva.todayJournal";
/// 资料库上次停的页面（不算今日手帐：从今日手帐点「资料」要回到别处）
const LAST_NOTES = "ardelva.mobileTabs.lastNotes";
const dayKey = () => new Date().toDateString();

/// 今天手帐的笔记 id（打开过才知道；隔天就不算）
export function todayJournalId(): string | null {
  try {
    const v = JSON.parse(localStorage.getItem(accountKey(TODAY)) ?? "null") as { day: string; id: string } | null;
    return v?.day === dayKey() ? v.id : null;
  } catch { return null; }
}

/// 打开今日手帐：有就打开，没有就按日记模板新建（服务器建，和首页记随心聊的是同一篇）
export function openTodayJournal(navigate: (to: string) => void) {
  NotesAPI.today().then((n) => {
    rememberTodayJournal(n.id);
    navigate(`/notes/${n.id}`);
  }).catch((e) => floatTip(errorText(e), undefined, true));
}

/// 记下今天手帐的 id
export function rememberTodayJournal(id: string) {
  try { localStorage.setItem(accountKey(TODAY), JSON.stringify({ day: dayKey(), id })); } catch { /* 存储已满 */ }
}

function isEditableFocused(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

/// 键盘弹出：兼容 iOS visualViewport 覆盖、Android adjustResize 同步缩高与原生壳 ardelva-ime 注入
function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    let baseWidth = Math.round(vv?.width ?? window.innerWidth);
    let baseHeight = Math.round(Math.max(window.innerHeight, vv?.height ?? 0));
    let nativeIme = 0;

    const apply = () => {
      const style = document.documentElement.style;
      const w = Math.round(vv?.width ?? window.innerWidth);
      const vh = Math.round(vv?.height ?? window.innerHeight);
      if (Math.abs(w - baseWidth) > 40) {
        baseWidth = w;
        baseHeight = Math.max(window.innerHeight, vh);
      } else if (!isEditableFocused() && Math.max(window.innerHeight, vh) > baseHeight) {
        baseHeight = Math.max(window.innerHeight, vh);
      }
      const vvDiff = vv && vv.scale === 1 ? window.innerHeight - vv.height : 0;
      const resizeDiff = isEditableFocused() ? baseHeight - vh : 0;
      const active = nativeIme > 80 || vvDiff > 130 || resizeDiff > 130;
      setOpen(active);
      if (nativeIme > 80) {
        // Android 15+ Edge-to-Edge 原生 IME 高度：直接从 100dvh 扣掉键盘高度
        style.setProperty("--keyboard-height", `calc(100dvh - ${Math.round(nativeIme)}px)`);
      } else if (vvDiff > 130 && vv) {
        style.setProperty("--keyboard-height", Math.round(vv.height) + "px");
      } else {
        style.removeProperty("--keyboard-height");
      }
    };

    const onNativeIme = (e: Event) => {
      const h = Number((e as CustomEvent<{ height?: number }>).detail?.height ?? 0);
      nativeIme = Number.isFinite(h) && h > 0 ? h : 0;
      apply();
    };
    const onFocusChange = () => window.setTimeout(apply, 50);

    apply();
    vv?.addEventListener("resize", apply);
    window.addEventListener("resize", apply);
    window.addEventListener("ardelva-ime", onNativeIme);
    document.addEventListener("focusin", onFocusChange);
    document.addEventListener("focusout", onFocusChange);
    return () => {
      vv?.removeEventListener("resize", apply);
      window.removeEventListener("resize", apply);
      window.removeEventListener("ardelva-ime", onNativeIme);
      document.removeEventListener("focusin", onFocusChange);
      document.removeEventListener("focusout", onFocusChange);
      document.documentElement.style.removeProperty("--keyboard-height");
    };
  }, []);
  return open;
}

/// onGo：放在主菜单里的那一份（底栏不显示的窄窗口用，见 mobile-and-tables.css 的 .mmenu-modes），点了要关上菜单
export function MobileTabs({libraryOnly = false, onGo}: {libraryOnly?: boolean; onGo?: () => void}) {
  const [location, navigate] = useLocation();
  const running = useStore((s) => {
    let n = 0;
    for (const k in s.runs) if (s.runs[k]) n++;
    return n;
  });
  const teamUnread = useImStore((s) => s.totalUnread);
  const keyboard = useKeyboardOpen();
  const here = modeOf(location);
  const noteId = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const onToday = !!noteId && noteId === todayJournalId()?.toUpperCase();
  // 记下资料库停在哪（今日手帐不算），同时与 Sidebar 共享 useSidebar.lastHref
  useEffect(() => {
    if (here === "notes" && location !== "/spaces" && !onToday) {
      try { localStorage.setItem(accountKey(LAST_NOTES), location); } catch { /* 存储已满 */ }
    }
  }, [here, onToday, location]);
  // App 里用 App 自己的底部图标
  if (keyboard || teamEmbed) return null;

  const home: Record<Mode, () => string> = {
    notes: () => "/notes",
    chats: () => "/chats",
    team: () => "/team",
    plan: () => "/plan",
  };
  const go = (m: Mode) => {
    const sbLast = useSidebar.getState().lastHref[m];
    const last = m === "notes" ? (sbLast ?? localStorage.getItem(accountKey(LAST_NOTES))) : sbLast;
    if ((here === m && !onToday) || (last && last === location)) navigate(home[m]());
    else navigate(last && modeOf(last) === m ? last : m === "chats" ? lastConversationHref(useStore.getState().conversations) : home[m]());
  };
  const tabs: { key: string; label: string; icon: LucideIcon | typeof TodayIcon; active: boolean; run: () => void; dot?: boolean; badge?: number }[] = [
    { key: "notes", label: t("资料"), icon: NotebookPen, active: here === "notes", run: () => go("notes") },
    { key: "chats", label: t("助理"), icon: MessagesSquare, active: here === "chats", run: () => go("chats"), dot: running > 0 },
    { key: "team", label: t("团队"), icon: Users, active: here === "team", run: () => go("team"), badge: teamUnread },
    { key: "plan", label: t("计划"), icon: TodayIcon, active: here === "plan", run: () => navigate("/plan") },
  ];
  return (
    <nav className={onGo ? "mmenu-modes" : "mtabs mobile-only"} aria-label={onGo ? undefined : t("主菜单")}>
      {tabs.filter(tab => !libraryOnly || tab.key === "notes").map(({ key, label, icon: Icon, active, run, dot, badge }) => (
        <button key={key} className={active ? "on" : ""} onClick={() => { onGo?.(); run(); }} aria-current={active ? "page" : undefined} aria-label={label} title={label}>
          <span className="mtabs-icon">
            <Icon size={22} strokeWidth={1.6} />
            {dot && <i className="live-dot" />}
            {!!badge && <span className="team-tab-badge">{badge > 99 ? "99+" : badge}</span>}
          </span>
          {onGo && <span>{label}</span>}
        </button>
      ))}
    </nav>
  );
}

/// 今天几号。页面一直开着时，过了零点、从后台回来都会更新
function useDayOfMonth() {
  const [day, setDay] = useState(() => new Date().getDate());
  useEffect(() => {
    let timer = 0;
    const update = () => {
      const now = new Date();
      setDay(now.getDate());
      clearTimeout(timer);
      timer = window.setTimeout(update, new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1).getTime() - now.getTime());
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", update); };
  }, []);
  return day;
}

/// 「计划」的图标：日历上写着今天几号（和 lucide 图标同样的线条）
function TodayIcon({ size = 22, strokeWidth = 1.6 }: Pick<LucideProps, "size" | "strokeWidth">) {
  const day = useDayOfMonth();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.5" y="4.5" width="17" height="16" rx="3.5" />
      <path d="M3.5 9h17M8 2.75v3.5M16 2.75v3.5" />
      <text x="12" y="17.6" textAnchor="middle" fontSize="8.5" fontWeight="650" fill="currentColor" stroke="none" style={{ fontFamily: "var(--sans)", fontVariantNumeric: "tabular-nums" }}>{day}</text>
    </svg>
  );
}
