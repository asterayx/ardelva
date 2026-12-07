// 网页端的笔记库：清单按 seq 增量同步（收到 notes_changed 就拉一次），内容按需读取。
import { t } from "./i18n";
import { create } from "zustand";
import { api, auth, APIError } from "./api";
import type { NoteMeta, SaveResult, TrashEntry } from "../../src/notes/types";

export type { NoteMeta, SaveResult, TrashEntry };

interface NotesState {
  /// id → 笔记（不含已删除）
  notes: Record<string, NoteMeta>;
  seq: number;
  loaded: boolean;
  error: string | null;
  refresh(): Promise<void>;
  apply(list: NoteMeta[]): void;
}

let inflight: Promise<void> | null = null;
let again = false;

export const useNotes = create<NotesState>((set, get) => ({
  notes: {},
  seq: 0,
  loaded: false,
  error: null,
  async refresh() {
    if (inflight) { again = true; return inflight; }
    inflight = (async () => {
      try {
        do {
          again = false;
          const r = await api<{ seq: number; changes: NoteMeta[] }>("GET", `/notes?since=${get().seq}`);
          get().apply(r.changes);
          set({ seq: r.seq, loaded: true, error: null });
        } while (again);
      } catch (e) {
        set({ error: e instanceof Error ? e.message : String(e) });
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  },
  apply(list) {
    if (!list.length) return;
    const notes = { ...get().notes };
    for (const n of list) {
      if (n.deleted) delete notes[n.id];
      else if (!notes[n.id] || notes[n.id].seq <= n.seq) notes[n.id] = n;
    }
    set({ notes });
  },
}));

/// 对话关联的那篇笔记现在的 id：笔记删掉后又在同一路径新建了（比如今天的手帐），按路径找到新的那篇
export function subjectNoteId(subject: { id: string; path: string }): string {
  const notes = useNotes.getState().notes;
  if (notes[subject.id]) return subject.id;
  const k = subject.path.toLowerCase();
  return Object.values(notes).find((n) => n.path.toLowerCase() === k)?.id ?? subject.id;
}

const q = (o: Record<string, string | number | undefined | null>) =>
  new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)])).toString();

