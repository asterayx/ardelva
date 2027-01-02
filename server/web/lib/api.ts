// 网页端的 REST 客户端：同源 /api 使用 HttpOnly 会话，登录交换时才提交令牌
import type {
  ChatMessage, Conversation, RunRecord, UserConfig, ScheduledTask, Schedule, RunLog, OutputFile,
} from "../../src/protocol";
import type { MemoryItem, KnowledgeChunk } from "../../src/memory/model";
import { deliver, temporaryFailure, UnconfirmedDelivery, type Receipt } from "./delivery";
import { t, lang } from "./i18n";
import { shell, shellInvoke, shellSaveBlob } from "./shell";
import type { ConfigOrgInfo } from "../../src/org/model";

export type { ChatMessage, Conversation, RunRecord, UserConfig, ScheduledTask, Schedule, RunLog, OutputFile, MemoryItem, KnowledgeChunk };
export type { PendingCall, Attachment, ToolCall, RunStepLog } from "../../src/protocol";

const OWNER_KEY = "ardelva.activeAccount";
const OFFLINE_PROFILE_KEY = "ardelva.offlineProfile";
let identity: { userId: string; token: string; local:boolean; synced:boolean; demo:boolean; pushConfigured?:boolean; displayName?:string|null } | undefined;
const storedToken = () => localStorage.getItem(TOKEN_KEY) ?? "";
const TOKEN_KEY = "ardelva.token";
/// 用户主动退出过：下次登录让 Logto 重新询问账号，而不是沿用浏览器里还在的 Logto 登录状态
const SIGNED_OUT_KEY = "ardelva.signedOut";

/// 登录方式：通常是 Logto 登录后的 cookie 会话（脚本读不到）；
/// 旧版访问令牌只在升级时读取一次，交换为 HttpOnly 会话。
// The recorder is lazy loaded. Session teardown must not depend on another network fetch.
let beforeReset: (() => Promise<void>) | undefined;
export function onSessionEnd(fn: () => Promise<void>) { beforeReset = fn; }
export async function finishSession() { await beforeReset?.(); }

const freshConversations = new Set<string>();
export function markFreshConversation(id: string) { freshConversations.add(id); }

