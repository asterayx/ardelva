import { accountKey } from "./account";
// 最近打开：笔记和对话按打开时间排的混合列表（侧栏「最近打开」），其中的笔记 id 用于 ⌘O 快速切换排序。
// 以服务器为准（GET /api/recent，按账号同步，别的设备打开的也在里面；变化时推送 recent_changed），
// 本机 localStorage 存一份缓存：启动时先显示，离线时照常记录。
import { create } from "zustand";
import { auth, api, APIError } from "./api";
import type { RecentItem as ServerRecentItem } from "../../src/protocol";

const MIXED = "ardelva.recent";
const MAX = 60;
export interface RecentItem { kind: "note" | "conv"; id: string }

const load = <T,>(key: string, fallback: T): T => { try { return (JSON.parse(localStorage.getItem(key) ?? "null") as T) ?? fallback; } catch { return fallback; } };
const noteIds = (items: RecentItem[]) => items.filter((x) => x.kind === "note").map((x) => x.id);

function save(items: RecentItem[]) {
  try { localStorage.setItem(accountKey(MIXED), JSON.stringify(items)); } catch { /* 存储已满 */ }
}

interface RecentState {
  ids: string[];
  items: RecentItem[];
  touch(id: string): void;
  touchConversation(id: string): void;
  /// 从服务器拉取（连上 WebSocket 时）
  refresh(): Promise<void>;
  /// 服务器给出的完整列表（接口返回或 recent_changed 推送）
  apply(items: RecentItem[]): void;
}

export const useRecent = create<RecentState>((set, get) => {
  const setItems = (items: RecentItem[]) => {
    save(items);
    set({ items, ids: noteIds(items) });
  };
  const bump = (item: RecentItem) =>
    setItems([item, ...get().items.filter((x) => !(x.kind === item.kind && x.id === item.id))].slice(0, MAX));
  // 记到服务器（不等结果）。还有记录没返回时不用推送和返回的列表（可能还没包含刚打开的），等最后一个返回再用它的。
  // 刚新建的笔记可能还没保存到服务器：404 时过一会儿再试一次
  let pending = 0;
  const post = (item: RecentItem, retry = true) => {
    if(auth.localLibrary || auth.changed())return;
    const user=auth.userId;
    const current=()=>user===auth.userId && !auth.changed();
    pending++;
    api<{ items: ServerRecentItem[] }>("POST", "/recent", { kind: item.kind, id: item.id })
      .then((r) => { if (--pending === 0 && current()) apply(r.items); })
      .catch((e) => {
        pending--;
        if (retry && current() && e instanceof APIError && e.status === 404) {
          const resend=()=>{if(current()) post(item,false);};
          if (item.kind==="note" && auth.syncedLibrary)
            void import("./personalSync").then(m=>m.synchronize()).then(resend).catch(()=>{});
          else setTimeout(resend,5000);
        }
      });
  };
  const apply = (items: RecentItem[]) => {
    if (!Array.isArray(items)) return;
    const next = items.filter((x) => x && (x.kind === "note" || x.kind === "conv") && typeof x.id === "string")
      .map((x) => ({ kind: x.kind, id: x.id })).slice(0, MAX);
    const cur = get().items;
    if (next.length === cur.length && next.every((x, i) => x.kind === cur[i].kind && x.id === cur[i].id)) return;
    setItems(next);
  };
  return {
    ids: [],
    items: [],
    touch(id) {
      const item = { kind: "note" as const, id };
      bump(item);
      post(item);
    },
    touchConversation(id) {
      const item = { kind: "conv" as const, id };
      bump(item);
      post(item);
    },
    async refresh() {
      if(auth.localLibrary)return;
      try {
        const user=auth.userId;
        const r = await api<{ items: ServerRecentItem[] }>("GET", "/recent");
        if (pending === 0 && user===auth.userId && !auth.changed()) apply(r.items);
      } catch { /* 离线：沿用本机缓存 */ }
    },
    apply(items) { if (pending === 0) apply(items); },
  };
});

export const recentNotes = () => useRecent.getState().ids;
export const touchRecent = (id: string) => useRecent.getState().touch(id);

export function restoreRecent() {
  useRecent.getState().apply(load<RecentItem[]>(accountKey(MIXED), []));
}
