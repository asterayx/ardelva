// 侧栏的状态：手机上抽屉开没开、「助理」「知识库」下面的列表展开哪个、「最近打开」收没收起、宽度（拖右边缘调整）。
// 展开状态和宽度记在 localStorage；抽屉放在这里是为了让面包屑等地方也能打开它（例如在文件树里定位文件夹）。
import { create } from "zustand";

export type Section = "conv" | "notes";
const EXPANDED = "ardelva.sidebar.expanded";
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

/// 第一次用（没记过）时展开当前页面所在的那一组
function initialExpanded(): Record<Section, boolean> {
  const saved = read<Partial<Record<Section, boolean>> | null>(EXPANDED, null);
  if (saved) return { conv: !!saved.conv, notes: !!saved.notes };
  const notes = typeof location !== "undefined" && /^\/(notes|tables|templates|skills)/.test(location.pathname);
  return { conv: !notes, notes };
}

interface SidebarState {
  /// 手机：主菜单（页面右移露出）
  drawer: boolean;
  setDrawer(open: boolean): void;
  /// 手机：知识库文件树（侧栏从左边滑出，面包屑里点文件夹、知识库首页的「文件夹」按钮打开）
  tree: boolean;
  setTree(open: boolean): void;
  expanded: Record<Section, boolean>;
  /// 点折叠箭头：展开一组时收起另一组（手风琴）；both（按住 ⌥/Alt）时两组可以同时展开
  toggle(s: Section, both?: boolean): void;
  /// 展开某一组（不收起另一组已经展开的，例如在文件树里定位文件夹时）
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
  expanded: initialExpanded(),
  toggle(s, both = false) {
    const cur = get().expanded;
    const other: Section = s === "conv" ? "notes" : "conv";
    const next = { ...cur, [s]: !cur[s] } as Record<Section, boolean>;
    if (next[s] && !both) next[other] = false;
    write(EXPANDED, next);
    set({ expanded: next });
  },
  expand(s) {
    const next = { ...get().expanded, [s]: true };
    write(EXPANDED, next);
    set({ expanded: next });
  },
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
