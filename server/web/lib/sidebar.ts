import { accountKey } from "./account";
// 侧栏的状态：手机上抽屉开没开、顶上三个图标选的是哪一块（知识库 / 助理 / 计划）、每块上次停在哪页、「最近打开」收没收起、宽度（拖右边缘调整）。
// 这些记在 localStorage；抽屉放在这里是为了让面包屑等地方也能打开它（例如在文件树里定位文件夹）。
import { create } from "zustand";

export type Section = "conv" | "notes";
/// 侧栏顶上的四块（资料 / 助理 / 团队 / 计划）：下面的列表跟着换
export type Mode = "notes" | "chats" | "team" | "plan";
export const MODES: Mode[] = ["notes", "chats", "team", "plan"];
const MODE = "ardelva.sidebar.mode";
const LAST_HREF = "ardelva.sidebar.lastHref";
const RECENT = "ardelva.sidebar.recent";
const WIDTH = "ardelva.sidebar.width";

export const MIN_WIDTH = 200, MAX_WIDTH = 480, DEFAULT_WIDTH = 272;

const read = <T,>(key: string, fallback: T): T => { try { return (JSON.parse(localStorage.getItem(key) ?? "null") as T) ?? fallback; } catch { return fallback; } };
const write = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* 存储已满或隐私模式 */ } };
export const clampWidth = (w: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w)));

/// 地址属于哪一块；翻译、记忆、设置等不属于任何一块（侧栏停在上次那块）
export function modeOf(path: string): Mode | null {
  if (/^\/(notes|tables|templates|skills|spaces)(\/|$)/.test(path)) return "notes";
  if (path === "/" || path === "/chat" || path === "/chats" || path.startsWith("/c/")) return "chats";
  if (/^\/(team|org|join)(\/|$)/.test(path)) return "team";
  if (/^\/(plan|calendar)(\/|$)/.test(path)) return "plan";
  return null;
}

function initialMode(): Mode {
  const here = typeof location !== "undefined" ? modeOf(location.pathname) : null;
  const saved = read<string | null>(MODE, null);
  return here ?? (MODES.includes(saved as Mode) ? saved as Mode : "notes");
}

interface SidebarState {
  /// 手机：主菜单（页面右移露出）
  drawer: boolean;
  setDrawer(open: boolean): void;
  /// 手机：知识库文件树（侧栏从左边滑出，面包屑里点文件夹、知识库首页的「文件夹」按钮打开）
  locate?: { key: string };
  tree: boolean;
  setTree(open: boolean): void;
  mode: Mode;
  setMode(m: Mode): void;
  /// 每块上次停在的地址：点顶上的图标回到那里
  lastHref: Partial<Record<Mode, string>>;
  /// 地址变了：记下它属于的那块和停在哪
  visit(path: string, opts?: { skipLast?: boolean }): void;
  /// 侧栏切到某一组的列表（例如在文件树里定位文件夹时切到知识库）
  expand(s: Section): void;
  recentOpen: boolean;
  toggleRecent(): void;
  width: number;
  setWidth(w: number, save?: boolean): void;
}

export const useSidebar = create<SidebarState>((set, get) => ({
  drawer: false,
  setDrawer: (drawer) => set({ drawer, ...(drawer ? { tree: false } : {}) }),
  tree: false,
  setTree: (tree) => set({ tree, ...(tree ? { drawer: false } : { locate: undefined }) }),
  mode: initialMode(),
  setMode(mode) {
    if (get().mode === mode) return;
    write(MODE, mode);
    set({ mode });
  },
  lastHref: {},
  visit(path, opts) {
    const m = modeOf(path);
    // 「/」只是打开网页时的跳板（马上换成对话或今日手帐），不记
    if (!m || path === "/") return;
    get().setMode(m);
    if (opts?.skipLast || get().lastHref[m] === path) return;
    const lastHref = { ...get().lastHref, [m]: path };
    write(accountKey(LAST_HREF), lastHref);
    set({ lastHref });
  },
  expand(s) { get().setMode(s === "conv" ? "chats" : "notes"); },
  recentOpen: read<boolean>(RECENT, true),
  toggleRecent() {
    const v = !get().recentOpen;
    write(RECENT, v);
    set({ recentOpen: v });
  },
  width: clampWidth(read<number>(WIDTH, DEFAULT_WIDTH)),
  setWidth(w, save = false) {
    const width = clampWidth(w);
    if (save) write(WIDTH, width);
    set({ width });
  },
}));

export function restoreSidebar() {
  useSidebar.setState({ lastHref: read<Partial<Record<Mode, string>>>(accountKey(LAST_HREF), {}) });
}
