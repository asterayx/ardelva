// 最近打开：笔记（id，最新的在前，⌘O 快速切换用）和侧栏「最近打开」的混合列表（笔记和对话按打开时间排），都存在本机
import { create } from "zustand";

const KEY = "ardelva.notes.recent";
const MIXED = "ardelva.recent";
export interface RecentItem { kind: "note" | "conv"; id: string }

const load = <T,>(key: string, fallback: T): T => { try { return (JSON.parse(localStorage.getItem(key) ?? "null") as T) ?? fallback; } catch { return fallback; } };
const read = (): string[] => load<string[]>(KEY, []);
// 第一次用混合列表时从最近的笔记开始
const readMixed = (): RecentItem[] => load<RecentItem[] | null>(MIXED, null) ?? read().map((id) => ({ kind: "note" as const, id }));

function bump(item: RecentItem): RecentItem[] {
  const items = [item, ...readMixed().filter((x) => !(x.kind === item.kind && x.id === item.id))].slice(0, 60);
  localStorage.setItem(MIXED, JSON.stringify(items));
  return items;
}

export const useRecent = create<{ ids: string[]; items: RecentItem[]; touch(id: string): void; touchConversation(id: string): void }>((set) => ({
  ids: read(),
  items: readMixed(),
  touch(id) {
    const ids = [id, ...read().filter((x) => x !== id)].slice(0, 50);
    localStorage.setItem(KEY, JSON.stringify(ids));
    set({ ids, items: bump({ kind: "note", id }) });
  },
  touchConversation(id) {
    set({ items: bump({ kind: "conv", id }) });
  },
}));

export const recentNotes = () => useRecent.getState().ids;
export const touchRecent = (id: string) => useRecent.getState().touch(id);
