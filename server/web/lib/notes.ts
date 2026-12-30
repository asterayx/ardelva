import { sha256Hex, baseName as pathBaseName, isMarkdown as pathIsMarkdown, linkKey as pathLinkKey, parentDir as pathParentDir, pathKey } from "../../src/notes/paths";
// 网页端的笔记库：清单按 seq 增量同步（收到 notes_changed 就拉一次），内容按需读取。
import { t } from "./i18n";
import { create } from "zustand";
import { api, auth, API, libraryFetch, APIError, upload, openBlob } from "./api";
import type { NoteMeta, SaveResult, TrashEntry } from "../../src/notes/types";

export type { NoteMeta, SaveResult, TrashEntry };

interface NotesState {
  /// id → 笔记（不含已删除）
  notes: Record<string, NoteMeta>;
  seq: number;
  version: number;
  /// 若最近一次 apply 仅更新了单篇已有笔记的正文/修订号（未改动路径、标题、类型、图标或增删），记录该笔记 id 以便编辑器跳过冗余的全量预览重建
  lastApplyOnlyId: string | null;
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
  version: 0,
  lastApplyOnlyId: null,
  loaded: false,
  error: null,
  async refresh() {
    if (inflight) { again = true; return inflight; }
    inflight = (async () => {
      try {
        do {
          again = false;
          // 一轮清单只发布一次。翻页过程中失败时保留原 seq，下次从已发布的位置重试。
          let since = get().seq;
          const changes: NoteMeta[] = [];
          for (;;) {
            const r = await api<{ seq: number; changes: NoteMeta[]; more?: boolean }>("GET", `/notes?since=${since}&limit=512`);
            changes.push(...r.changes);
            if (r.more && r.seq <= since) throw new Error(t("加载失败"));
            since = r.seq;
            if (!r.more) break;
          }
          get().apply(changes);
          set({ seq: since, loaded: true, error: null });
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
    const prev = get().notes;
    const notes = { ...prev };
    let changed = false;
    let onlyId: string | null = null;
    let contentOnlySingle = true;
    for (const n of list) {
      const old = notes[n.id];
      if (old && old.seq > n.seq) continue;
      if (n.deleted) {
        if (n.id in notes) {
          delete notes[n.id];
          changed = true;
          contentOnlySingle = false;
        }
      } else {
        const sameMeta = !!old && old.path === n.path && old.kind === n.kind && old.title === n.title && old.icon === n.icon;
        if (!sameMeta || (onlyId !== null && onlyId !== n.id)) contentOnlySingle = false;
        else onlyId = n.id;
        notes[n.id] = n;
        changed = true;
      }
    }
    if (changed) set((s) => ({ notes, version: s.version + 1, lastApplyOnlyId: contentOnlySingle ? onlyId : null }));
  },
}));

interface NoteLookupIndex {
  mdByPathKey: Map<string, NoteMeta>;
  mdByLinkKey: Map<string, NoteMeta[]>;
  fileByPath: Map<string, NoteMeta>;
  fileByBase: Map<string, NoteMeta>;
}
const noteIndexCache = new WeakMap<object, NoteLookupIndex>();

function getNoteIndex(source: Record<string, NoteMeta> | NoteMeta[]): NoteLookupIndex {
  const cached = noteIndexCache.get(source);
  if (cached) return cached;
  const mdByPathKey = new Map<string, NoteMeta>();
  const mdByLinkKey = new Map<string, NoteMeta[]>();
  const fileByPath = new Map<string, NoteMeta>();
  const fileByBase = new Map<string, NoteMeta>();
  const list = Array.isArray(source) ? source : Object.values(source);
  for (const n of list) {
    if (n.deleted) continue;
    if (n.kind === "md") {
      const pk = pathKey(n.path);
      if (!mdByPathKey.has(pk)) mdByPathKey.set(pk, n);
      const lk = pathLinkKey(n.path);
      const bucket = mdByLinkKey.get(lk);
      if (bucket) bucket.push(n);
      else mdByLinkKey.set(lk, [n]);
    } else if (n.kind === "file") {
      const lp = n.path.toLowerCase();
      if (!fileByPath.has(lp)) fileByPath.set(lp, n);
      const lb = pathBaseName(n.path).toLowerCase();
      if (!fileByBase.has(lb)) fileByBase.set(lb, n);
    }
  }
  const index: NoteLookupIndex = { mdByPathKey, mdByLinkKey, fileByPath, fileByBase };
  noteIndexCache.set(source, index);
  return index;
}

/// O(1) 笔记双链解析（与 resolveLink 语义一致，按 notes 对象引用 WeakMap 缓存索引，避免编辑器每次按键 O(N) 扫描全库）
export function resolveNoteFast(source: Record<string, NoteMeta> | NoteMeta[], target: string, from?: string): NoteMeta | null {
  const t = target.replace(/^\/+/, "");
  if (!t) return null;
  const idx = getNoteIndex(source);
  const withExt = pathIsMarkdown(t) ? t : `${t}.md`;
  const exact = idx.mdByPathKey.get(pathKey(withExt)) ?? idx.mdByPathKey.get(pathKey(t));
  if (exact) return exact;
  const hits = idx.mdByLinkKey.get(pathLinkKey(t));
  if (!hits || !hits.length) return null;
  if (hits.length === 1) return hits[0];
  const dir = from ? pathParentDir(from) : "";
  let best = hits[0];
  let bestSame = pathParentDir(best.path) === dir ? 1 : 0;
  let bestDepth = best.path.split("/").length;
  for (let i = 1; i < hits.length; i++) {
    const cur = hits[i];
    const same = pathParentDir(cur.path) === dir ? 1 : 0;
    const depth = cur.path.split("/").length;
    if (same > bestSame || (same === bestSame && (depth < bestDepth || (depth === bestDepth && cur.path.length < best.path.length)))) {
      best = cur;
      bestSame = same;
      bestDepth = depth;
    }
  }
  return best;
}

/// O(1) 附件文件查找（先按完整路径小写，再按文件名小写）
export function findFileFast(source: Record<string, NoteMeta> | NoteMeta[], target: string): NoteMeta | null {
  if (!target) return null;
  const idx = getNoteIndex(source);
  const k = target.toLowerCase();
  const exact = idx.fileByPath.get(k);
  if (exact) return exact;
  const tail = k.split("/").pop();
  return tail ? (idx.fileByBase.get(tail) ?? null) : null;
}

/// 对话关联的那篇笔记现在的 id：笔记删掉后又在同一路径新建了（比如今天的手帐），按路径找到新的那篇
export function subjectNoteId(subject: { id: string; path: string }): string {
  const notes = useNotes.getState().notes;
  if (notes[subject.id]) return subject.id;
  const hit = resolveNoteFast(notes, subject.path);
  if (hit && hit.path.toLowerCase() === subject.path.toLowerCase()) return hit.id;
  const k = subject.path.toLowerCase();
  return Object.values(notes).find((n) => n.path.toLowerCase() === k)?.id ?? subject.id;
}

const q = (o: Record<string, string | number | undefined | null>) =>
  new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)])).toString();

