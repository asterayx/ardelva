// 「＋ 新建」的请求：侧栏按钮和 ⌥N 在任何页面都能发出，笔记页收到后打开新建页面框（笔记页是按需加载的，所以请求放在这里）。
import { create } from "zustand";

export const useNewPageRequest = create<{ pending: number; request: () => void; take: () => void }>((set) => ({
  pending: 0,
  request: () => set((s) => ({ pending: s.pending + 1 })),
  take: () => set({ pending: 0 }),
}));
