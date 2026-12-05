// 最近打开的笔记（id，最新的在前），存在本机。侧栏「最近打开」和 ⌘O 快速切换用
import { create } from "zustand";

const KEY = "ardelva.notes.recent";
const read = (): string[] => { try { return JSON.parse(localStorage.getItem(KEY) ?? "[]") as string[]; } catch { return []; } };

export const useRecent = create<{ ids: string[]; touch(id: string): void }>((set) => ({
  ids: read(),
  touch(id) {
    const ids = [id, ...read().filter((x) => x !== id)].slice(0, 50);
    localStorage.setItem(KEY, JSON.stringify(ids));
    set({ ids });
  },
}));

export const recentNotes = () => useRecent.getState().ids;
export const touchRecent = (id: string) => useRecent.getState().touch(id);
