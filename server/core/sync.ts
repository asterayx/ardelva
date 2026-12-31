// 设备上的笔记库和服务器的双向同步（App 里离线写的笔记、待办，联网后靠它传上去）。
// 「拉下来什么、传上去什么、哪些算改名、哪些要合并、冲突了怎么办」全在这里；
// App（Ardelva/Notes/NoteSync.swift）只做两件事：读写文件、发请求。测试里用内存里的文件夹对着真正的 NotesService 跑（test/note-sync.test.ts）。
//
// 规则：
// - 按 id 跟踪每个文件：上次和服务器一致时的路径、版本（rev）、内容哈希
// - 拉取：GET /notes?since=<seq>，本机没改过的直接覆盖 / 移动 / 删除；本机也改了的留给上传时由服务器三方合并
// - 上传：哈希变了的带 baseRev 上传；新文件带新 id 上传；消失的文件如果有同内容的新文件就当成改名，否则删除
// - 冲突（两边改了同一处）：服务器上的版本留在原处，本机这次的内容另存为「冲突副本」，两份都在
//
// JavaScriptCore 里没有事件循环，所以写成一步一步的：每一步交出一个请求，App 发完把回答送回来（sync.start / sync.resume）。
import type { NoteMeta, NoteSaveResult } from "../src/protocol";
import { MAX_ATTACHMENT_BYTES, MAX_NOTE_BYTES, isMarkdown, normalizePath, normalizeStoredPath, pathKey } from "../src/notes/paths";
import { merge3 } from "../src/notes/merge";
import { planChanges } from "./syncPlan";
import { host } from "./host";

/// 同步状态里的一项：上次和服务器一致时的样子
export interface SyncEntry { id: string; path: string; kind: string; rev: number; hash: string; icon?: string | null }
export interface SyncState {
  identities?: Record<string,string>; seq: number; entries: Record<string, SyncEntry>;
  /// 拉取时先没下载的新附件（filesLater）：清单已经确认过，下一轮再下载。id → 服务器上的那一版
  later?: Record<string, LaterFile>;
}

/// 先没下载的附件：下载、核对、记入 entries 要用的字段
export type LaterFile = Pick<NoteMeta, "id" | "path" | "kind" | "rev" | "hash" | "size" | "mtime">;

export interface SyncFile { id?: string; icon?: string | null; path: string; dir: boolean; size: number }

/// 设备上的笔记库。路径相对笔记库、用 / 分隔
export interface SyncFiles {
  /// 现在的全部文件和文件夹（重新扫描，不用缓存）
  list(): SyncFile[];
  /// 文件内容的 SHA-256（十六进制小写）；不存在或是文件夹时为 null
  hash(path: string): string | null;
  /// 读成文本；不存在或不是 UTF-8 时为 null
  read(path: string): string | null;
  /// mtime：服务器记录的修改时间（毫秒）。给了就把文件的修改时间设成它，「最近打开」等列表显示的是笔记真正改过的时间，不是下载的时间
  write(path: string, content: string, mtime?: number): void;
  /// 删除文件或空文件夹
  remove(path: string): void;
  /// 移动（上级文件夹不存在时建好）；没移成返回 false
  move(from: string, to: string): boolean;
  mkdir(path: string): void;
  isEmptyDir(path: string): boolean;
}

/// App 提供的笔记库（Ardelva/Notes/NoteSync.swift）
export const hostFiles: SyncFiles = {
  list: () => host<SyncFile[]>("sync.list"),
  hash: (p) => host<string | null>("sync.hash", p),
  read: (p) => host<string | null>("sync.read", p),
  write: (p, c, t) => { host<null>("sync.write", p, c, t ?? null); },
  remove: (p) => { host<null>("sync.remove", p); },
  move: (a, b) => host<boolean>("sync.move", a, b),
  mkdir: (p) => { host<null>("sync.mkdir", p); },
  isEmptyDir: (p) => host<boolean>("sync.isEmptyDir", p),
};