/// 这个标签页的标识：服务器据此认出同一个标签页接连上传的各版（同一个浏览器的不同标签页算不同的客户端）
export const TAB_CLIENT = Math.random().toString(36).slice(2, 10);

let tabPresenceEpoch = 0;
/// 标签页内单调递增的在线状态代次：组件卸载重挂不回零，保证同标签立即重入不被 25 秒离开记录拦截
export function nextPresenceEpoch(): number {
  return ++tabPresenceEpoch;
}

/// 手帐里能交给助理当素材的一条：首页说的那句话（id 是那条用户消息）、所在对话、已经写成的页面（→ [[页面]]）
export interface JotChat { id: string; convId: string; title: string; time: string | null; text: string; links: string[] }
export type { ImportResult } from "../../src/notes/importer";
import type { ImportResult } from "../../src/notes/importer";

// 新请求按 requestId 幂等。只有旧消息使用当时的 callId 查找回执。
async function assistantNotePath(convId: string, receiptId: string, name: string, args: string) {
  const receipt = await sha256Hex(JSON.stringify([convId, receiptId, name, JSON.parse(args)]));
  if (!auth.localLibrary || auth.changed()) throw new Error(t("登录身份已更新"));
  return "/notes/_assistant?receipt=" + receipt;
}

export const NotesAPI = {
  /// 导入文档（.md、.docx、.zip）到文件夹
  importFile: (file: File, folder: string, onProgress?: (loaded: number, total: number) => void, direct = false) =>
    upload<ImportResult>(`/notes/import?${q({ name: file.name, folder, direct: direct ? "1" : "0" })}`, file, onProgress),
  read: (id: string) => api<{ note: NoteMeta; content: string | null }>("GET", `/notes/file?${q({ id })}`),
  /// keepalive：页面关掉时也把请求发完（浏览器限制请求体 64 KB，超过时不带这个标记）
  save: async (body: { id?: string; path: string; baseRev: number; content: string; client?: string; strictRev?: boolean }, opts?: { keepalive?: boolean }) => {
    const keepalive = !!opts?.keepalive && new Blob([body.content]).size < 60_000;
    const r = await api<SaveResult>("PUT", "/notes/file", { ...body, client: body.client ?? TAB_CLIENT }, keepalive ? { keepalive } : undefined);
    useNotes.getState().apply([r.note, ...(r.conflict ? [r.conflict] : [])]);
    return r;
  },
  isLocalFolderTool: (name:string) => auth.localLibrary && /^folder_note_(list|read|create|append|edit|move|delete)$/.test(name),
  runFolderTool: async (convId:string,receiptId:string,name:string,args:string) => {
    const {conversation,run}=await API.conversation(convId);
    if(!auth.localLibrary || auth.changed() || run?.localLibraryId!==auth.localLibraryId || conversation.subject?.kind!=="folder") throw new Error("工作知识库已变化，请重新选择");
    const receipt=await sha256Hex(JSON.stringify([convId,receiptId,name,JSON.parse(args)]));
    const result=await api<{text:string}>("POST","/notes/_folder?id="+encodeURIComponent(conversation.subject.id),{name:name.replace(/^folder_/,""),args:JSON.parse(args),receipt});
    await useNotes.getState().refresh();
    return result.text;
  },
  isLocalNoteWrite: (name: string) => auth.localLibrary && (name === "note_create" || name === "note_append"),
  // 只允许写当前浏览器的个人库。API 返回前 IndexedDB 事务已经提交。
  assistantNote: async (convId: string, receiptId: string, name: string, args: string) =>
    api<{ note: NoteMeta | null; deleted?: boolean }>("GET", await assistantNotePath(convId, receiptId, name, args)),
  saveAssistantNote: async (convId: string, receiptId: string, name: string, args: string, restore = false) => {
    const path = await assistantNotePath(convId, receiptId, name, args);
    const { note } = await api<{ note: NoteMeta }>("POST", path, { name, args: JSON.parse(args), restore });
    useNotes.getState().apply([note]);
    return note;
  },
  /// 今天的手帐：有就返回，没有就按日记模板新建
  today: async () => {
    const r = await api<{ note: NoteMeta }>("POST", "/notes/today");
    useNotes.getState().apply([r.note]);
    return r.note;
  },
  /// 这篇手帐里能当素材的随心聊条目（写成博客、转成页面、并入前挑）
  journalChats: (id: string) => api<{ items: JotChat[] }>("GET", `/notes/journal/chats?${q({ id })}`),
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
    if (!auth.syncedLibrary) useNotes.getState().apply(r.restored);
    return r.restored;
  },
  purge: (ids: string[]) => api<{ purged: number }>("POST", "/notes/trash/purge", { ids }),
  emptyTrash: () => api<{ purged: number }>("DELETE", "/notes/trash"),
  /// 文件夹图标（emoji 或内置图标名；null 去掉）
  folderIcon: async (path: string, icon: string | null) => {
    const r = await api<{ note: NoteMeta }>("POST", "/notes/folder-icon", { path, icon });
    useNotes.getState().apply([r.note]);
    return r.note;
  },
  mkdir: async (path: string) => {
    const r = await api<{ note: NoteMeta }>("POST", "/notes/dir", { path });
    useNotes.getState().apply([r.note]);
    return r.note;
  },
  move: async (ref: { id?: string; from?: string; baseRev?: number }, to: string) => {
    const r = await api<{ moved: NoteMeta[]; relinked: NoteMeta[] }>("POST", "/notes/move", { ...ref, to });
    useNotes.getState().apply([...r.moved, ...r.relinked]);
    return r;
  },
  upload: async (path: string, file: Blob) => {
    const r = await api<{ note: NoteMeta }>("PUT", `/notes/blob?${q({ path })}`, file, { headers: { "content-type": file.type || "application/octet-stream" } });
    useNotes.getState().apply([r.note]);
    return r.note;
  },
  /// 第一次用时放进默认模板（服务器只放一次）；restore：用户点了「补回默认模板」，删掉的也重新放一份
  seedTemplates: (prefs?: {notesTemplateFolder:string;language?:string;notesDailyTemplate:string}, restore = false) => api<{ seeded: string[] }>("POST", `/notes/seed-templates${restore ? "?restore=1" : ""}`,prefs),
  backlinks: (path: string) => api<{ note: NoteMeta; lines: string[]; matches?: { line: number; text: string }[] }[]>("GET", `/notes/backlinks?${q({ path })}`),
  unlinkedMentions: (path: string) => api<{
    items: { note: NoteMeta; sourceRev: number; targetId: string; matches: import("../../src/notes/paths").UnlinkedMentionMatch[] }[];
    truncated: boolean;
  }>("GET", `/notes/mentions?${q({ path })}`),
  exportDocx: async (id: string): Promise<Blob> => {
    const h = new Headers();
    auth.headers(h);
    const res = await libraryFetch(`/notes/export/docx?${q({ id })}`, { headers: h });
    if (!res.ok) {
      const msg = await res.json().then((d: { error?: string }) => d?.error).catch(() => "");
      throw new APIError(msg || t("导出失败（{status}）", { status: res.status }), res.status);
    }
    return res.blob();
  },
  exportZip: async (id: string): Promise<{ blob: Blob; missing: string[] }> => {
    const h = new Headers();
    auth.headers(h);
    const res = await libraryFetch(`/notes/export/zip?${q({ id })}`, { headers: h });
    if (!res.ok) {
      const msg = await res.json().then((d: { error?: string }) => d?.error).catch(() => "");
      throw new APIError(msg || t("导出失败（{status}）", { status: res.status }), res.status);
    }
    const rawMissing = res.headers.get("x-export-missing");
    const missing = rawMissing ? decodeURIComponent(rawMissing).split(",").filter(Boolean) : [];
    return { blob: await res.blob(), missing };
  },
  search: (text: string) => api<{ note: NoteMeta; snippet: string }[]>("GET", `/notes/search?${q({ q: text })}`),
  revisions: (id: string) => api<{ rev: number; mtime: number; device: string | null; size: number }[]>("GET", `/notes/revisions?${q({ id })}`),
  revision: (id: string, rev: number) => api<{ rev: number; content: string }>("GET", `/notes/revisions?${q({ id, rev })}`),
  fromChat: async (body: { convId: string; messageIds?: string[]; appendTo?: string; folder?: string; title?: string }) => {
    const r = await api<SaveResult>("POST", "/notes/from-chat", body);
    if (!auth.syncedLibrary) useNotes.getState().apply([r.note]);
    return r;
  },
  /// 存一个附件（服务器起不重复的名字，同样内容不重复存），返回文件名
  attach: async (file: Blob, filename: string) =>
    (await api<{ name: string }>("POST", `/notes/attach?${q({ filename })}`, file, { headers: { "content-type": file.type || "application/octet-stream" } })).name,
  /// 对话里生成的文件复制进「附件」，返回文件名
  attachFile: async (key: string, filename: string) => (await api<{ name: string }>("POST", "/notes/attach", { key, filename })).name,
  /// 对话里生成的 Markdown 文件或剪藏内容存成新笔记，或追加到 appendTo
  clip: async (body: { convId?: string; title?: string; folder?: string; appendTo?: string } & ({ markdown: string } | { markdownKey: string })) => {
    // 仅本机的库读不到对话存储，先下载原文，再交给本机的同一保存接口。
    let source: typeof body | { markdown: string; verbatim: boolean } = body;
    if (auth.localLibrary && "markdownKey" in body) {
      const { markdownKey, ...destination } = body;
      const owner = auth.userId;
      const markdown = await (await API.blob(markdownKey)).text();
      if (!auth.localLibrary || auth.changed() || auth.userId !== owner) throw new APIError(t("请重新登录"), 401);
      source = { ...destination, markdown, verbatim: true };
    }
    const r = await api<SaveResult>("POST", "/notes/clip", source);
    if (!auth.syncedLibrary || !("markdownKey" in body)) useNotes.getState().apply([r.note]);
    return r;
  },
  /// 一条回答那一轮生成的文件复制进「附件」，返回文件名
  chatFiles: async (convId: string, messageId: string) => (await api<{ names: string[] }>("POST", "/notes/chat-files", { convId, messageId })).names,
  /// 附件（图片等）的本地地址：带上登录信息下载后转成 object URL；.svg 等类型为 octet-stream 时按扩展名补全
  rawURL: async (id: string, path?: string): Promise<string> => {
    const h = new Headers();
    auth.headers(h);
    const res = await libraryFetch(`/notes/raw?${q({ id })}`, { headers: h });
    if (!res.ok) throw new APIError(t("读取失败（{status}）", { status: res.status }), res.status);
    let blob = await res.blob();
    if (path && (!blob.type || blob.type === "application/octet-stream")) {
      const ext = path.split(".").pop()?.toLowerCase() ?? "";
      const mime = RAW_IMAGE_TYPES[ext];
      if (mime) blob = new Blob([blob], { type: mime });
    }
    return URL.createObjectURL(blob);
  },
};

