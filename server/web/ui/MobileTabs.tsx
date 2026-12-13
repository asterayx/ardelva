import { accountKey } from "../lib/account";
// 手机底部四个图标（同 Claude 手机版）：知识库、助理、计划、今日手帐，各自回到上次停的页面；再点一次回到那块的首页。
// 放在页面最下面（和页面一起被主菜单推开），键盘弹出时收起。桌面上不显示（用左侧栏）。
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Users, CalendarCheck, MessagesSquare, NotebookPen, type LucideIcon, type LucideProps } from "lucide-react";
import { NotesAPI } from "../lib/notes";
import { useStore } from "../lib/store";
import { modeOf, useSidebar, type Mode } from "../lib/sidebar";
import { lang, t } from "../lib/i18n";
import { lastConversationHref } from "./Conversations";
import { errorText } from "./common";
import { floatTip } from "../lib/pdfExports";

const TODAY = "ardelva.todayJournal";
/// 知识库上次停的页面（不算今日手帐：从今日手帐点「知识库」要回到别处）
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

/// 记下今天手帐的 id（底部「今日手帐」据此高亮）
export function rememberTodayJournal(id: string) {
  try { localStorage.setItem(accountKey(TODAY), JSON.stringify({ day: dayKey(), id })); } catch { /* 存储已满 */ }
}

/// 键盘弹出（可视区域比窗口矮很多）
function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const on = () => {
      const active = vv.scale === 1 && window.innerHeight - vv.height > 130;
      setOpen(active);
      const style = document.documentElement.style;
      if (active) style.setProperty("--keyboard-height", Math.round(vv.height) + "px");
      else style.removeProperty("--keyboard-height");
    };
    on();
    vv.addEventListener("resize", on);
    return () => {
      vv.removeEventListener("resize", on);
      document.documentElement.style.removeProperty("--keyboard-height");
    };
  }, []);
  return open;
}

export function MobileTabs({showSpaces}: {showSpaces: boolean}) {
  const [location, navigate] = useLocation();
  const running = useStore((s) => Object.values(s.runs).filter(Boolean).length);
  const keyboard = useKeyboardOpen();
  const here = modeOf(location);
  const team = showSpaces && location === "/spaces";
  const noteId = /^\/notes\/([^/]+)/.exec(location)?.[1]?.toUpperCase();
  const onToday = !!noteId && noteId === todayJournalId()?.toUpperCase();
  // 记下知识库停在哪（今日手帐不算）
  useEffect(() => {
    if (here === "notes" && !team && !onToday) try { localStorage.setItem(accountKey(LAST_NOTES), location); } catch { /* 存储已满 */ }
  }, [here, onToday, location, team]);
  if (keyboard) return null;

  const home: Record<Mode, () => string> = {
    notes: () => "/notes",
    chats: () => "/chats",
    plan: () => "/plan",
  };
  const go = (m: Mode) => {
    const last = m === "notes" ? localStorage.getItem(accountKey(LAST_NOTES)) : useSidebar.getState().lastHref[m];
    // 已经在这块（不是在今日手帐）：回到这块的首页；否则回到上次停的页面（知识库上次停的就是现在这页时也回首页）
    if ((!team && here === m && !onToday) || (last && last === location)) navigate(home[m]());
    else navigate(last ? last : m === "chats" ? lastConversationHref(useStore.getState().conversations) : home[m]());
  };
  const tabs: { key: string; label: string; icon: LucideIcon | typeof TodayIcon; active: boolean; run: () => void; dot?: boolean }[] = [
    { key: "notes", label: t("知识库"), icon: NotebookPen, active: here === "notes" && !team && !onToday, run: () => go("notes") },
    { key: "chats", label: t("助理"), icon: MessagesSquare, active: location !== "/spaces" && here === "chats", run: () => go("chats"), dot: running > 0 },
    ...(showSpaces ? [{key: "spaces", label: t("团队"), icon: Users, active: team, run: () => navigate("/spaces")}] : []),
    { key: "plan", label: t("计划"), icon: CalendarCheck, active: here === "plan", run: () => go("plan") },
    { key: "today", label: t("今日手帐"), icon: TodayIcon, active: onToday, run: () => openTodayJournal(navigate) },
  ];
  return (
    <nav className="mtabs mobile-only" aria-label={t("主菜单")}>
      {tabs.map(({ key, label, icon: Icon, active, run, dot }) => (
        <button key={key} className={active ? "on" : ""} onClick={run} aria-current={active ? "page" : undefined} aria-label={label} title={label}>
          <span className="mtabs-icon"><Icon size={22} strokeWidth={active ? 1.8 : 1.5} />{dot && <i className="live-dot" />}</span>
          <span className="mtabs-label">{lang === "en" && key === "today" ? t("手帐") : lang === "en" && key === "notes" ? t("文档") : label}</span>
        </button>
      ))}
    </nav>
  );
}

/// 「今日手帐」的图标：日历上写着今天几号（和 lucide 图标同样的线条）
function TodayIcon({ size = 22, strokeWidth = 1.5 }: Pick<LucideProps, "size" | "strokeWidth">) {
  const day = new Date().getDate();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.5" y="4.5" width="17" height="16" rx="3.5" />
      <path d="M3.5 9h17M8 2.75v3.5M16 2.75v3.5" />
      <text x="12" y="17.6" textAnchor="middle" fontSize="8.5" fontWeight="650" fill="currentColor" stroke="none" style={{ fontFamily: "var(--sans)", fontVariantNumeric: "tabular-nums" }}>{day}</text>
    </svg>
  );
}