/// 要 App 发的请求。path 是 /api 后面的部分
export type SyncRequest =
  /// body 是 JSON 文本
  | { kind: "json"; method: string; path: string; body?: string }
  /// 下载到 to。check 为 true 时：写入前本机这个文件的哈希必须还是 expect（null = 没有这个文件），变了就不写，回答 written: false。
  /// mtime：写好后把文件的修改时间设成它（服务器记录的修改时间，毫秒）
  | { kind: "download"; path: string; to: string; check: boolean; expect: string | null; mtime?: number }
  /// 把 from 这个文件的内容原样 PUT 上去
  | { kind: "upload"; path: string; from: string; contentType: string };

/// App 的回答。body 是回答的正文（JSON 文本）；没连上时给 error；用户取消了给 cancelled
export interface SyncReply { status?: number; body?: string; written?: boolean; error?: string; cancelled?: boolean }

/// 要告诉用户的事（文字由 App 按界面语言写）
export type SyncNotice =
  | { kind: "noteTooBig" | "notText" | "fileTooBig"; path: string }
  | { kind: "conflict" | "recovery"; path: string; copy: string };

export interface SyncStart {
  state: SyncState;
  /// 用户确认过：本机少了的那一大批文件确实要从服务器上删除
  allowMassDelete?: boolean;
  /// 本机还没有、服务器上新来的附件先不下载，记进 state.later（笔记先能用）。下一轮不带这一项时再下载
  filesLater?: boolean;
  /// 这一轮最多下载多少字节先前没下载的附件（state.later），至少一个；没给时全部下载。
  /// 分批下载、每批提交一次，别处新写的笔记不必等全部附件下完才看得到
  laterBudget?: number;
}

export interface SyncDone {
  state: SyncState;
  /// 没做完的原因：请求失败（status 是服务器的状态码，没连上时没有）
  error?: { status?: number; message: string };
  cancelled?: boolean;
  notices: SyncNotice[];
  /// 跟着服务器移动了的文件（旧路径 → 新路径）
  moved: Record<string, string>;
  /// 内容被同步改写了的文件（打开着的编辑器要重新载入）
  written: string[];
  /// 这次冲突时另存的副本
  conflictPath?: string;
  /// 本机一下子少了很多文件、先没在服务器上删除：少了几个。null = 没有这回事；没有这一项 = 这次没走到那一步，保持原样
  pendingMassDelete?: number | null;
  allowMassDelete: boolean;
}

export type SyncStep = { request: SyncRequest } | { done: SyncDone };

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
class Cancelled extends Error {}
class Unreachable extends Error {}

type Run<T> = Generator<SyncRequest, T, SyncReply>;

const IMAGE = /\.(png|jpe?g|gif|webp|heic|bmp)$/i;
function contentType(path: string): string {
  const m = IMAGE.exec(path);
  return m ? "image/" + m[1].toLowerCase().replace("jpg", "jpeg") : "application/octet-stream";
}

/// 新笔记的 id（JavaScriptCore 里没有 crypto.randomUUID）
function newId(): string {
  let s = "";
  for (let i = 0; i < 32; i++) {
    const r = Math.floor(Math.random() * 16);
    s += (i === 12 ? 4 : i === 16 ? (r & 3) | 8 : r).toString(16);
    if (i === 7 || i === 11 || i === 15 || i === 19) s += "-";
  }
  return s.toUpperCase();
}

function parse(body: string | undefined): unknown {
  if (!body) return null;
  try { return JSON.parse(body); } catch { return null; }
}

function checked(r: SyncReply): SyncReply {
  if (r.cancelled) throw new Cancelled();
  if (r.error !== undefined) throw new Unreachable(r.error);
  const status = r.status ?? 0;
  if (status < 200 || status >= 300) {
    const b = parse(r.body) as { error?: unknown } | null;
    throw new HttpError(status, typeof b?.error === "string" ? b.error : "");
  }
  return r;
}