const RAW_IMAGE_TYPES: Record<string, string> = {
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif", heic: "image/heic",
};

const textCache = new Map<string, Promise<string>>();
/// 文本附件（.html 等）的内容，同一个版本只下载一次
export function cachedText(n: NoteMeta): Promise<string> {
  const k = `${n.id}:${n.rev}`;
  let p = textCache.get(k);
  if (!p) {
    const h = new Headers();
    auth.headers(h);
    p = libraryFetch(`/notes/raw?${q({ id: n.id })}`, { headers: h }).then((r) => {
      if (!r.ok) throw new APIError(t("读取失败（{status}）", { status: r.status }), r.status);
      return r.text();
    });
    textCache.set(k, p);
    p.catch(() => textCache.delete(k));
  }
  return p;
}

// MARK: 路径工具（和服务器 src/notes/paths.ts 同一套规则）

export { normalizePath, baseName, parentDir, isMarkdown, resolveLink, parseLinks, findUnlinkedMentionsInMarkdown, resolveValidatedMention, buildDisambiguatedWikiLink, safeFileName, linkKey, MAX_ATTACHMENT_BYTES, MAX_IMPORT_BYTES, MAX_NOTE_BYTES, importSizeLimit, markdownTooLarge, type UnlinkedMentionMatch } from "../../src/notes/paths";

