// 「记一笔」弹框的开关（侧栏按钮、笔记页、⌘⇧J 都用它）
import { create } from "zustand";
export const useJot = create<{ open: boolean; show(): void; hide(): void }>((set) => ({
  open: false,
  show: () => set({ open: true }),
  hide: () => set({ open: false }),
}));