/// 同步一次（拉取、上传；过程中又有变化就再来一轮）。每次 yield 一个请求，next(回答) 接着走
export function* runSync(files: SyncFiles, start: SyncStart): Run<SyncDone> {
  const state: SyncState = { seq: start.state.seq || 0, entries: { ...(start.state.entries ?? {}) },
    ...(start.state.later && Object.keys(start.state.later).length ? { later: { ...start.state.later } } : {}) };
  let filesLater = !!start.filesLater;
  const out: SyncDone = { state, notices: [], moved: {}, written: [], allowMassDelete: !!start.allowMassDelete };
  let again = false;
  const deferred = new Set<string>();
  // On first link, two devices can have independently seeded identical templates.
  // Keep the server ID through the next scan, without treating it as a replacement.
  const adopted = new Map<string, {local: string; remote: string}>();

  function* json<T>(method: string, path: string, body?: unknown): Run<T> {
    const r = checked(yield body === undefined ? { kind: "json", method, path } : { kind: "json", method, path, body: JSON.stringify(body) });
    return parse(r.body) as T;
  }
  const setEntry = (m: NoteMeta) => {
    state.entries[m.id] = { id: m.id, path: m.path, kind: m.kind, rev: m.rev, hash: m.hash, ...(m.kind === "dir" && m.icon ? { icon: m.icon } : {}) };
  };
  const writeLocal = (path: string, content: string, mtime?: number) => {
    files.write(path, content, mtime);
    out.written.push(path);
  };
  /// 扫描笔记库：路径 → 文件（不合规的路径不同步）
  const scan = () => {
    const m = new Map<string, SyncFile>();
    const legacy = new Set(Object.values(state.entries).filter(e => /[\[\]]/.test(e.path)).map(e => pathKey(e.path)));
    for (const f of files.list()) {
      // 老版本同步过的路径不能因命名规则收紧而被判定为本机删除；先按 NFC/斜杠规范化再比对。
      const stored = normalizeStoredPath(f.path);
      const p = stored && legacy.has(pathKey(stored)) ? stored : normalizePath(f.path);
      if (p) m.set(p, { ...f, path: p });
    }
    for (const [path,id] of Object.entries(start.state.identities ?? {})) {
      const item = m.get(path), old = state.entries[id];
      if (item && !item.id && (!old || old.path === path || !m.has(old.path))) item.id = id;
    }
    for (const [path, ids] of adopted) {
      const file = m.get(path);
      if (file?.id === ids.local) file.id = ids.remote;
    }
    return m;
  };

  /// 下载并写到本机。expect：开始下载时本机文件的哈希（null = 没有这个文件）；写入前本机已经变了就不写，返回 false
  function* download(m: NoteMeta & { content?: string }, expect?: string | null): Run<boolean> {
    const id = encodeURIComponent(m.id);
    if (m.kind === "md" && typeof m.content === "string") {
      // 清单里已经带了这一版的正文（服务器同一行读出，哈希就是 m.hash）
      if (expect !== undefined && files.hash(m.path) !== expect) return false;
      writeLocal(m.path, m.content, m.mtime);
      return true;
    }
    if (m.kind === "md") {
      const r = yield* json<{ note: NoteMeta; content?: string | null }>("GET", `/notes/file?id=${id}`);
      if (r.note.id !== m.id || r.note.hash !== m.hash || r.note.path !== m.path || typeof r.content !== "string")
        throw new HttpError(409, "下载期间笔记已改变，请重新同步");
      if (expect !== undefined && files.hash(m.path) !== expect) return false;
      writeLocal(m.path, r.content ?? "", r.note.mtime);
      return true;
    }
    const r = checked(yield { kind: "download", path: `/notes/raw?id=${id}&download=1`, to: m.path, check: expect !== undefined, expect: expect ?? null, ...(m.mtime ? { mtime: m.mtime } : {}) });
    if (r.written === false) return false;
    out.written.push(m.path);
    return true;
  }

  function* pull(): Run<void> {
    const local = scan();
    const byId = new Map([...local.values()].filter(f=>f.id).map(f=>[f.id,f]));
    while (true) {
      // content=1：小篇笔记的正文随清单返回，首次同步不必逐篇请求（老服务器忽略这个参数）
      const ch = yield* json<{ seq: number; changes: (NoteMeta & { content?: string })[]; more?: boolean }>("GET", `/notes?since=${state.seq}&limit=256&content=1`);
      yield* applyPage(ch.changes, local, byId);
      // A native download lost its compare-and-swap. Leave the page unacknowledged
      // and keep this path out of the upload pass until the next scan.
      if (deferred.size) return;
      if (ch.more && ch.seq <= state.seq) throw new Error("notes cursor did not advance");
      state.seq = ch.seq;
      if (!ch.more) return;
    }
  }

  function* applyPage(changes: (NoteMeta & { content?: string })[], local: Map<string, SyncFile>, byId: Map<string|undefined,SyncFile>): Run<void> {
    for (const m of changes) {
      // 清单又带来这个文件（改了、移动了、删了）：按新的这一版处理，不再按先前记下的那一版下载
      if (state.later?.[m.id]) {
        delete state.later[m.id];
        if (!Object.keys(state.later).length) delete state.later;
      }
      const e = state.entries[m.id];
      if (m.deleted) {
        if (!e) continue;
        const it = byId.get(e.id) ?? local.get(e.path);
        if (it && (!it.id || it.id === e.id)) {
          const path = it.path;
          if (it.dir) {
            if (files.isEmptyDir(path)) files.remove(path);
          } else {
            if (files.hash(path) === e.hash) {
              files.remove(path);
              if (files.hash(path)!==null) throw new Error("无法删除本机文件，请检查文件权限");
            }
            else {
              const copy = ".ardelva-recovery/" + newId() + "/" + path;
              if (!files.move(path, copy)) throw new Error("无法保留本机恢复稿");
              out.notices.push({kind:"recovery", path, copy});
            }
            local.delete(path);
          }
        }
        delete state.entries[m.id];
        continue;
      }
      const pending = byId.get(m.id);
      const occupant = local.get(m.path);
      if (occupant?.id && occupant.id !== m.id && !pending) {
        // Same-path replacement: keep the old revision for conditional DELETE.
        if (e && e.path===m.path && m.rev===e.rev) continue;
        if (e || state.entries[occupant.id]) throw new HttpError(409,"同名文件已变化，请先移动本机新文件");
        if (occupant.dir ? m.kind === "dir" : m.kind !== "dir" && files.hash(m.path) === m.hash) {
          adopted.set(m.path, {local: occupant.id, remote: m.id});
        }
      }
      if (e && pending && pending.path !== e.path && !local.has(e.path)) {
        // Preserve local rename intent until we have the remote version.
        // If both devices moved, follow the server and merge the body below.
        if (m.path === e.path && m.rev === e.rev) continue;
        if (m.path === e.path && m.kind!=="dir") {
          // Only this device renamed it. Move the confirmed remote version
          // before fetching it, without moving the local file back.
          const hash=files.hash(pending.path);
          if (hash!==e.hash && hash!==m.hash) throw new HttpError(409,"改名期间双方均有修改，请先保留本机副本");
          const result=yield* json<{moved:NoteMeta[];relinked:NoteMeta[]}>("POST","/notes/move",
            {id:m.id,from:m.path,to:pending.path,baseRev:m.rev});
          const moved=result.moved.find(x=>x.id===m.id && x.path===pending.path);
          if (!moved) throw new HttpError(409,"移动未确认，请重新同步");
          state.entries[m.id]={...e,path:pending.path};
          if (hash!==moved.hash && !(yield* download(moved,hash))) {
            throw new HttpError(409,"下载期间本机已编辑，请重新同步");
          }
          setEntry(moved);
          again=true;
          continue;
        }
        if (pending.path !== m.path) {
          if (local.has(m.path) || !files.move(pending.path,m.path)) throw new Error("同步移动目标已存在");
          local.delete(pending.path);
          local.set(m.path,{...pending,path:m.path});
          out.moved[pending.path] = m.path;
        }
        state.entries[m.id] = {...e,path:m.path};
      }
      // 别处改了名 / 移动：本机文件跟着移动
      if (e && e.path !== m.path && local.has(e.path) && !local.has(m.path)) {
        if (files.move(e.path, m.path)) {
          if (e.kind === "dir") {
            // 文件系统已递归移动整棵树，更新快照，避免把修改过的子文件误判为删除。
            for (const [path, child] of [...local]) {
              if (!path.startsWith(e.path + "/")) continue;
              const to = m.path + path.slice(e.path.length);
              local.delete(path);
              local.set(to, { ...child, path: to });
              out.moved[path] = to;
            }
            for (const child of Object.values(state.entries)) {
              if (child.path.startsWith(e.path + "/")) state.entries[child.id] = { ...child, path: m.path + child.path.slice(e.path.length) };
            }
          }
          out.moved[e.path] = m.path;
          local.set(m.path, { ...local.get(e.path)!, path: m.path });
          local.delete(e.path);
          state.entries[m.id] = { ...e, path: m.path };
        }
      }
      // 这一版本机已经有了（多半是自己刚传上去的）。本机没有这个文件 = 之后在本机删了，留给上传那一步去删，不能再下载回来
      const cur = state.entries[m.id];
      if (cur && cur.rev === m.rev && cur.hash === m.hash && cur.path === m.path) continue;
      if (m.kind === "dir") {
        files.mkdir(m.path);
        setEntry(m);
        continue;
      }
      const it = local.get(m.path);
      const localHash = it ? files.hash(m.path) : null;
      const unchanged = !it || localHash === m.hash || (!!cur && localHash === cur.hash);
      if (unchanged) {
        if (filesLater && m.kind === "file" && !it && !cur) {
          (state.later ??= {})[m.id] = { id: m.id, path: m.path, kind: m.kind, rev: m.rev, hash: m.hash, size: m.size, mtime: m.mtime };
          continue;
        }
        if (localHash !== m.hash) {
          // 下载期间本机又改了（或新建了）这个文件：不覆盖，留给上传时三方合并
          if (!(yield* download(m, localHash))) {
            if (m.kind==="file") deferred.add(m.path);
            continue;
          }
        }
        setEntry(m);
      }
      else if (m.kind === "file" && localHash) {
        // 二进制附件无法三方合并。保留本机版本为独立文件，原路径拉取远端内容。
        const ext = m.path.match(/\.[^./]+$/)?.[0] ?? "";
        const stem = m.path.slice(0, m.path.length - ext.length);
        let copy = "";
        for (let n=1; ; n++) {
          const suffix = "（冲突副本 " + localHash.slice(0,8) + (n>1 ? "-"+n : "") + "）" + ext;
          copy = stem.slice(0,300-suffix.length) + suffix;
          if (!local.has(copy) && !files.hash(copy)) break;
        }
        if (!files.move(m.path,copy)) throw new Error("无法保存附件冲突副本");
        local.set(copy,{path:copy,dir:false,size:it!.size});
        local.delete(m.path);
        if (!(yield* download(m,null))) throw new Error("下载期间附件已改变");
        setEntry(m);
        out.notices.push({kind:"conflict",path:m.path,copy});
      }
      // 否则本机也改了（或本机同一路径有一个没同步过、内容不一样的文件）：保留旧的 rev，上传时由服务器合并或另存副本
    }
  }

  function* uploadMarkdown(f: SyncFile, id: string, baseRev: number, sentHash: string): Run<void> {
    const path = f.path;
    if (f.size > MAX_NOTE_BYTES) { out.notices.push({ kind: "noteTooBig", path }); return; }
    const content = files.read(path);
    if (content === null) {
      if (files.hash(path) !== null) out.notices.push({ kind: "notText", path });
      return;
    }
    const r = yield* json<NoteSaveResult>("PUT", "/notes/file", { id, path, baseRev, content, operation:[id,baseRev,sentHash].join(":"), mtime: Date.now() });
    // 上传期间本机又改了：先不覆盖，下次上传时再合并
    if (files.hash(path) !== sentHash) {
      if (r.content == null && !r.conflict) {
        setEntry(r.note);
      } else if (!r.conflict && r.content != null && r.note.path === path) {
        // 服务器把这次上传和别处的修改合并了，而本机又接着改了：把本机的新修改合进服务器的结果，
        // 版本号跟上服务器，下次只上传新修改。不这样做的话下次上传会把自己的修改当成冲突，
        // 原文换成服务器的版本，刚写的内容被挪进冲突副本，看起来像被改回去了
        const now = files.read(path);
        const m = now === null ? null : merge3(content, r.content, now);
        if (m?.ok) {
          writeLocal(path, m.text);
          setEntry(r.note);
        }
      }
      again = true;
      return;
    }
    // An acknowledgement may carry a newer server path (e.g. a retried
    // unchanged save). Keep the previous cursor until pull can move the file.
    if (r.note.path !== path) throw new HttpError(409,"笔记已移动，请先同步");
    if (r.content != null) {
      writeLocal(r.note.path, r.content, r.note.mtime);   // 合并后的内容，或冲突时服务器上的版本
    }
    setEntry(r.note);
    if (r.conflict) {
      writeLocal(r.conflict.path, content);
      setEntry(r.conflict);
      out.conflictPath = r.conflict.path;
      out.notices.push({ kind: "conflict", path, copy: r.conflict.path });
    }
  }

  function* uploadFile(f: SyncFile, id: string | null): Run<void> {
    if (f.size > MAX_ATTACHMENT_BYTES) { out.notices.push({ kind: "fileTooBig", path: f.path }); return; }
    if (files.hash(f.path) === null) return;
    const baseRev = id ? state.entries[id]?.rev ?? 0 : 0;
    const q = "path=" + encodeURIComponent(f.path) + "&baseRev=" + baseRev + (id ? "&id=" + encodeURIComponent(id) : "");
    const r = checked(yield { kind: "upload", path: `/notes/blob?${q}`, from: f.path, contentType: contentType(f.path) });
    const b = parse(r.body) as { note?: NoteMeta } | null;
    if (!b?.note) throw new HttpError(r.status ?? 0, "bad reply");
    setEntry(b.note);
  }

  function* push(): Run<void> {
    const local = scan();
    const hashes = new Map<string, string>();
    for (const [p, it] of local) {
      if (it.dir) continue;
      const h = files.hash(p);
      if (h) hashes.set(p, h);
    }
    const entries = Object.values(state.entries);
    const { moves, removals, newFiles } = planChanges(entries, local, hashes);
    const mass = removals.length >= 20 && removals.length * 2 > entries.length;
    const holdDeletes = mass && !out.allowMassDelete;
    if (holdDeletes) out.pendingMassDelete = removals.length;
    if (!mass) out.pendingMassDelete = null;
    try {
      for (const [e, to] of moves) {
        const r = yield* json<{ moved: NoteMeta[]; relinked: NoteMeta[] }>("POST", "/notes/move", { id: e.id, from:e.path, baseRev:e.rev, to });
        for (const m of r.moved) {
          // 移动期间其他设备新增的子项要通过下一轮拉取，不能视为本机删除。
          if (local.has(m.path)) setEntry(m);
          else again = true;
        }
        if (r.relinked.length) again = true;
      }
      for (const e of removals) {
        if (holdDeletes) break;
        const id = encodeURIComponent(e.id);
        try {
          yield* json("DELETE", `/notes/file?id=${id}` + (e.kind === "dir" ? "&emptyOnly=1" : `&baseRev=${e.rev}`));
          delete state.entries[e.id];
        } catch (err) {
          if (err instanceof HttpError && err.status === 409) {
            if (e.kind === "dir") {
              files.mkdir(e.path);
              again = true;
              continue;
            }
            // 别处刚改过：不删，取回最新内容
            const r = yield* json<{ note: NoteMeta; content?: string | null }>("GET", `/notes/file?id=${id}`);
            if (r.note.id!==e.id || files.hash(r.note.path)!==null || scan().has(r.note.path))
              throw new HttpError(409,"删除期间路径已被占用，本机修改已保留");
            if (r.note.kind === "md" && typeof r.content==="string") writeLocal(r.note.path,r.content,r.note.mtime);
            else if (!(yield* download(r.note,null))) throw new HttpError(409,"下载期间本机已编辑，请重新同步");
            setEntry(r.note);
          } else if (err instanceof HttpError && err.status === 404) {
            delete state.entries[e.id];
          } else {
            throw err;
          }
        }
      }

      for (const e of Object.values(state.entries)) {
        const f = local.get(e.path);
        if (f?.dir && f.id === e.id && f.icon !== undefined && (f.icon ?? null) !== (e.icon ?? null) &&
            (start.state.entries[e.id]?.icon ?? null) !== (f.icon ?? null)) {
          const r = yield* json<{note:NoteMeta}>("POST","/notes/folder-icon",{path:e.path,icon:f.icon});
          setEntry(r.note);
        }
      }
      // 改过的文件
      const byPath = new Map<string, SyncEntry>();
      for (const e of Object.values(state.entries)) byPath.set(pathKey(e.path), e);
      for (const [p, it] of local) {
        if (it.dir) continue;
        const e = byPath.get(pathKey(p)), h = hashes.get(p);
        if (!e || (it.id && it.id!==e.id) || !h || h === e.hash || deferred.has(p)) continue;
        if (e.kind === "md") yield* uploadMarkdown(it, e.id, e.rev, h);
        else yield* uploadFile(it, e.id);
      }

      // 新文件、新的空文件夹
      for (const it of newFiles) {
        if (deferred.has(it.path) || (holdDeletes && byPath.has(pathKey(it.path)))) continue;
        if (it.dir) {
          if (!it.id && !files.isEmptyDir(it.path)) continue;
          const r = yield* json<{ note: NoteMeta }>("POST", "/notes/dir", { path: it.path, id: it.id });
          setEntry(r.note);
          if (it.icon) {
            const icon = yield* json<{note:NoteMeta}>("POST","/notes/folder-icon",{path:it.path,icon:it.icon});
            setEntry(icon.note);
          }
        } else if (isMarkdown(it.path)) {
          const h = hashes.get(it.path);
          if (h) yield* uploadMarkdown(it, it.id ?? newId(), 0, h);
        } else {
          yield* uploadFile(it, it.id && !state.entries[it.id] ? it.id : null);
        }
      }
    } finally {
      if (!holdDeletes) out.allowMassDelete = false;
    }
  }

  /// 先前没下载的附件：拉取已经跟上了服务器，按记下的那一版下载（和拉取时同一套规则，本机同路径有别的文件时一样另存副本）。
  /// 在上传之前做，本机同路径新建的文件才会被认成冲突，而不是当成新文件传上去
  function* fetchLater(): Run<void> {
    const local = scan();
    const byId = new Map([...local.values()].filter(f=>f.id).map(f=>[f.id,f]));
    const all = Object.values(state.later ?? {});
    const budget = start.laterBudget ?? Infinity;
    const files: LaterFile[] = [];
    let total = 0;
    for (const f of all) {
      if (files.length && total + (f.size ?? 0) > budget) break;
      files.push(f);
      total += f.size ?? 0;
    }
    // applyPage 只用到这几个字段（deleted 为假）
    yield* applyPage(files.map((f) => ({ ...f, deleted: false }) as NoteMeta), local, byId);
    // 下载时本机同路径刚好出现了文件（没写进去）：留到下次
    for (const f of files) if (deferred.has(f.path) && !state.entries[f.id]) (state.later ??= {})[f.id] = f;
  }

  let fetched = false;
  try {
    do {
      again = false;
      yield* pull();
      // 每次同步只下一批，剩下的留给下一轮（调用方在 state.later 还有时接着同步）
      if (!filesLater && !fetched && state.later && !deferred.size) { fetched = true; yield* fetchLater(); }
      yield* push();
    } while (again && !deferred.size);
  } catch (e) {
    if (e instanceof Cancelled) out.cancelled = true;
    else if (e instanceof HttpError) out.error = { status: e.status, message: e.message };
    else out.error = { message: e instanceof Error ? e.message : String(e) };
  }
  return out;
}

/// 「不删除，把本机少了的文件重新下载」：忘掉这些文件的同步记录、从头拉取，下次同步就会把它们当成服务器上新来的下载回来
export function forgetMissing(files: SyncFiles, state: SyncState): SyncState {
  const have = new Set<string>();
  for (const f of files.list()) {
    const p = normalizeStoredPath(f.path);
    if (p) have.add(pathKey(p));
  }
  const entries: Record<string, SyncEntry> = {};
  for (const e of Object.values(state.entries ?? {})) if (have.has(pathKey(e.path))) entries[e.id] = e;
  return { seq: 0, entries };
}

// MARK: 给 App 的两步接口

let running: Run<SyncDone> | null = null;

function step(r: IteratorResult<SyncRequest, SyncDone>): SyncStep {
  if (r.done) { running = null; return { done: r.value }; }
  return { request: r.value };
}

/// 开始同步：返回第一个请求（或者直接结束）。上一次没走完的作废
export function syncStart(start: SyncStart): SyncStep {
  running = runSync(hostFiles, start);
  return step(running.next());
}

/// 送回上一个请求的回答，返回下一个请求或结果
export function syncResume(reply: SyncReply): SyncStep {
  if (!running) throw new Error("sync is not running");
  return step(running.next(reply));
}