export const auth = {
  // 已加载的页面始终使用登录时的身份，不能在旧任务里读到另一标签页的新令牌。
  get userId(): string { return identity?.userId ?? ""; },
  get displayName(): string { return identity?.displayName ?? ""; },
  get token(): string { return identity?.token ?? storedToken(); },
  get pushConfigured(): boolean { return identity?.pushConfigured !== false; },
  socketQuery() {
    const params = new URLSearchParams();
    if (this.token) params.set("token", this.token);
    if (identity) params.set("expectedUser", identity.userId);
    return params.toString();
  },
  changed() {
    return identity && (identity.token !== storedToken() || identity.userId !== localStorage.getItem(OWNER_KEY));
  },
  watch(fn: () => void) {
    const check = (e: StorageEvent) => {
      if (e.storageArea !== localStorage || (e.key !== null && e.key !== TOKEN_KEY && e.key !== OWNER_KEY && e.key !== SIGNED_OUT_KEY)) return;
      if (!identity || this.changed()) fn();
    };
    window.addEventListener("storage", check);
    return () => window.removeEventListener("storage", check);
  },
  async exchange(token: string): Promise<Me> {
    if (!token || !/^[\x21-\x7E]+$/.test(token)) {
      throw new APIError(t("访问令牌格式不正确，请检查是否包含中文、空格或多余字符"), 400);
    }
    const previous = storedToken();
    const res = await fetch("/api/me", {cache:"no-store", credentials:"same-origin", redirect:"error",
      headers:{authorization:"Bearer " + token, "x-ardelva-browser":"1", "x-ardelva-lang": lang}});
    if (!res.ok) throw new APIError((await res.json().catch(()=>null))?.error || String(res.status), res.status);
    const me = await res.json();
    if (previous && storedToken() === previous) localStorage.removeItem(TOKEN_KEY);
    return me;
  },
  clear() {
    if (this.changed()) return;
    freshConversations.clear();
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith("space-draft:")) sessionStorage.removeItem(key);
      }
    } catch { /* 浏览器禁用存储 */ }
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(OFFLINE_PROFILE_KEY);
    if (identity) localStorage.removeItem(OWNER_KEY);
  },
  headers(h: Headers) {
    if (identity) h.set("x-ardelva-user", encodeURIComponent(identity.userId));
    if (this.token) h.set("authorization", `Bearer ${this.token}`);
    // cookie 会话的写操作必须带这个头（服务端据此防跨站请求）
    h.set("x-ardelva", "1");
    // 界面正在用的语言：服务器返回的出错说明按它翻译（账号没设语言时界面跟浏览器走）
    h.set("x-ardelva-lang", lang);
  },
  login(returnTo = location.pathname) {
    // App 壳：内置网页里不能做 Google 等登录，交给壳用系统浏览器走 PKCE，由壳直接交换为 HttpOnly 会话后重新载入
    if (shell) { void shellInvoke("shell_login", { returnTo }); return; }
    const fresh = localStorage.getItem(SIGNED_OUT_KEY) === "1" ? "&prompt=login" : "";
    location.href = `/auth/login?return=${encodeURIComponent(returnTo)}${fresh}`;
  },
  /// 登录成功后调用：之后的登录恢复默认（沿用 Logto 登录状态）
  get syncedLibrary() { return identity?.synced===true; },
  get demoReader() { return identity?.demo === true; },
  get localLibrary() { return identity?.local===true; },
  // 同一浏览器的标签页共用个人库，其他登录设备不能代写。
  get localLibraryId() {
    if (!identity?.local || this.changed()) return undefined;
    const key = "ardelva.libraryId." + identity.userId;
    const id = localStorage.getItem(key);
    if (id) return id;
    const fresh = crypto.randomUUID();
    localStorage.setItem(key, fresh);
    return fresh;
  },
  signedIn(userId: string, storage?:string, demo = false, email?: string | null, pushConfigured?: boolean, name?: string | null) {
    identity = { userId, token: storedToken(),local:storage==="local" || (demo && storage!=="sync"), synced:storage==="sync", demo, pushConfigured, displayName: name?.trim() || email?.trim() || null };
    localStorage.setItem(OWNER_KEY, userId);
    localStorage.removeItem(SIGNED_OUT_KEY);
    try {
      if (storage === "sync" && !demo) {
        localStorage.setItem(OFFLINE_PROFILE_KEY, JSON.stringify({ userId, personalStorage: "sync", email: email ?? null }));
      } else {
        localStorage.removeItem(OFFLINE_PROFILE_KEY);
      }
    } catch { /* 存储不可用时忽略 */ }
  },
  /// 离线冷启动时用于恢复本机已有 SQLite 个人库副本的身份（不含任何密钥或令牌，退出/401 时立即清除）
  offlineProfile(): { userId: string; personalStorage: "sync"; email: string | null } | null {
    try {
      if (localStorage.getItem(SIGNED_OUT_KEY) === "1") return null;
      const raw = localStorage.getItem(OFFLINE_PROFILE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { userId?: unknown; personalStorage?: unknown; email?: unknown };
      if (typeof parsed.userId !== "string" || !parsed.userId || parsed.personalStorage !== "sync") return null;
      if (localStorage.getItem(OWNER_KEY) !== parsed.userId) return null;
      return { userId: parsed.userId, personalStorage: "sync", email: typeof parsed.email === "string" ? parsed.email : null };
    } catch {
      return null;
    }
  },
  async logout() {
    const h = new Headers();
    this.headers(h);
    const res = await fetch("/auth/logout", { method: "POST", headers: h, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new APIError(res.statusText || String(res.status), res.status);
    this.clear();
    localStorage.setItem(SIGNED_OUT_KEY, "1");
  },
};

// 兼容没有 AbortSignal.timeout 的旧版 Safari。
async function timedRequest<T>(ms: number, request: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await request(controller.signal); }
  finally { clearTimeout(timer); }
}

export class APIError extends Error {
  constructor(message: string, public status: number, public conflict?: {current:string;rev?:number;version?:number}, public code?: string, public existingId?: string) { super(message); }
}

async function responseError(res: Response): Promise<never> {
  let msg = `${res.status} ${res.statusText}`;
  let conflict: APIError["conflict"];
  let code: string | undefined, existingId: string | undefined;
  try {
    const j = await res.json() as { error?: string; code?: string; existingId?: string; current?: string; rev?: number; version?: number };
    if (j.error) msg = j.error;
    code = j.code;
    existingId = j.existingId;
    if (res.status === 409 && typeof j.current === "string") {
      conflict = { current: j.current, rev: j.rev, version: j.version };
    }
  } catch { /* 不是 JSON */ }
  throw new APIError(msg, res.status, conflict, code, existingId);
}

/// 401 时通知界面回到登录页
export const unauthorized = new EventTarget();

export const personalPath=(path:string)=>/^\/(notes|tables)(?:[/?]|$)/.test(path);
export async function libraryFetch(path:string,init:RequestInit) {
  const publishesLink=init.method==="POST" && /^\/links(?:\/preview|\/[^/]+\/publish)?$/.test(path);
  if (auth.syncedLibrary && (personalPath(path) || publishesLink ||
      /^\/(light-apps|skills|meetings(?!\/[^/]+\/chunks)|shares|mail\/check|o\/[^/]+\/spaces\/[^/]+\/copyTables)(?:[/?]|$)/.test(path))) {
    if (auth.changed()) throw Error("登录身份已更新");
    return (await import("./personalSync")).personalRequest(path,init);
  }
  if(auth.localLibrary && auth.demoReader && /^\/light-apps(?:[/?]|$)/.test(path) && path!=="/light-apps/device"){
    if(auth.changed())throw Error("登录身份已更新");
    const user=auth.userId;
    const {withLibrary,executeLocal}=await import("./device");
    const check=()=>{if(auth.changed() || auth.userId!==user)throw Error("登录身份已更新");};
    const remote=async <T>(action:string,data:string)=>{
      check();
      return api<T>("POST","/light-apps/device",{action,data},{signal:init.signal});
    };
    return withLibrary(user,store=>{
      check();
      return executeLocal(store,path,init,{
        language:lang,
        messages:async id=>{check();return (await API.conversation(id)).messages;},
        complete:(action,data)=>remote<string>(action,data),
        search:data=>remote("search",data),
        read:(key,ticket)=>{check();return api("POST","/links/read",{key,ticket});},
      });
    },check);
  }
  if(!auth.localLibrary||!personalPath(path))return fetch("/api"+path,init);
  if(auth.changed())throw new Error("登录身份已更新");
  const user=auth.userId;
  return (await import("./device")).localRequest(user,path,init);
}

export async function apiResponse(method: string, path: string, body?: unknown, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  auth.headers(headers);
  let payload: BodyInit | undefined;
  if (body instanceof Blob || body instanceof ArrayBuffer) payload = body as BodyInit;
  else if (body !== undefined) { headers.set("content-type", "application/json"); payload = JSON.stringify(body); }
  if(auth.localLibrary&&method==="POST"&&/^\/o\/[^/]+\/spaces\/[0-9a-f-]+\/copyTables$/.test(path)){
    const selected=await apiResponse("POST","/tables/_selected",body);
    payload=await selected.text();
    if(auth.changed())throw Error("登录身份已更新");
  }
  const res = await libraryFetch(path, { ...init, method, headers, body: payload });
  if (res.status === 401) unauthorized.dispatchEvent(new Event("401"));
  if (!res.ok) {
    return responseError(res);
  }
  return res;
}

export async function api<T = unknown>(method: string, path: string, body?: unknown, init?: RequestInit): Promise<T> {
  const res = await apiResponse(method, path, body, init);
  const type = res.headers.get("content-type") ?? "";
  return (type.includes("json") ? await res.json() : await res.text()) as T;
}

/// 上传文件，带上传进度（fetch 拿不到上传进度）。返回 JSON
export function upload<T = unknown>(path: string, file: Blob, onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal): Promise<T> {
  if((auth.localLibrary||auth.syncedLibrary)&&personalPath(path))return api<T>("POST",path,file,{signal}).then(r=>{onProgress?.(file.size,file.size);return r});
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("已取消", "AbortError"));
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api${path}`);
    const headers = new Headers({ "content-type": file.type || "application/octet-stream" });
    auth.headers(headers);
    headers.forEach((v, k) => xhr.setRequestHeader(k, v));
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded, e.total); };
    xhr.onload = () => {
      if (xhr.status === 401) unauthorized.dispatchEvent(new Event("401"));
      let body: unknown = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* 不是 JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as T);
      else reject(new APIError((body as { error?: string } | null)?.error ?? (xhr.status === 413 ? t("文件太大") : `${xhr.status} ${xhr.statusText}`), xhr.status));
    };
    xhr.onerror = () => reject(new APIError(t("网络错误，上传失败"), 0));
    xhr.onabort = () => reject(new DOMException("已取消", "AbortError"));
    const abort = () => xhr.abort();
    signal?.addEventListener("abort", abort, { once: true });
    xhr.onloadend = () => signal?.removeEventListener("abort", abort);
    xhr.send(file);
  });
}

export interface StreamHandlers {
  /// sources：企业知识问答在开始生成时先给出来源（答案写完前就能打开原文）
  onLookup?: (step:"tables"|"analytics"|"document"|"search"|"correct")=>void;
  onPhase?: (phase:"generating", sources?: unknown[])=>void;
  onMeta?: (metadata:unknown)=>void;
  onDelta?: (text: string) => void;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/// NDJSON 流：每行 {"delta"} / {"progress":[已完成,总数]}，最后一行 {"done":true,"text"} 或 {"error"}
export async function ndjson(path: string, body: unknown, h: StreamHandlers): Promise<string> {
  // accept：App 里的内置网页按这个让 App 流式转发（web/embed/apiBridge.ts）
  const headers = new Headers({ "content-type": "application/json", accept: "application/x-ndjson" });
  auth.headers(headers);
  const res = await fetch(`/api${path}`, { method: "POST", headers, body: JSON.stringify(body), signal: h.signal });
  if (res.status === 401) unauthorized.dispatchEvent(new Event("401"));
  if (!res.ok || !res.body) {
    return responseError(res);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let e: { lookup?:string; phase?:string; sources?:unknown[]; meta?:unknown; delta?: string; progress?: [number, number]; done?: boolean; text?: string; error?: string };
      try { e = JSON.parse(line); } catch { continue; }
      if (typeof e.delta === "string") h.onDelta?.(e.delta);
      else if (e.lookup==="tables"||e.lookup==="analytics"||e.lookup==="document"||e.lookup==="search"||e.lookup==="correct")h.onLookup?.(e.lookup);
      else if (e.phase==="generating") h.onPhase?.(e.phase, Array.isArray(e.sources) ? e.sources : undefined);
      else if (e.meta) h.onMeta?.(e.meta);
      else if (e.progress) h.onProgress?.(e.progress[0], e.progress[1]);
      else if (e.error) throw new APIError(e.error, 502);
      else if (e.done) return e.text ?? "";
    }
  }
  throw new APIError(t("和服务器的连接中断了"), 0);
}

export type ConversationSummary = Conversation & { preview: string; providerSetup?: boolean; run: RunRecord | null };

export interface Me {
  runtime?: import("../../src/platform/contract").Runtime;
  capabilities?: import("../../src/platform/contract").Capabilities;
  serverAdmin?:boolean; demoOrg?:string; personalStorage?:string; userId: string; sessionId: string; email: string | null; name: string | null; pushConfigured?: boolean }
export interface Session { expires?: number; id: string; platform: string; name: string; created: number; lastSeen: number; timeZone: string | null; tools: string[]; current: boolean }
export interface ConfigState { community?: import("../../src/org/model").CommunityState; deployment?: {locked:string[];freeSearch:boolean;canTest:boolean;canEdit?:boolean;summary?:Record<string,{name:string;kind?:string}>}; localAI?: import("../../src/localModels").LocalAI; managedPersonal?: boolean; internalAI?: string[]; localCatalog?: import("../../src/localModels").LocalCatalog; blocked?: string[]; orgImportable?: string[]; config: UserConfig; rev: number; secretKeys: string[]; org?: ConfigOrgInfo | null }

/// origin：服务器认的对外地址（私有化部署的 PUBLIC_URL）
type Health = { ssoLabel?:string; demoSSO?: boolean; ok: boolean; login: "oidc" | "token"; origin?: string };
/// 登录页、地址检查都要读，一个页面只请求一次
let health: Promise<Health> | undefined;

export const API = {
  health: () => health ??= fetch("/api/health").then((r) => r.json() as Promise<Health>).catch((e) => { health = undefined; throw e; }),
  me: () => api<Me>("GET", "/me"),
  createTestToken: (name: string, hours: number) =>
    api<{token:string;session:Session}>("POST", "/test-tokens", {name,hours}),
  sessions: () => api<Session[]>("GET", "/sessions"),
  revokeSession: (id: string) => api("DELETE", `/sessions/${id}`),
  config: () => api<ConfigState>("GET", "/config"),
  configOps: (ops: unknown[], secrets?: Record<string, string>, baseRev?: number) => api<ConfigState>("POST", "/config/ops", { ops, secrets, baseRev }),
  conversations: () => api<ConversationSummary[]>("GET", "/conversations"),
  conversationsPage: (limit: number, cursor?: string | null) =>
    api<{ conversations: ConversationSummary[]; next: string | null }>("GET", `/conversations?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`),
  conversation: (id: string) => api<{ conversation: Conversation; messages: ChatMessage[]; run: RunRecord | null }>("GET", `/conversations/${id}`),
  /// 最近的一页消息（before：从这条消息往前）；more 表示更早还有
  conversationPage: (id: string, limit: number, before?: string) =>
    api<{ conversation: Conversation; messages: ChatMessage[]; run: RunRecord | null; more?: boolean }>("GET", `/conversations/${id}?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ""}`),
  createConversation: (id: string, title?: string) => api<Conversation>("POST", "/conversations", { id, title }),
  rename: (id: string, title: string) => api("PATCH", `/conversations/${id}`, { title }),
  remove: (id: string, task?: { taskId: string; taskRevision: string; taskAction: "pause" | "keep" }) =>
    api("DELETE", `/conversations/${id}${task ? "?" + new URLSearchParams(task) : ""}`),
  searchConversations: async (query: string, trashed: boolean, signal: AbortSignal, before?: number) => {
    type Hit = { id: string; snippet: string };
    const page = await api<Hit[] | { hits: Hit[]; next?: number }>("POST", "/conversation-search", { query, trashed, before, paged: true }, { signal });
    return Array.isArray(page) ? { hits: page, next: undefined } : page;
  },
  /// 回收站：自动清理的笔记助理对话（列表里看不见，内容都在）
  trashedConversations: () => api<{ days: number; conversations: ConversationSummary[] }>("GET", "/conversations?trashed=1"),
  restore: (id: string) => api("PATCH", `/conversations/${id}`, { trashed: false }),
  send: async (id: string, message: ChatMessage, localEvidence?: string, recovered?: (messages: ChatMessage[], run: RunRecord | null) => void, retry = false, waitForTurn?: () => Promise<void>, fresh = false): Promise<Receipt> => {
    const owner = auth.userId, library = auth.localLibraryId;
    const checkOwner = () => {
      if (auth.changed() || owner !== auth.userId || library !== auth.localLibraryId) throw new APIError(t("请重新登录"), 401);
    };
    let busy = false;
    const lookup = async (): Promise<Receipt | undefined> => {
      checkOwner();
      const snapshot = await timedRequest(5000, (signal) =>
        api<{ messages: ChatMessage[]; run: RunRecord | null }>("GET", `/conversations/${id}`, undefined, { signal, cache: "no-store" }));
      checkOwner();
      busy = !!snapshot.run;
      const start = snapshot.messages.findIndex((m) => m.role === "user" && m.id === message.id);
      if (start >= 0) {
        recovered?.(snapshot.messages.slice(start), snapshot.run);
        return { ok: true, ...(snapshot.run ? { run: snapshot.run } : {}) };
      }
      if (snapshot.run?.queued?.some((m) => m.id === message.id)) return { ok: true, queued: true, run: snapshot.run };
    };
    // 手动重试时原消息可能已完成，先查回执，避免重新同步或被新的文件版本挡住。
    if (retry) {
      try {
        const receipt = await lookup();
        if (receipt) return receipt;
      } catch (e) {
        if (!(e instanceof APIError && e.status === 404) && !temporaryFailure(e)) throw e;
      }
      checkOwner();
    }
    if (auth.localLibrary) {
      const isFresh = fresh || freshConversations.has(id);
      const folder = message.context?.folder ?? (isFresh ? undefined : (await API.conversation(id).catch(() => null))?.conversation.subject);
      checkOwner();
      if (folder && (message.context?.folder || "kind" in folder && folder.kind === "folder")) {
        const data = await api<{text:string}>("GET", "/notes/_folder?id=" + encodeURIComponent(folder.id));
        message.context = {...message.context, note:null, folder:{id:folder.id,path:folder.path}, local:true};
        localEvidence = data.text;
      }
    }
    const path = `/conversations/${id}/send`;
    const body = { message, localEvidence, localLibraryId: library };
    // 同步有自己的超时和版本校验，不能占用 POST 的 20 秒，也不能把同步错误报成回执丢失。
    let headers: HeadersInit | undefined;
    if (auth.syncedLibrary) {
      const { prepareCommand } = await import("./personalSync");
      checkOwner();
      headers = (await prepareCommand(path, { body: JSON.stringify(body) })).headers;
    }
    // 忙碌是暂时状态。仍用原始消息 ID、附件和版本，不能把文件冲突也当作排队。
    const post = () => {
      checkOwner();
      return timedRequest(20_000, (signal) => api<{ ok: true; queued?: boolean; duplicate?: boolean; run?: RunRecord }>("POST", path, body, { headers, signal }));
    };
    for (;;) {
      while (busy && waitForTurn) {
        await waitForTurn();
        const receipt = await lookup();
        if (receipt) return receipt;
      }
      try {
        const receipt = await deliver(id, message.id, post, lookup);
        freshConversations.delete(id);
        return receipt;
      } catch (e) {
        if (waitForTurn && e instanceof APIError && e.status === 409 && e.code === "conversation_busy") {
          busy = true;
          continue;
        }
        if (e instanceof UnconfirmedDelivery) throw new APIError(t("网络中断，暂时无法确认是否已发送。请先查看对话记录，避免重复提交。"), 0);
        throw e;
      }
    }
  },
  cancel: (id: string) => api("POST", `/conversations/${id}/cancel`),
  /// 上一次任务出错结束后，从最后一条用户消息重新开始
  // 带上这个浏览器的个人库身份（和发送时一样），重跑的任务才能往本机知识库里写
  retry: (id: string) => api<{ ok: true; run?: RunRecord }>("POST", `/conversations/${id}/retry`, { localLibraryId: auth.localLibraryId }),
  toolResult: (id: string, callId: string, text: string, isError: boolean, requestId?: string) =>
    api("POST", `/conversations/${id}/tool-results`, { callId, text, isError, requestId }),
  approve: (id: string, callId: string, approved: boolean, requestId?: string) => api("POST", `/conversations/${id}/approvals`, { callId, approved, requestId }),

  upload: async (file: Blob, filename: string): Promise<string> => {
    const name = encodeURIComponent(filename.replace(/[\/\\]/g, "_").slice(0, 120) || "file");
    const r = await api<{ key: string }>("PUT", `/blobs/att/${name}`, file, { headers: { "content-type": file.type || "application/octet-stream" } });
    return r.key;
  },
  /// 上传附件原文件，服务器解析后返回 Attachment（处理扫描件可能要几十秒）
  attach: (file: Blob, filename: string, signal?: AbortSignal, progress?: (percent: number) => void): Promise<AttachmentT> => {
    const name = encodeURIComponent(filename.replace(/[\/\\]/g, "_").slice(0, 200) || "file");
    return upload<AttachmentT>(`/attachments?filename=${name}`, file,
      (loaded, total) => { if (total) progress?.(Math.round(loaded * 100 / total)); }, signal);
  },
  /// 语音识别：服务器用当前的语音识别服务和热词
  /// 听写停止后整理整段文字（去口头语、改识别错误、标点、分段）
  tidyDictation: (text: string) => api<{ text: string }>("POST", "/speech/tidy", { text }),
  addSpeechFix: (wrong: string, right: string) => api<{ speechFixes: { wrong: string; right: string }[] }>("POST", "/memory/speech-fixes", { wrong, right }),
  transcribe: (audio: Blob, context?: string) => {
    const clean = context?.trim().slice(-120).trim();
    return api<{ text: string }>("POST", "/speech/transcribe", audio, {
      headers: { "content-type": audio.type || "audio/wav", ...(clean ? { "x-speech-context": encodeURIComponent(clean) } : {}) },
    });
  },
  /// 翻译（流式）：document 为 true 时按段落分块并报告进度
  translate: (body: { text: string; target: string; document?: boolean }, h: StreamHandlers) => ndjson("/translate", body, h),
  /// 笔记 AI 编辑（流式）：from/to 是选区（UTF-16 偏移），返回新的全文
  /// 下载 R2 里的文件（需要令牌，所以不能直接用 <a href>）
  blob: async (key: string): Promise<Blob> => {
    const h = new Headers();
    auth.headers(h);
    const res = await fetch(`/api/blobs/${key.split("/").map(encodeURIComponent).join("/")}`, { headers: h });
    if (!res.ok) throw new APIError(t("下载失败（{status}）", { status: res.status }), res.status);
    return await res.blob();
  },

  tasks: () => api<ScheduledTask[]>("GET", "/tasks"),
  task: (id: string) => api<ScheduledTask>("GET", `/tasks/${id}`),
  createTask: (t: { title: string; prompt: string; schedule: Schedule; timeZone?: string | null; notify: boolean; enabled: boolean }) => api<ScheduledTask>("POST", "/tasks", t),
  updateTask: (id: string, t: { base?: Partial<ScheduledTask> } & Partial<Pick<ScheduledTask, "title" | "prompt" | "schedule" | "timeZone" | "notify" | "enabled">>) => api<ScheduledTask>("PATCH", `/tasks/${id}`, t),
  deleteTask: (task: ScheduledTask) => api("DELETE", `/tasks/${task.id}?revision=${task.revision ?? 0}`),
  runTask: (id: string) => api("POST", `/tasks/${id}/run`),

  runs: (limit = 50) => api<RunLog[]>("GET", `/runs?limit=${limit}`),
  clientTiming: (b: { convId: string; platform: string; ackMs: number | null; firstTextMs: number | null }) => api("POST", "/runs/client-timing", b),
  run: (id: string) => api<RunLog>("GET", `/runs/${id}`),
  stats: (days = 7) => api<Stats>("GET", `/stats?days=${days}`),
  sandboxStats: (days = 7) => api<SandboxStats>("GET", `/sandbox-stats?days=${days}`),
  apiSummary: (days: number) => api<{ since: number; items: ApiServiceStats[] }>("GET", `/api-calls/summary?days=${days}&period=1`),
  apiCalls: (q: { since?: number; model?: string | null; note?: string | null; kind?: string; service?: string; errors?: boolean; limit?: number } = {}) => {
    const p = new URLSearchParams();
    if (q.kind) p.set("kind", q.kind);
    if (q.service) p.set("service", q.service);
    if (q.since) p.set("since", String(q.since));
    for (const field of ["model", "note"] as const) {
      const value = q[field];
      if (value === null) p.set(field + "Null", "1");
      else if (value !== undefined) p.set(field, value);
    }
    if (q.errors) p.set("errors", "1");
    p.set("limit", String(q.limit ?? 100));
    return api<ApiCall[]>("GET", `/api-calls?${p}`);
  },
};

import type { ApiCall, ApiServiceStats, SandboxStats, Attachment as AttachmentT } from "../../src/protocol";
export type { ApiCall, ApiServiceStats, SandboxStats };

export interface StatsDay {
  date: string; runs: number; ok: number; errors: number; inputTokens: number; outputTokens: number;
  cacheReadTokens: number; avgFirstTokenMs: number; avgDurationMs: number;
}
export interface Stats {
  days: StatsDay[];
  totals: {
    runs: number; ok: number; errors: number; inputTokens: number; outputTokens: number; cacheReadTokens: number;
    cacheHitRate: number; cacheReported?: boolean; avgFirstTokenMs: number; avgDurationMs: number; toolCalls: number; toolErrors: number;
  };
  topTools: { name: string; count: number; errors: number; avgMs: number }[];
}

/// 能直接在新标签页里显示、自己不会运行脚本的类型；其他的（SVG、HTML、XML 等）按下载处理，
/// 因为 blob 地址和应用同源，服务器给原文件加的 sandbox 在这里不起作用
const PASSIVE = /^(image\/(png|jpe?g|gif|webp|avif|bmp)|application\/pdf|audio\/|video\/|text\/plain)/i;
const BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp",
  pdf: "application/pdf", txt: "text/plain", log: "text/plain", csv: "text/plain", md: "text/plain",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
};

/// 新标签页里能直接看的文件（图片、PDF、音视频、纯文本）打开预览，其他的下载。
/// 服务器没给类型（或给的是 octet-stream）时按扩展名判断；纯文本按 UTF-8 显示
export function previewType(blobType: string, filename: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? "";
  const type = blobType && blobType !== "application/octet-stream" ? blobType : BY_EXT[ext] ?? "";
  if (!PASSIVE.test(type)) return null;
  return /^text\/plain/i.test(type) && !/charset=/i.test(type) ? "text/plain; charset=utf-8" : type;
}

export function openAppTab(url: string) {
  if (shell?.platform === "android") {
    location.assign(url);
    return;
  }
  if (!window.open(url, "_blank")) location.assign(url);
}

export function openBlob(blob: Blob, filename: string) {
  const type = previewType(blob.type, filename);
  if (!type || shell?.platform === "android") return saveBlob(new Blob([blob], { type: type ?? "application/octet-stream" }), filename);
  const url = URL.createObjectURL(blob.type === type ? blob : new Blob([blob], { type }));
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  const w = window.open(url, "_blank");
  if (w) {
    try { w.opener = null; } catch { /* cross-process opener already cleared */ }
  } else {
    saveBlob(blob, filename);
  }
}

/// 浏览器里下载一个 Blob
export function saveBlob(blob: Blob, filename: string) {
  const triggerBrowser = () => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
  void shellSaveBlob(blob, filename).then((saved) => { if (!saved) triggerBrowser(); }).catch(() => triggerBrowser());
}

/// 浏览器里下载已有的 blob: 地址（Android 壳中转给 shellSaveBlob）
export function saveBlobUrl(url: string, filename: string) {
  const triggerBrowser = () => {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  if (typeof window !== "undefined" && window.ardelvaShell?.platform === "android" && url.startsWith("blob:")) {
    void fetch(url)
      .then((r) => r.blob())
      .then((blob) => shellSaveBlob(blob, filename))
      .then((saved) => { if (!saved) triggerBrowser(); })
      .catch(() => triggerBrowser());
    return;
  }
  triggerBrowser();
}

export function newID(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID().toUpperCase();
  // 部分手机内置浏览器只提供 getRandomValues。
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (v, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + v.toString(16).padStart(2, "0")).join("").toUpperCase();
}