export const NotesAPI = {
  read: (id: string) => api<{ note: NoteMeta; content: string | null }>("GET", `/notes/file?${q({ id })}`),
  save: async (body: { id?: string; path: string; baseRev: number; content: string }) => {
    const r = await api<SaveResult>("PUT", "/notes/file", body);
    useNotes.getState().apply([r.note, ...(r.conflict ? [r.conflict] : [])]);
    return r;
  },
  /// 今天的手帐：有就返回，没有就按日记模板新建
  today: async () => {
    const r = await api<{ note: NoteMeta }>("POST", "/notes/today");
    useNotes.getState().apply([r.note]);
    return r.note;
  },
  /// 首页说的话记进今天手帐的「随心聊」（没有手帐就按日记模板新建）
  jot: async (text: string) => {
    const r = await api<SaveResult>("POST", "/notes/journal", { text });
    useNotes.getState().apply([r.note, ...(r.conflict ? [r.conflict] : [])]);
    return r;
  },
  remove: async (ref: { id?: string; path?: string }, baseRev?: number) => {
    const r = await api<{ deleted: NoteMeta[] }>("DELETE", `/notes/file?${q({ ...ref, baseRev })}`);
    useNotes.getState().apply(r.deleted);
    return r;
  },
  /// 回收站
  trash: () => api<{ days: number; entries: TrashEntry[] }>("GET", "/notes/trash"),
  trashFile: (id: string) => api<{ path: string; content: string }>("GET", `/notes/trash/file?${q({ id })}`),
  restore: async (ids: string[]) => {
    const r = await api<{ restored: NoteMeta[] }>("POST", "/notes/trash/restore", { ids });
    useNotes.getState().apply(r.restored);
    return r.restored;
  },
  purge: (ids: string[]) => api<{ purged: number }>("POST", "/notes/trash/purge", { ids }),
  emptyTrash: () => api<{ purged: number }>("DELETE", "/notes/trash"),
  mkdir: async (path: string) => {
    const r = await api<{ note: NoteMeta }>("POST", "/notes/dir", { path });
    useNotes.getState().apply([r.note]);
    return r.note;
  },
  move: async (ref: { id?: string; from?: string }, to: string) => {
    const r = await api<{ moved: NoteMeta[]; relinked: NoteMeta[] }>("POST", "/notes/move", { ...ref, to });
    useNotes.getState().apply([...r.moved, ...r.relinked]);
    return r;
  },
  upload: async (path: string, file: Blob) => {
    const r = await api<{ note: NoteMeta }>("PUT", `/notes/blob?${q({ path })}`, file, { headers: { "content-type": file.type || "application/octet-stream" } });
    useNotes.getState().apply([r.note]);
    return r.note;
  },
  /// 第一次用时放进默认模板（服务器只放一次）
  seedTemplates: () => api<{ seeded: string[] }>("POST", "/notes/seed-templates"),
  backlinks: (path: string) => api<{ note: NoteMeta; lines: string[] }[]>("GET", `/notes/backlinks?${q({ path })}`),
  search: (text: string) => api<{ note: NoteMeta; snippet: string }[]>("GET", `/notes/search?${q({ q: text })}`),
  revisions: (id: string) => api<{ rev: number; mtime: number; device: string | null; size: number }[]>("GET", `/notes/revisions?${q({ id })}`),
  revision: (id: string, rev: number) => api<{ rev: number; content: string }>("GET", `/notes/revisions?${q({ id, rev })}`),
  fromChat: async (body: { convId: string; messageIds?: string[]; appendTo?: string; folder?: string; title?: string }) => {
    const r = await api<SaveResult>("POST", "/notes/from-chat", body);
    useNotes.getState().apply([r.note]);
    return r;
  },
  /// 存一个附件（服务器起不重复的名字，同样内容不重复存），返回文件名
  attach: async (file: Blob, filename: string) =>
    (await api<{ name: string }>("POST", `/notes/attach?${q({ filename })}`, file, { headers: { "content-type": file.type || "application/octet-stream" } })).name,
  /// 对话里生成的文件复制进「附件」，返回文件名
  attachFile: async (key: string, filename: string) => (await api<{ name: string }>("POST", "/notes/attach", { key, filename })).name,
  /// 对话里单独的一段内容（附件已经存好）存成新笔记，或追加到 appendTo
  clip: async (body: { convId?: string; markdown: string; title?: string; folder?: string; appendTo?: string }) => {
    const r = await api<SaveResult>("POST", "/notes/clip", body);
    useNotes.getState().apply([r.note]);
    return r;
  },
  /// 一条回答那一轮生成的文件复制进「附件」，返回文件名
  chatFiles: async (convId: string, messageId: string) => (await api<{ names: string[] }>("POST", "/notes/chat-files", { convId, messageId })).names,
  /// 服务器生成的 PDF（各端同一套排版）。服务器没有启用沙盒时返回 null（网页退回浏览器打印）
  pdf: async (id: string): Promise<{ blob: Blob; name: string } | null> => {
    const h = new Headers();
    auth.headers(h);
    // 网络断了或卡住：最多等 3 分钟（和 iOS 一样），出错后马上解锁笔记，提示重试
    const res = await fetch(`/api/notes/pdf?${q({ id })}`, { headers: h, signal: AbortSignal.timeout(180_000) })
      .catch((e: unknown) => {
        const timeout = e instanceof DOMException && e.name === "TimeoutError";
        throw new APIError(timeout ? t("生成 PDF 超时，请稍后再试") : t("网络中断，没有导出 PDF。笔记没有改动，联网后再导出一次"), 0);
      });
    if (res.status === 503) return null;
    if (!res.ok) {
      const msg = await res.json().then((b: { error?: string }) => b.error).catch(() => null);
      throw new APIError(msg || t("生成 PDF 失败（{status}）", { status: res.status }), res.status);
    }
    const cd = res.headers.get("content-disposition") ?? "";
    const name = decodeURIComponent(/filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1] ?? "note.pdf");
    return { blob: await res.blob(), name };
  },
  /// 附件（图片等）的本地地址：带上登录信息下载后转成 object URL
  rawURL: async (id: string): Promise<string> => {
    const h = new Headers();
    auth.headers(h);
    const res = await fetch(`/api/notes/raw?${q({ id })}`, { headers: h });
    if (!res.ok) throw new APIError(t("读取失败（{status}）", { status: res.status }), res.status);
    return URL.createObjectURL(await res.blob());
  },
};

const textCache = new Map<string, Promise<string>>();
/// 文本附件（.html 等）的内容，同一个版本只下载一次
export function cachedText(n: NoteMeta): Promise<string> {
  const k = `${n.id}:${n.rev}`;
  let p = textCache.get(k);
  if (!p) {
    const h = new Headers();
    auth.headers(h);
    p = fetch(`/api/notes/raw?${q({ id: n.id })}`, { headers: h }).then((r) => {
      if (!r.ok) throw new APIError(t("读取失败（{status}）", { status: r.status }), r.status);
      return r.text();
    });
    textCache.set(k, p);
    p.catch(() => textCache.delete(k));
  }
  return p;
}

// MARK: 路径工具（和服务器 src/notes/paths.ts 同一套规则）

export { normalizePath, baseName, parentDir, isMarkdown, resolveLink, parseLinks, safeFileName, linkKey } from "../../src/notes/paths";

const blobCache = new Map<string, Promise<string>>();
/// 同一个附件版本只下载一次
export function cachedRaw(n: NoteMeta): Promise<string> {
  const k = `${n.id}:${n.rev}`;
  let p = blobCache.get(k);
  if (!p) { p = NotesAPI.rawURL(n.id); blobCache.set(k, p); p.catch(() => blobCache.delete(k)); }
  return p;
}