const blobCache = new Map<string, {url:Promise<string>;size:number}>();
const mobileReader = () => matchMedia("(max-width: 820px), (pointer: coarse)").matches;
export function cachedRaw(n: NoteMeta): Promise<string> {
  const k = JSON.stringify([auth.userId,n.id,n.hash || n.rev]);
  const entry = blobCache.get(k);
  if (entry) { blobCache.delete(k); blobCache.set(k,entry); return entry.url; }
  const url = NotesAPI.rawURL(n.id, n.path);
  const budget = (mobileReader() ? 64 : 256)*1024*1024;
  blobCache.set(k,{url,size:n.size});
  url.catch(()=>{ if(blobCache.get(k)?.url===url)blobCache.delete(k); });
  let bytes=Array.from(blobCache.values()).reduce((sum,e)=>sum+e.size,0);
  for(const [key,old] of blobCache) {
    if(bytes<=budget && blobCache.size<=150) break;
    blobCache.delete(key);
    bytes-=old.size;
    void old.url.then(u=>setTimeout(()=>URL.revokeObjectURL(u),60000),()=>undefined);
  }
  return url;
}

/// 在新标签页打开附件
export async function openAttachment(n: NoteMeta): Promise<void> {
  const h = new Headers();
  auth.headers(h);
  const res = await libraryFetch(`/notes/raw?${q({ id: n.id })}`, { headers: h });
  if (!res.ok) throw new APIError(t("读取失败（{status}）", { status: res.status }), res.status);
  openBlob(await res.blob(), n.path.split("/").pop() ?? "file");
}
