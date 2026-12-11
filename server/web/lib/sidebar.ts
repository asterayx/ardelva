// 侧栏的状态：手机上抽屉开没开、顶上三个图标选的是哪一块（知识库 / 助理 / 计划）、每块上次停在哪页、「最近打开」收没收起、宽度（拖右边缘调整）。
// 这些记在 localStorage；抽屉放在这里是为了让面包屑等地方也能打开它（例如在文件树里定位文件夹）。
import { create } from "zustand";

export type Section = "conv" | "notes";
/// 侧栏顶上的三块（同 Claude 桌面版左上角的几个图标）：下面的列表跟着换
export type Mode = "notes" | "chats" | "plan";
export const MODES: Mode[] = ["notes", "chats", "plan"];
const MODE = "ardelva.sidebar.mode";
const LAST_HREF = "ardelva.sidebar.lastHref";
const RECENT = "ardelva.sidebar.recent";
const WIDTH = "ardelva.sidebar.width";
const ORDER = "ardelva.sidebar.order";

/// 主菜单最上面几项（和 iOS 的 MainNavOrder 同名）：拖动调整顺序，记在本机
/// 表格在知识库下面，不单独占一项（旧的顺序里有 tables 的认不出、去掉）
export type NavKey = "chats" | "notes" | "plan" | "translate";
export const NAV_KEYS: NavKey[] = ["chats", "notes", "plan", "translate"];
/// 认不出的去掉，缺的按默认顺序补在后面
export function normalizeOrder(v: unknown): NavKey[] {
  const out: NavKey[] = [];
  for (const k of Array.isArray(v) ? v : []) if (NAV_KEYS.includes(k as NavKey) && !out.includes(k as NavKey)) out.push(k as NavKey);
  for (const k of NAV_KEYS) if (!out.includes(k)) out.push(k);
  return out;
}
/// 把 dragged 放到 target 的位置（往下拖放在它后面，往上拖放在它前面）
export function moveInOrder(order: NavKey[], dragged: NavKey, target: NavKey): NavKey[] {
  const from = order.indexOf(dragged), to = order.indexOf(target);
  if (from < 0 || to < 0 || from === to) return order;
  const next = order.filter((k) => k !== dragged);
  next.splice(to, 0, dragged);
  return next;
}
export const MIN_WIDTH = 200, MAX_WIDTH = 480, DEFAULT_WIDTH = 272;

const read = <T,>(key: string, fallback: T): T => { try { return (JSON.parse(localStorage.getItem(key) ?? "null") as T) ?? fallback; } catch { return fallback; } };
const write = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* 存储已满或隐私模式 */ } };
export const clampWidth = (w: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w)));

/// 地址属于哪一块；翻译、记忆、设置等不属于任何一块（侧栏停在上次那块）
export function modeOf(path: string): Mode | null {
  if (/^\/(notes|tables|templates|skills)(\/|$)/.test(path)) return "notes";
  if (path === "/" || path === "/chat" || path === "/chats" || path.startsWith("/c/")) return "chats";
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
  tree: boolean;
  setTree(open: boolean): void;
  mode: Mode;
  setMode(m: Mode): void;
  /// 每块上次停在的地址：点顶上的图标回到那里
  lastHref: Partial<Record<Mode, string>>;
  /// 地址变了：记下它属于的那块和停在哪
  visit(path: string): void;
  /// 侧栏切到某一组的列表（例如在文件树里定位文件夹时切到知识库）
  expand(s: Section): void;
  recentOpen: boolean;
  toggleRecent(): void;
  width: number;
  setWidth(w: number, save?: boolean): void;
  order: NavKey[];
  moveNav(dragged: NavKey, target: NavKey): void;
}

export const useSidebar = create<SidebarState>((set, get) => ({
  drawer: false,
  setDrawer: (drawer) => set({ drawer, ...(drawer ? { tree: false } : {}) }),
  tree: false,
  setTree: (tree) => set({ tree, ...(tree ? { drawer: false } : {}) }),
  mode: initialMode(),
  setMode(mode) {
    if (get().mode === mode) return;
    write(MODE, mode);
    set({ mode });
  },
  lastHref: read<Partial<Record<Mode, string>>>(LAST_HREF, {}),
  visit(path) {
    const m = modeOf(path);
    // 「/」只是打开网页时的跳板（马上换成对话或今日手帐），不记
    if (!m || path === "/") return;
    get().setMode(m);
    if (get().lastHref[m] === path) return;
    const lastHref = { ...get().lastHref, [m]: path };
    write(LAST_HREF, lastHref);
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
  order: normalizeOrder(read<unknown>(ORDER, null)),
  moveNav(dragged, target) {
    const order = moveInOrder(get().order, dragged, target);
    write(ORDER, order);
    set({ order });
  },
}));
