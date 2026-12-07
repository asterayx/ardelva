// 「＋ 新建」的请求：侧栏按钮和 ⌥N 在任何页面都能发出，笔记页收到后打开新建页面框（笔记页是按需加载的，所以请求放在这里）。
// 侧栏文件树里在某个文件夹上点「新建笔记」时带上那个文件夹（dir）。
import { create } from "zustand";

export interface NewPageWhere { dir: string; linkDir?: string | null }

export const useNewPageRequest = create<{ pending: number; where: NewPageWhere | null; request: (where?: NewPageWhere) => void; take: () => void }>((set) => ({
  pending: 0,
  where: null,
  request: (where) => set((s) => ({ pending: s.pending + 1, where: where ?? null })),
  take: () => set({ pending: 0, where: null }),
}));
