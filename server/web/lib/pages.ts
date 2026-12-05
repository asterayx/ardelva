// 网页端的页面索引和页面类型：从服务器拉（笔记有变化时重新拉），```pages 查询块和助理侧栏用。
import { useEffect } from "react";
import { create } from "zustand";
import { api } from "./api";
import { useNotes } from "./notes";
import { localToday } from "./todo";
import type { PageEntry } from "../../src/notes/pages";
import type { PageType } from "../../src/notes/pagetypes";

export type { PageEntry, PageType };

interface PagesState {
  today: string;
  pages: PageEntry[];
  /// 不出现在查询结果里的文件夹（模板）
  exclude: string[];
  types: PageType[];
  loaded: boolean;
  seq: number;
  refresh(): Promise<void>;
}

let inflight: Promise<void> | null = null;

export const usePages = create<PagesState>((set) => ({
  today: localToday(),
  pages: [],
  exclude: [],
  types: [],
  loaded: false,
  seq: -1,
  refresh: async () => {
    if (inflight) return inflight;
    const seq = useNotes.getState().seq;
    inflight = (async () => {
      try {
        const [p, t] = await Promise.all([
          api<{ today: string; exclude: string[]; pages: PageEntry[] }>("GET", "/notes/pages"),
          api<{ types: PageType[] }>("GET", "/notes/types"),
        ]);
        set({ today: p.today, pages: p.pages, exclude: p.exclude, types: t.types, loaded: true, seq });
      } finally { inflight = null; }
    })();
    return inflight;
  },
}));

/// 笔记有变化就重新拉（用到页面索引的界面调用）
export function usePagesSync() {
  const seq = useNotes((s) => s.seq);
  const st = usePages();
  useEffect(() => {
    if (usePages.getState().seq === seq) return;
    const t = setTimeout(() => void usePages.getState().refresh().catch(() => undefined), 300);
    return () => clearTimeout(t);
  }, [seq]);
  return st;
}
