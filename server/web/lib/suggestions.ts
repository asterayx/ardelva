// 页面修改建议（记忆从对话里提取的、要写进知识库页面的事实）按页面看：
// - 各页面的条数：笔记列表上的小圆点；要新建页面的建议：知识库首页的「建议新建页面」
// - 打开着的页面收到 note_suggestions_changed 后重新拉这一页的建议（version 变了）
// 接口见 server/MEMORY_API.md「页面上的建议」
import { create } from "zustand";
import { api } from "./api";
import type { NoteSuggestions, PendingOp, SuggestionSummary } from "../../src/memory/model";

export type { NoteSuggestions, PendingOp };

interface SuggestionsState {
  counts: Record<string, number>;
  newPages: PendingOp[];
  /// 笔记 id → 变化次数（编辑器据此重新拉建议）
  versions: Record<string, number>;
  loaded: boolean;
  refresh(): Promise<void>;
  /// 收到 note_suggestions_changed
  changed(noteIds: string[], counts: Record<string, number> | undefined, newPages: number | undefined): void;
}

let inflight: Promise<void> | null = null;

export const useSuggestions = create<SuggestionsState>((set, get) => ({
  counts: {},
  newPages: [],
  versions: {},
  loaded: false,
  async refresh() {
    if (inflight) return inflight;
    inflight = api<SuggestionSummary>("GET", "/notes/suggestions")
      .then((r) => set({ counts: r.counts ?? {}, newPages: r.newPages ?? [], loaded: true }))
      .catch(() => undefined)
      .finally(() => { inflight = null; });
    return inflight;
  },
  changed(noteIds, counts, newPages) {
    const versions = { ...get().versions };
    for (const id of noteIds) versions[id] = (versions[id] ?? 0) + 1;
    set({ versions, ...(counts ? { counts } : {}) });
    // 要新建页面的建议只有条数，内容重新拉
    if (newPages !== undefined && (newPages !== get().newPages.length || newPages > 0)) void get().refresh();
  },
}));

export const SuggestionsAPI = {
  forNote: (noteId: string) => api<NoteSuggestions>("GET", `/notes/${encodeURIComponent(noteId)}/suggestions`),
  approve: (id: string) => api<{ ok: boolean }>("POST", `/memory/pending/${id}/approve`),
  reject: (id: string) => api<{ ok: boolean }>("POST", `/memory/pending/${id}/reject`),
  edit: (id: string, patch: { text?: string; anchor?: string; action?: "append" | "replace" }) => api<PendingOp>("PATCH", `/memory/pending/${id}`, patch),
};
