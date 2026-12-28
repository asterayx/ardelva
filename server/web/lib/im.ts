// 团队 IM 前端 API 与 Zustand 状态库（SSOT：以服务端 seq 与响应为准）
import { create } from "zustand";
import { APIError, api, auth } from "./api";
import { useHuddleStore } from "./huddle";
import {
  actorTypeOf,
  type ImActorType,
  type ImAdminChannelSummary,
  type ImAttachment,
  type ImBotRunStatus,
  type ImChannelListResponse,
  type ImChannelStateResponse,
  type ImChannelSummary,
  type ImMember,
  type ImMessage,
  type ImReaction,
  type ImWsEvent,
} from "../../src/im/types";

export type {
  ImActorType,
  ImAdminChannelSummary,
  ImAttachment,
  ImBotRunStatus,
  ImChannelListResponse,
  ImChannelStateResponse,
  ImChannelSummary,
  ImMember,
  ImMessage,
  ImReaction,
  ImWsEvent,
};

export interface ImBotStreamPreview {
  runId: string;
  botActorId: string;
  botName: string;
  botType: ImActorType;
  text: string;
  status: ImBotRunStatus;
}

const base = (orgId: string, path = "") => `/o/${encodeURIComponent(orgId)}/im${path}`;

export const ImAPI = {
  channels: (orgId: string, signal?: AbortSignal) =>
    api<ImChannelListResponse>("GET", base(orgId, "/channels"), undefined, { signal }),
  createDm: (orgId: string, peerUserId: string) =>
    api<{ channel: ImChannelSummary; existed: boolean }>("POST", base(orgId, "/channels"), { kind: "dm", peerUserId }),
  createActorDm: (orgId: string, peerActorId: string) =>
    api<{ channel: ImChannelSummary; existed: boolean }>("POST", base(orgId, "/channels"), { kind: "dm", peerActorId }),
  createGroup: (orgId: string, name: string, memberIds: string[], actorIds?: string[]) =>
    api<{ channel: ImChannelSummary; existed: boolean }>(
      "POST",
      base(orgId, "/channels"),
      { kind: "group", name, memberIds, ...(actorIds?.length ? { actorIds } : {}) },
    ),
  openDept: (orgId: string, deptId: string) =>
    api<{ channel: ImChannelSummary; existed: boolean }>("POST", base(orgId, "/channels"), { kind: "dept", deptId }),

  state: (orgId: string, chId: string, limit = 50, signal?: AbortSignal) =>
    api<ImChannelStateResponse>("GET", base(orgId, `/channels/${encodeURIComponent(chId)}/state?limit=${limit}`), undefined, { signal }),
  messages: (orgId: string, chId: string, params: { sinceSeq?: number; beforeSeq?: number; limit?: number; mutatedAfterSeq?: number; mutationLimit?: number }) => {
    const q = new URLSearchParams();
    if (params.sinceSeq !== undefined) q.set("sinceSeq", String(params.sinceSeq));
    if (params.beforeSeq !== undefined) q.set("beforeSeq", String(params.beforeSeq));
    if (params.limit !== undefined) q.set("limit", String(params.limit));
    if (params.mutatedAfterSeq !== undefined) q.set("mutatedAfterSeq", String(params.mutatedAfterSeq));
    if (params.mutationLimit !== undefined) q.set("mutationLimit", String(params.mutationLimit));
    return api<{
      messages: ImMessage[];
      mutatedMessages?: ImMessage[];
      hasMore: boolean;
      hasMoreMutations?: boolean;
      lastSeq: number;
      lastMutationSeq?: number;
    }>(
      "GET", base(orgId, `/channels/${encodeURIComponent(chId)}/messages?${q}`)
    );
  },
  send: (orgId: string, chId: string, body: { content: string; clientMsgId: string; replyToId?: string | null; mentions?: string[]; attachmentIds?: string[]; syncGap?: boolean; clientContiguousSeq?: number }) =>
    api<{ message: ImMessage }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/messages`), body),
  edit: (orgId: string, chId: string, msgId: string, content: string) =>
    api<{ message: ImMessage }>("PATCH", base(orgId, `/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(msgId)}`), { content }),
  recall: (orgId: string, chId: string, msgId: string) =>
    api<{ ok: boolean; recalledAt: number; mutationSeq?: number }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(msgId)}/recall`), {}),
  react: (orgId: string, chId: string, msgId: string, emoji: string) =>
    api<{ reactions: ImReaction[]; mutationSeq?: number }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(msgId)}/reactions`), { emoji }),
  markRead: (orgId: string, chId: string, seq?: number) =>
    api<{ ok: boolean; readSeq: number }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/read`), seq !== undefined ? { seq } : {}),
  search: (orgId: string, chId: string, q: string) =>
    api<{ messages: ImMessage[] }>("GET", base(orgId, `/channels/${encodeURIComponent(chId)}/search?q=${encodeURIComponent(q)}`)),
  addMembers: (orgId: string, chId: string, userIds: string[], showHistory = true, actorIds?: string[]) =>
    api<{ ok: boolean; added: string[] }>(
      "POST",
      base(orgId, `/channels/${encodeURIComponent(chId)}/members`),
      { userIds, showHistory, ...(actorIds?.length ? { actorIds } : {}) },
    ),
  removeMember: (orgId: string, chId: string, actorId: string) =>
    api<{ ok: boolean }>("DELETE", base(orgId, `/channels/${encodeURIComponent(chId)}/members/${encodeURIComponent(actorId)}`)),
  updateSettings: (orgId: string, chId: string, patch: { name?: string; announcement?: string; pinned?: boolean; muted?: boolean; allowBotRelay?: boolean; archived?: boolean }) =>
    api<{ channel: ImChannelSummary }>("PATCH", base(orgId, `/channels/${encodeURIComponent(chId)}/settings`), patch),
  abortBotRun: (orgId: string, chId: string) =>
    api<{ ok: boolean; aborted: number }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/bot-runs/abort`), {}),
  uploadFile: async (orgId: string, chId: string, file: File): Promise<ImAttachment> => {
    const form = new FormData();
    form.append("file", file);
    const headers = new Headers();
    auth.headers(headers);
    const r = await fetch(`/api${base(orgId, `/channels/${encodeURIComponent(chId)}/files`)}`, {
      method: "POST",
      body: form,
      credentials: "same-origin",
      headers,
    });
    const j = await r.json().catch(() => ({})) as { file?: ImAttachment; error?: string };
    if (!r.ok || !j.file) throw new Error(j.error || `上传失败 (${r.status})`);
    return j.file;
  },
  fileUrl: (orgId: string, chId: string, fileId: string, inline = false) =>
    `/api${base(orgId, `/channels/${encodeURIComponent(chId)}/files/${encodeURIComponent(fileId)}`)}${inline ? "?inline=1" : ""}`,

  adminChannels: (orgId: string, signal?: AbortSignal) =>
    api<{ channels: ImAdminChannelSummary[] }>("GET", base(orgId, "/admin/channels"), undefined, { signal }),
  adminArchive: (orgId: string, chId: string) =>
    api<{ ok: boolean; archivedAt: number }>("POST", base(orgId, `/admin/channels/${encodeURIComponent(chId)}/archive`), {}),
};

function sortChannels(list: ImChannelSummary[]): ImChannelSummary[] {
  return [...list].sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) || (b.lastMsgAt - a.lastMsgAt) || a.name.localeCompare(b.name)
  );
}

function calcUnread(list: ImChannelSummary[]): number {
  return list.reduce((sum, c) => sum + (c.muted ? 0 : c.unreadCount), 0);
}

export function preferMessage(prev: ImMessage | undefined, next: ImMessage): ImMessage {
  if (!prev) return next;
  // P1-02 / R3-P1-02：以服务端撤回状态与单调 mutationSeq 裁决编辑/撤回/表情反应的新旧版本，杜绝乱序快照回滚
  if (prev.recalledAt && !next.recalledAt) return prev;
  if (next.recalledAt && !prev.recalledAt) return next;
  const prevMut = prev.mutationSeq ?? 0;
  const nextMut = next.mutationSeq ?? 0;
  if (prevMut > nextMut) return prev;
  if (nextMut > prevMut) return next;
  if ((prev.editedAt ?? 0) > (next.editedAt ?? 0)) return prev;
  return next;
}

export function mergeMessages(existing: ImMessage[], incoming: ImMessage[]): ImMessage[] {
  const byId = new Map<string, ImMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) {
    if (m.clientMsgId) {
      // P1-02：按 (senderId, clientMsgId) 联合去重，绝不跨发送者误删他人消息
      for (const [k, v] of byId) {
        if (v.senderId === m.senderId && v.clientMsgId === m.clientMsgId && k !== m.id) byId.delete(k);
      }
    }
    byId.set(m.id, preferMessage(byId.get(m.id), m));
  }
  return [...byId.values()].sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
}

function omitKey<T>(rec: Record<string, T>, key: string): Record<string, T> {
  if (!(key in rec)) return rec;
  const next = { ...rec };
  delete next[key];
  return next;
}

function omitKeys<T>(rec: Record<string, T>, keys: Iterable<string>): Record<string, T> {
  let changed = false;
  let next: Record<string, T> | null = null;
  for (const k of keys) {
    if (k in rec) {
      if (!next) next = { ...rec };
      delete next[k];
      changed = true;
    }
  }
  return changed && next ? next : rec;
}

function computeContiguousSeq(msgs: ImMessage[], baseContig: number): number {
  let contig = Math.max(0, baseContig);
  for (const m of msgs) {
    if (m.seq <= contig) continue;
    if (m.seq === contig + 1) contig = m.seq;
    else break;
  }
  return contig;
}

export interface ImChannelAuthMeta {
  visibleFromSeq: number;
  membershipJoinedAt: number;
  memberEpoch: number;
}

/** R9-P2-01：标识已被更新请求或新授权代次取代的过期请求异常，页面 .catch() 据此跳过误报错误 */
export class StaleChannelRequestError extends Error {
  readonly stale = true;
  constructor(message = "stale channel request") {
    super(message);
    this.name = "StaleChannelRequestError";
  }
}

/** R9-P1-02：在当前缓存与跨组织已知授权元数据之间选取较新的成员授权，避免跨任期误合并不同任期的 visibleFromSeq */
function resolvePrevAuthMeta(current: ImChannelAuthMeta, known: ImChannelAuthMeta | undefined): ImChannelAuthMeta {
  if (!known) return current;
  const curHas = current.memberEpoch > 0 || current.membershipJoinedAt > 0 || current.visibleFromSeq > 0;
  if (!curHas) return known;
  if (current.memberEpoch > 0 && known.memberEpoch > 0 && current.memberEpoch !== known.memberEpoch) {
    return current.memberEpoch > known.memberEpoch ? current : known;
  }
  if (current.membershipJoinedAt > 0 && known.membershipJoinedAt > 0 && current.membershipJoinedAt !== known.membershipJoinedAt) {
    return current.membershipJoinedAt > known.membershipJoinedAt ? current : known;
  }
  return {
    visibleFromSeq: Math.max(current.visibleFromSeq, known.visibleFromSeq),
    membershipJoinedAt: Math.max(current.membershipJoinedAt, known.membershipJoinedAt),
    memberEpoch: Math.max(current.memberEpoch, known.memberEpoch),
  };
}

/** R9-P1-02：先比较 memberEpoch 与 membershipJoinedAt 判定任期先后；新授权允许合法放宽 visibleFromSeq（如 showHistory=true 设为 0），仅在同一授权内拒绝水位回退 */
function compareChannelAuth(prev: ImChannelAuthMeta, srv: ImChannelAuthMeta): "stale" | "upgraded" | "same" {
  if (prev.memberEpoch > 0 && srv.memberEpoch > 0) {
    if (srv.memberEpoch < prev.memberEpoch) return "stale";
    if (srv.memberEpoch > prev.memberEpoch) return "upgraded";
  }
  if (prev.membershipJoinedAt > 0 && srv.membershipJoinedAt > 0) {
    if (srv.membershipJoinedAt < prev.membershipJoinedAt) return "stale";
    if (srv.membershipJoinedAt > prev.membershipJoinedAt) return "upgraded";
  }
  if (prev.visibleFromSeq > 0 && srv.visibleFromSeq < prev.visibleFromSeq) return "stale";
  if (srv.visibleFromSeq > prev.visibleFromSeq) return "upgraded";
  return "same";
}

/** R6-P1-03 / R7-P1-04：按 (userId, orgId, channelId) 持久化草稿以支持多组织 A→B→A 切换恢复，并携带成员授权元数据用于跨组织切回校验 */
export interface ImChannelComposerDraft {
  draft: string;
  replyTo: ImMessage | null;
  editing: ImMessage | null;
  pendingFiles: ImAttachment[];
  pickedMentions: string[];
  pendingClientMsgId: string | null;
  pendingPayloadKey: string | null;
  version: number;
  membershipJoinedAt?: number;
  memberEpoch?: number;
  visibleFromSeq?: number;
}

const channelDraftMap = new Map<string, ImChannelComposerDraft>();
const draftKeyPrefix = (userId: string | null | undefined, orgId: string, channelId: string) =>
  `${userId || "anon"}:${orgId}:${channelId}`;

export const imDrafts = {
  keyFor(userId: string | null | undefined, orgId: string, channelId: string): string {
    return draftKeyPrefix(userId, orgId, channelId);
  },
  get(key: string): ImChannelComposerDraft | undefined {
    return channelDraftMap.get(key);
  },
  set(key: string, value: ImChannelComposerDraft): void {
    channelDraftMap.set(key, value);
  },
  delete(key: string): void {
    channelDraftMap.delete(key);
  },
  hasChannel(orgId: string, channelId: string): boolean {
    const suffix = `:${orgId}:${channelId}`;
    for (const k of channelDraftMap.keys()) {
      if (k.endsWith(suffix)) return true;
    }
    return false;
  },
  /** R7-P1-04：按服务端权威成员授权边界核验草稿，授权变化或引用/编辑消息越界时立即清除并返回 true */
  validateAuth(orgId: string, channelId: string, authMeta: ImChannelAuthMeta): boolean {
    const suffix = `:${orgId}:${channelId}`;
    let invalidated = false;
    for (const [k, d] of [...channelDraftMap.entries()]) {
      if (!k.endsWith(suffix)) continue;
      const joinedMismatch = authMeta.membershipJoinedAt > 0
        && d.membershipJoinedAt !== undefined
        && d.membershipJoinedAt > 0
        && d.membershipJoinedAt !== authMeta.membershipJoinedAt;
      const epochMismatch = authMeta.memberEpoch > 0
        && d.memberEpoch !== undefined
        && d.memberEpoch > 0
        && d.memberEpoch !== authMeta.memberEpoch;
      const visibleAdvanced = authMeta.visibleFromSeq > 0
        && (d.visibleFromSeq === undefined || d.visibleFromSeq < authMeta.visibleFromSeq);
      const replyOutOfRange = authMeta.visibleFromSeq > 0
        && d.replyTo !== null
        && d.replyTo.seq < authMeta.visibleFromSeq;
      const editOutOfRange = authMeta.visibleFromSeq > 0
        && d.editing !== null
        && d.editing.seq < authMeta.visibleFromSeq;
      if (joinedMismatch || epochMismatch || visibleAdvanced || replyOutOfRange || editOutOfRange) {
        channelDraftMap.delete(k);
        invalidated = true;
      }
    }
    return invalidated;
  },
  clearChannel(orgId: string, channelId: string): void {
    const suffix = `:${orgId}:${channelId}`;
    for (const k of [...channelDraftMap.keys()]) {
      if (k.endsWith(suffix)) channelDraftMap.delete(k);
    }
  },
  clearOrg(orgId: string): void {
    const needle = `:${orgId}:`;
    for (const k of [...channelDraftMap.keys()]) {
      if (k.includes(needle)) channelDraftMap.delete(k);
    }
  },
  clearOtherUsers(userId: string | null | undefined): void {
    const keepPrefix = `${userId || "anon"}:`;
    for (const k of [...channelDraftMap.keys()]) {
      if (!k.startsWith(keepPrefix)) channelDraftMap.delete(k);
    }
  },
  clearAll(): void {
    channelDraftMap.clear();
  },
};

/** R6-P1-01 / R7-P1-03：同一频道并发增量补拉去重表（按 orgId/orgEpoch/channelId/channelEpoch/authEpoch 隔离） */
const syncInFlight = new Map<string, Promise<void>>();
/** R7-P1-03：openChannel 单调请求号与最近提交号，防止并发反序回包或迟到 403/404 回退/误杀新授权 */
let nextOpenReqSeq = 0;
const committedOpenSeq = new Map<string, number>();
/** R7-P2-01：loadChannels 单调请求号，防止旧列表覆盖新列表 */
let nextChannelsReqSeq = 0;
let committedChannelsSeq = 0;
let lastDraftUserId: string | null = null;

interface ImState {
  orgId: string | null;
  orgEpoch: number;
  connection: "offline" | "connecting" | "online";
  channels: ImChannelSummary[];
  channelsLoaded: boolean;
  onlineUserIds: string[];
  totalUnread: number;
  activeChannelId: string | null;
  messages: Record<string, ImMessage[]>;
  members: Record<string, ImMember[]>;
  hasMore: Record<string, boolean>;
  /** R4-P1-02：独立维护已加载的连续历史最小 seq，严禁被稀疏历史变更（mutatedMessages）拉低导致上拉跳页 */
  oldestLoadedSeq: Record<string, number>;
  contiguousSeq: Record<string, number>;
  syncGap: Record<string, boolean>;
  lastMutationSeq: Record<string, number>;
  /** R6-P1-01：断线重连后非活跃已缓存频道标记为待追平，重新打开时自动补齐新消息与历史变更 */
  needsSync: Record<string, boolean>;
  /** R8-P1-01：频道脏版本计数，补拉期间若新出现缺口/脏标记则递增，防止旧补拉结束时误清 syncGap */
  dirtyVersion: Record<string, number>;
  /** R6-P1-02：服务端返回的当前成员可见历史水位与成员授权代次，用于离线移群后隐藏历史重入时淘汰越界缓存 */
  visibleFromSeq: Record<string, number>;
  membershipJoinedAt: Record<string, number>;
  memberEpoch: Record<string, number>;
  channelEpoch: Record<string, number>;
  /** R7-P2-01：频道本地活跃/更新版本号，防止在途旧列表误删期间新建/重入的频道与草稿 */
  channelTouchVersion: Record<string, number>;
  /** R6-P1-03：跨组织切换保留的真实成员授权代次（仅在频道移除/403/隐藏历史重入/组织撤权时递增，不随普通 A→B→A 切换变动） */
  channelAuthEpoch: Record<string, number>;
  /** R7-P1-04：跨组织切换保留的频道已知成员授权元数据，用于在切回组织后即刻识别隐藏历史重入并淘汰旧草稿 */
  knownAuthMeta: Record<string, ImChannelAuthMeta>;
  /** R7-P1-01：已确认无权访问/被移出的频道状态，避免重复触发淘汰与无限重拉 */
  accessDenied: Record<string, { status: number; message: string }>;
  botStreams: Record<string, ImBotStreamPreview | null>;

  setOrg(orgId: string | null): void;
  setConnection(c: "offline" | "connecting" | "online"): void;
  setActiveChannel(chId: string | null): void;
  markAllCachedDirty(orgId: string): void;
  evictChannel(orgId: string, chId: string, opts?: { deniedStatus?: number; deniedMessage?: string }): void;
  loadChannels(orgId: string): Promise<void>;
  openChannel(orgId: string, chId: string): Promise<ImChannelStateResponse>;
  loadMore(orgId: string, chId: string): Promise<void>;
  syncMissed(orgId: string, chId: string, opts?: { skipStateRefresh?: boolean }): Promise<void>;
  upsertChannel(ch: ImChannelSummary): void;
  applyEvent(orgId: string, ev: ImWsEvent): void;
  reset(): void;
}

export const useImStore = create<ImState>((set, get) => ({
  orgId: null,
  orgEpoch: 0,
  connection: "offline",
  channels: [],
  channelsLoaded: false,
  onlineUserIds: [],
  totalUnread: 0,
  activeChannelId: null,
  messages: {},
  members: {},
  hasMore: {},
  oldestLoadedSeq: {},
  contiguousSeq: {},
  syncGap: {},
  lastMutationSeq: {},
  needsSync: {},
  dirtyVersion: {},
  visibleFromSeq: {},
  membershipJoinedAt: {},
  memberEpoch: {},
  channelEpoch: {},
  channelTouchVersion: {},
  channelAuthEpoch: {},
  knownAuthMeta: {},
  accessDenied: {},
  botStreams: {},

  setOrg(orgId) {
    if (get().orgId === orgId) return;
    let userSwitched = false;
    if (auth.userId) {
      if (lastDraftUserId && lastDraftUserId !== auth.userId) userSwitched = true;
      lastDraftUserId = auth.userId;
      imDrafts.clearOtherUsers(auth.userId);
    }
    committedOpenSeq.clear();
    committedChannelsSeq = 0;
    set(s => ({
      orgId,
      orgEpoch: s.orgEpoch + 1,
      channels: [],
      channelsLoaded: false,
      onlineUserIds: [],
      totalUnread: 0,
      activeChannelId: null,
      messages: {},
      members: {},
      hasMore: {},
      oldestLoadedSeq: {},
      contiguousSeq: {},
      syncGap: {},
      lastMutationSeq: {},
      needsSync: {},
      dirtyVersion: {},
      visibleFromSeq: {},
      membershipJoinedAt: {},
      memberEpoch: {},
      channelEpoch: {},
      channelTouchVersion: {},
      ...(userSwitched ? { channelAuthEpoch: {}, knownAuthMeta: {} } : {}),
      accessDenied: {},
      botStreams: {},
    }));
  },

  setConnection(connection) { set({ connection }); },
  setActiveChannel(activeChannelId) { set({ activeChannelId }); },

  markAllCachedDirty(orgId) {
    if (get().orgId !== orgId) return;
    set(s => {
      const ids = Object.keys(s.messages).filter(id => (s.messages[id]?.length ?? 0) > 0);
      if (!ids.length) return s;
      const next = { ...s.needsSync };
      const nextDirty = { ...s.dirtyVersion };
      for (const id of ids) {
        next[id] = true;
        nextDirty[id] = (nextDirty[id] ?? 0) + 1;
      }
      return { needsSync: next, dirtyVersion: nextDirty };
    });
  },

  evictChannel(orgId, chId, opts) {
    if (get().orgId !== orgId) return;
    const authKey = `${orgId}:${chId}`;
    const hasDraft = imDrafts.hasChannel(orgId, chId);
    const cur = get();
    const hasCachedState = cur.channels.some(c => c.id === chId)
      || chId in cur.messages
      || chId in cur.members
      || chId in cur.visibleFromSeq
      || chId in cur.membershipJoinedAt
      || chId in cur.memberEpoch
      || chId in cur.lastMutationSeq
      || chId in cur.botStreams
      || hasDraft;
    const prevDenied = cur.accessDenied[chId];
    const nextDenied = opts?.deniedStatus !== undefined
      ? { status: opts.deniedStatus, message: opts.deniedMessage ?? prevDenied?.message ?? "" }
      : prevDenied;
    // R7-P1-01：同一授权失效且已无任何缓存/草稿时不再重复递增 channelEpoch/channelAuthEpoch
    if (!hasCachedState && prevDenied && opts?.deniedStatus !== undefined) {
      set(s => ({
        activeChannelId: s.activeChannelId === chId ? null : s.activeChannelId,
        accessDenied: nextDenied ? { ...s.accessDenied, [chId]: nextDenied } : s.accessDenied,
      }));
      return;
    }
    useHuddleStore.getState().setChannelMeeting(chId, null);
    imDrafts.clearChannel(orgId, chId);
    committedOpenSeq.delete(authKey);
    set(s => {
      const next = s.channels.filter(c => c.id !== chId);
      return {
        channels: next,
        totalUnread: calcUnread(next),
        activeChannelId: s.activeChannelId === chId ? null : s.activeChannelId,
        messages: omitKey(s.messages, chId),
        members: omitKey(s.members, chId),
        hasMore: omitKey(s.hasMore, chId),
        oldestLoadedSeq: omitKey(s.oldestLoadedSeq, chId),
        contiguousSeq: omitKey(s.contiguousSeq, chId),
        syncGap: omitKey(s.syncGap, chId),
        lastMutationSeq: omitKey(s.lastMutationSeq, chId),
        needsSync: omitKey(s.needsSync, chId),
        dirtyVersion: omitKey(s.dirtyVersion, chId),
        visibleFromSeq: omitKey(s.visibleFromSeq, chId),
        membershipJoinedAt: omitKey(s.membershipJoinedAt, chId),
        memberEpoch: omitKey(s.memberEpoch, chId),
        channelEpoch: { ...s.channelEpoch, [chId]: (s.channelEpoch[chId] ?? 0) + 1 },
        channelTouchVersion: { ...s.channelTouchVersion, [chId]: (s.channelTouchVersion[chId] ?? 0) + 1 },
        channelAuthEpoch: { ...s.channelAuthEpoch, [authKey]: (s.channelAuthEpoch[authKey] ?? 0) + 1 },
        knownAuthMeta: omitKey(s.knownAuthMeta, authKey),
        ...(nextDenied ? { accessDenied: { ...s.accessDenied, [chId]: nextDenied } } : {}),
        botStreams: omitKey(s.botStreams, chId),
      };
    });
  },

  async loadChannels(orgId) {
    const reqOrgEpoch = get().orgEpoch;
    const myReqSeq = ++nextChannelsReqSeq;
    const snapBefore = get();
    const epochSnapshot = { ...snapBefore.channelEpoch };
    const touchSnapshot = { ...snapBefore.channelTouchVersion };
    const ringingVersionSnapshot = useHuddleStore.getState().ringingVersion;
    // R7-P2-01：仅以请求发起时刻已存在的频道作为移除候选集合，避免旧列表回包误删期间新建/重入频道及其草稿
    const startCandidateIds = new Set<string>([
      ...snapBefore.channels.map(c => c.id),
      ...Object.keys(snapBefore.messages),
      ...Object.keys(snapBefore.members),
    ]);
    const res = await ImAPI.channels(orgId);
    const cur = get();
    if (cur.orgId !== orgId || cur.orgEpoch !== reqOrgEpoch || myReqSeq < committedChannelsSeq) return;
    committedChannelsSeq = myReqSeq;
    const authoritativeIds = new Set(res.channels.map(c => c.id));
    // R6-P1-02 / R7-P2-01：仅淘汰请求发起前已存在、在途期间未被新建/更新且权威列表中已消失的频道
    const removedIds: string[] = [];
    for (const id of startCandidateIds) {
      if (
        !authoritativeIds.has(id)
        && (cur.channelEpoch[id] ?? 0) === (epochSnapshot[id] ?? 0)
        && (cur.channelTouchVersion[id] ?? 0) === (touchSnapshot[id] ?? 0)
      ) {
        removedIds.push(id);
      }
    }
    const removedSet = new Set(removedIds);
    // R9-P2-02 / R10-P2-02：合并权威列表与本地在途更新/重入频道：
    // 1) 若某频道在途期间代次发生变化（例如被移除后又同 ID 重入），忽略旧列表项，并保留 cur.channels 中新授权后的频道项；
    // 2) 若某频道在途期间被本地更新（新消息、撤回、编辑、已读等导致 channelTouchVersion 变化），
    //    在 local.lastSeq >= c.lastSeq 时保留更新的摘要/撤回预览与更高 readSeq，避免旧列表恢复被撤回预览或回退 readSeq；
    // 3) 即使未被 touched，readSeq 亦单调不回退。
    const curById = new Map(cur.channels.map(c => [c.id, c]));
    const mergedById = new Map<string, ImChannelSummary>();
    const acceptedFromServer: ImChannelSummary[] = [];
    for (const c of res.channels) {
      if ((cur.channelEpoch[c.id] ?? 0) !== (epochSnapshot[c.id] ?? 0)) continue;
      acceptedFromServer.push(c);
      const local = curById.get(c.id);
      const touchedDuringReq = (cur.channelTouchVersion[c.id] ?? 0) !== (touchSnapshot[c.id] ?? 0);
      if (local && touchedDuringReq && local.lastSeq >= c.lastSeq) {
        const readSeq = Math.max(local.readSeq, c.readSeq);
        const useServerRead = c.readSeq > local.readSeq && local.lastSeq === c.lastSeq;
        mergedById.set(c.id, {
          ...local,
          readSeq,
          unreadCount: useServerRead ? c.unreadCount : local.unreadCount,
          mentionCount: useServerRead ? c.mentionCount : local.mentionCount,
        });
      } else if (local && local.readSeq > c.readSeq && local.lastSeq >= c.lastSeq) {
        mergedById.set(c.id, {
          ...c,
          readSeq: local.readSeq,
          unreadCount: local.unreadCount,
          mentionCount: local.mentionCount,
        });
      } else {
        mergedById.set(c.id, c);
      }
    }
    for (const local of cur.channels) {
      if (removedSet.has(local.id) || mergedById.has(local.id)) continue;
      // 在途期间新建、同 ID 重入（epoch 变更后经 upsertChannel/openChannel 写回）或更新的频道必须保留
      const epochChanged = (cur.channelEpoch[local.id] ?? 0) !== (epochSnapshot[local.id] ?? 0);
      const touchChanged = (cur.channelTouchVersion[local.id] ?? 0) !== (touchSnapshot[local.id] ?? 0);
      if (!startCandidateIds.has(local.id) || epochChanged || touchChanged) {
        mergedById.set(local.id, local);
      }
    }
    const channels = sortChannels([...mergedById.values()]);
    for (const id of removedIds) {
      useHuddleStore.getState().setChannelMeeting(id, null);
      imDrafts.clearChannel(orgId, id);
      committedOpenSeq.delete(`${orgId}:${id}`);
    }
    set(s => {
      const nextChEpoch = removedIds.length ? { ...s.channelEpoch } : s.channelEpoch;
      const nextTouch = removedIds.length ? { ...s.channelTouchVersion } : s.channelTouchVersion;
      const nextAuthEpoch = removedIds.length ? { ...s.channelAuthEpoch } : s.channelAuthEpoch;
      const nextKnownAuth = removedIds.length ? { ...s.knownAuthMeta } : s.knownAuthMeta;
      let nextDenied = s.accessDenied;
      for (const c of acceptedFromServer) {
        if (c.id in nextDenied) nextDenied = omitKey(nextDenied, c.id);
      }
      if (removedIds.length) {
        nextDenied = { ...nextDenied };
        for (const id of removedIds) {
          nextChEpoch[id] = (nextChEpoch[id] ?? 0) + 1;
          nextTouch[id] = (nextTouch[id] ?? 0) + 1;
          const authKey = `${orgId}:${id}`;
          nextAuthEpoch[authKey] = (nextAuthEpoch[authKey] ?? 0) + 1;
          delete nextKnownAuth[authKey];
          nextDenied[id] = { status: 403, message: "" };
        }
      }
      // R6-P1-01：若权威列表中已缓存频道的 lastSeq 超前本地连续水位，标记待追平
      const nextNeedsSync = removedIds.length ? omitKeys(s.needsSync, removedIds) : { ...s.needsSync };
      const nextDirty = removedIds.length ? omitKeys(s.dirtyVersion, removedIds) : { ...s.dirtyVersion };
      for (const c of channels) {
        const cachedMsgs = s.messages[c.id];
        if (cachedMsgs?.length && c.lastSeq > (s.contiguousSeq[c.id] ?? 0)) {
          nextNeedsSync[c.id] = true;
          nextDirty[c.id] = (nextDirty[c.id] ?? 0) + 1;
        }
      }
      const activeRemoved = s.activeChannelId !== null && removedSet.has(s.activeChannelId);
      return {
        channels,
        channelsLoaded: true,
        onlineUserIds: res.onlineUserIds,
        totalUnread: calcUnread(channels),
        activeChannelId: activeRemoved ? null : s.activeChannelId,
        messages: removedIds.length ? omitKeys(s.messages, removedIds) : s.messages,
        members: removedIds.length ? omitKeys(s.members, removedIds) : s.members,
        hasMore: removedIds.length ? omitKeys(s.hasMore, removedIds) : s.hasMore,
        oldestLoadedSeq: removedIds.length ? omitKeys(s.oldestLoadedSeq, removedIds) : s.oldestLoadedSeq,
        contiguousSeq: removedIds.length ? omitKeys(s.contiguousSeq, removedIds) : s.contiguousSeq,
        syncGap: removedIds.length ? omitKeys(s.syncGap, removedIds) : s.syncGap,
        lastMutationSeq: removedIds.length ? omitKeys(s.lastMutationSeq, removedIds) : s.lastMutationSeq,
        needsSync: nextNeedsSync,
        dirtyVersion: nextDirty,
        visibleFromSeq: removedIds.length ? omitKeys(s.visibleFromSeq, removedIds) : s.visibleFromSeq,
        membershipJoinedAt: removedIds.length ? omitKeys(s.membershipJoinedAt, removedIds) : s.membershipJoinedAt,
        memberEpoch: removedIds.length ? omitKeys(s.memberEpoch, removedIds) : s.memberEpoch,
        channelEpoch: nextChEpoch,
        channelTouchVersion: nextTouch,
        channelAuthEpoch: nextAuthEpoch,
        knownAuthMeta: nextKnownAuth,
        accessDenied: nextDenied,
        botStreams: removedIds.length ? omitKeys(s.botStreams, removedIds) : s.botStreams,
      };
    });
    if (res.ringing) {
      const validRinging = res.ringing.filter(r => (cur.channelEpoch[r.channelId] ?? 0) === (epochSnapshot[r.channelId] ?? 0));
      useHuddleStore.getState().setIncomingCalls(validRinging, { expectedVersion: ringingVersionSnapshot });
    }
  },

  async openChannel(orgId, chId) {
    const authKey = `${orgId}:${chId}`;
    const reqOrgEpoch = get().orgEpoch;
    const epoch = get().channelEpoch[chId] ?? 0;
    const reqAuthEpoch = get().channelAuthEpoch[authKey] ?? 0;
    const myOpenSeq = ++nextOpenReqSeq;
    const isFresh = () => {
      const s = get();
      return s.orgId === orgId
        && s.orgEpoch === reqOrgEpoch
        && (s.channelEpoch[chId] ?? 0) === epoch
        && (s.channelAuthEpoch[authKey] ?? 0) === reqAuthEpoch
        && (committedOpenSeq.get(authKey) ?? 0) < myOpenSeq;
    };
    set(s => ({
      activeChannelId: chId,
      channelTouchVersion: { ...s.channelTouchVersion, [chId]: (s.channelTouchVersion[chId] ?? 0) + 1 },
    }));
    let res: ImChannelStateResponse;
    try {
      res = await ImAPI.state(orgId, chId, 50);
    } catch (e) {
      // R9-P2-01：若该请求已被更新的成功请求或新授权代次取代，抛 StaleChannelRequestError 防止迟到旧 403/404 污染页面错误状态
      if (!isFresh()) throw new StaleChannelRequestError();
      if (e instanceof APIError && (e.status === 403 || e.status === 404)) {
        get().evictChannel(orgId, chId, { deniedStatus: e.status, deniedMessage: e.message });
      }
      throw e;
    }
    if (!isFresh()) return res;
    let shouldAutoCatchup = false;
    let staleRejected = false;
    const serverVisibleFrom = res.visibleFromSeq ?? 0;
    const serverJoinedAt = res.membershipJoinedAt ?? 0;
    const serverMemberEpoch = res.memberEpoch ?? 0;
    const serverAuthMeta: ImChannelAuthMeta = {
      visibleFromSeq: serverVisibleFrom,
      membershipJoinedAt: serverJoinedAt,
      memberEpoch: serverMemberEpoch,
    };
    set(s => {
      // R7-P1-03 / R9-P1-02：先比较成员任期与加入时间，新授权合法允许放宽可见历史（如 showHistory=true 将 visibleFromSeq 设为 0），仅在同一任期内拒绝回退
      const prevAuth = resolvePrevAuthMeta(
        {
          visibleFromSeq: s.visibleFromSeq[chId] ?? 0,
          membershipJoinedAt: s.membershipJoinedAt[chId] ?? 0,
          memberEpoch: s.memberEpoch[chId] ?? 0,
        },
        s.knownAuthMeta[authKey],
      );
      const authCmp = compareChannelAuth(prevAuth, serverAuthMeta);
      if (authCmp === "stale") {
        staleRejected = true;
        return s;
      }

      const prevMsgs = s.messages[chId] ?? [];
      const membershipChanged = authCmp === "upgraded";
      // R7-P1-04：无论 prevMsgs 是否因切组织被清空，均按服务端权威成员边界校验草稿
      const draftInvalidated = membershipChanged
        ? (imDrafts.clearChannel(orgId, chId), true)
        : imDrafts.validateAuth(orgId, chId, serverAuthMeta);

      const nextChannels = sortChannels([
        ...s.channels.filter(c => c.id !== res.channel.id),
        res.channel,
      ]);
      const nextStream = res.activeBotRun
        ? {
            runId: res.activeBotRun.runId,
            botActorId: res.activeBotRun.botActorId,
            botName: res.activeBotRun.botName,
            botType: actorTypeOf(res.activeBotRun.botActorId),
            text: s.botStreams[chId]?.runId === res.activeBotRun.runId ? (s.botStreams[chId]?.text ?? "") : "",
            status: res.activeBotRun.status,
          }
        : null;

      const firstSnapSeq = res.messages[0]?.seq ?? 0;
      const latestLoaded = res.messages[res.messages.length - 1]?.seq ?? res.channel.lastSeq;
      // R7-P1-02：若频道从未通过 /state 建立过可信变更水位（prevMutSeq === undefined，仅靠 WS message_new 积累过缓存），
      // 无法证明历史缓存完整或反映撤回/编辑，先丢弃 <= latestLoaded 的不可信旧缓存再以权威 /state 重建（仅保留在途新到 WS 消息）
      const prevMutSeq = membershipChanged ? undefined : s.lastMutationSeq[chId];
      const hasHydratedState = !membershipChanged && prevMutSeq !== undefined;
      const existing = membershipChanged
        ? []
        : hasHydratedState
          ? (serverVisibleFrom > 0 ? prevMsgs.filter(m => m.seq >= serverVisibleFrom) : prevMsgs)
          : prevMsgs.filter(m => m.seq > latestLoaded && (serverVisibleFrom <= 0 || m.seq >= serverVisibleFrom));
      const prevContig = hasHydratedState ? (s.contiguousSeq[chId] ?? 0) : 0;
      // P1-01 / R6-P1-01：若本地已有经权威水化过的更早缓存，检测中间消息断层、历史变更水位落后或断线待同步标记
      const hasMiddleGap = hasHydratedState && existing.length > 0 && prevContig > 0 && firstSnapSeq > prevContig + 1;
      const serverMutSeq = res.lastMutationSeq ?? 0;
      const hasMissedMutations = hasHydratedState && existing.length > 0 && serverMutSeq > prevMutSeq;
      const hasPendingDirty = hasHydratedState && existing.length > 0 && !!s.needsSync[chId];

      const merged = mergeMessages(existing, res.messages);
      const baseContig = hasMiddleGap ? prevContig : Math.max(prevContig, latestLoaded);
      const nextContig = computeContiguousSeq(merged, baseContig);
      const latestMergedSeq = merged.length ? merged[merged.length - 1].seq : 0;
      const hasTailGap = latestMergedSeq > nextContig;
      shouldAutoCatchup = hasMiddleGap || hasMissedMutations || hasPendingDirty || hasTailGap;

      const prevOldest = hasHydratedState ? (s.oldestLoadedSeq[chId] ?? 0) : 0;
      const nextOldest = firstSnapSeq > 0
        ? (prevOldest > 0 && !hasMiddleGap ? Math.min(prevOldest, firstSnapSeq) : firstSnapSeq)
        : prevOldest;
      // R3-P1-02 / R6-P1-01 / R7-P1-02：已水化旧缓存保留旧 mutation 水位交由 syncMissed 追平；首次/重入重建直接使用服务端权威水位
      const nextMutSeq = !hasHydratedState
        ? serverMutSeq
        : (existing.length === 0 ? Math.max(prevMutSeq, serverMutSeq) : prevMutSeq);
      const bumpAuthEpoch = membershipChanged || draftInvalidated;
      return {
        channels: nextChannels,
        totalUnread: calcUnread(nextChannels),
        messages: { ...s.messages, [chId]: merged },
        members: { ...s.members, [chId]: res.members },
        hasMore: { ...s.hasMore, [chId]: res.hasMore },
        oldestLoadedSeq: { ...s.oldestLoadedSeq, [chId]: nextOldest },
        contiguousSeq: { ...s.contiguousSeq, [chId]: nextContig },
        syncGap: { ...s.syncGap, [chId]: shouldAutoCatchup },
        lastMutationSeq: { ...s.lastMutationSeq, [chId]: nextMutSeq },
        needsSync: { ...s.needsSync, [chId]: shouldAutoCatchup },
        visibleFromSeq: { ...s.visibleFromSeq, [chId]: Math.max(serverVisibleFrom, 0) },
        membershipJoinedAt: serverJoinedAt > 0 ? { ...s.membershipJoinedAt, [chId]: serverJoinedAt } : s.membershipJoinedAt,
        memberEpoch: serverMemberEpoch > 0 ? { ...s.memberEpoch, [chId]: serverMemberEpoch } : s.memberEpoch,
        channelTouchVersion: { ...s.channelTouchVersion, [chId]: (s.channelTouchVersion[chId] ?? 0) + 1 },
        knownAuthMeta: {
          ...s.knownAuthMeta,
          [authKey]: {
            visibleFromSeq: Math.max(serverVisibleFrom, 0),
            membershipJoinedAt: serverJoinedAt || prevAuth.membershipJoinedAt,
            memberEpoch: serverMemberEpoch || prevAuth.memberEpoch,
          },
        },
        accessDenied: omitKey(s.accessDenied, chId),
        ...(bumpAuthEpoch
          ? { channelAuthEpoch: { ...s.channelAuthEpoch, [authKey]: (s.channelAuthEpoch[authKey] ?? 0) + 1 } }
          : {}),
        botStreams: { ...s.botStreams, [chId]: nextStream },
      };
    });
    if (staleRejected) return res;
    committedOpenSeq.set(authKey, myOpenSeq);
    useHuddleStore.getState().setChannelMeeting(chId, res.activeMeeting ?? null);
    // R6-P1-01：非活跃已缓存频道重新打开存在缺口/历史变更/断线脏标记时，自动启动去重增量补拉并在追平前保持 syncGap 保护已读水位
    if (shouldAutoCatchup) {
      await get().syncMissed(orgId, chId, { skipStateRefresh: true });
    }
    return res;
  },

  async loadMore(orgId, chId) {
    const authKey = `${orgId}:${chId}`;
    const reqOrgEpoch = get().orgEpoch;
    const epoch = get().channelEpoch[chId] ?? 0;
    const reqAuthEpoch = get().channelAuthEpoch[authKey] ?? 0;
    const isFresh = () => {
      const s = get();
      return s.orgId === orgId
        && s.orgEpoch === reqOrgEpoch
        && (s.channelEpoch[chId] ?? 0) === epoch
        && (s.channelAuthEpoch[authKey] ?? 0) === reqAuthEpoch;
    };
    const cur = get().messages[chId] ?? [];
    // R4-P1-02：优先按独立维护的连续历史最小游标 oldestLoadedSeq 翻页，避免稀疏变更消息把 beforeSeq 拉到极小值跳过中间历史
    const cursorSeq = get().oldestLoadedSeq[chId] || cur[0]?.seq || 0;
    if (!cursorSeq) return;
    let res: Awaited<ReturnType<typeof ImAPI.messages>>;
    try {
      res = await ImAPI.messages(orgId, chId, { beforeSeq: cursorSeq, limit: 50 });
    } catch (e) {
      // R10-P2-03：旧分页请求若已被新代次/新授权取代，静默丢弃异常避免未处理 rejection；当前代次 403/404 则正常淘汰频道
      if (!isFresh()) return;
      if (e instanceof APIError && (e.status === 403 || e.status === 404)) {
        get().evictChannel(orgId, chId, { deniedStatus: e.status, deniedMessage: e.message });
        return;
      }
      throw e;
    }
    if (!isFresh()) return;
    const visFrom = get().visibleFromSeq[chId] ?? 0;
    const batch = visFrom > 0 ? res.messages.filter(m => m.seq >= visFrom) : res.messages;
    const batchFirstSeq = batch[0]?.seq ?? 0;
    set(s => ({
      messages: { ...s.messages, [chId]: mergeMessages(batch, s.messages[chId] ?? []) },
      hasMore: { ...s.hasMore, [chId]: res.hasMore },
      oldestLoadedSeq: batchFirstSeq > 0
        ? { ...s.oldestLoadedSeq, [chId]: s.oldestLoadedSeq[chId] ? Math.min(s.oldestLoadedSeq[chId], batchFirstSeq) : batchFirstSeq }
        : s.oldestLoadedSeq,
    }));
  },

  async syncMissed(orgId, chId, opts) {
    const authKey = `${orgId}:${chId}`;
    const reqOrgEpoch = get().orgEpoch;
    const epoch = get().channelEpoch[chId] ?? 0;
    const reqAuthEpoch = get().channelAuthEpoch[authKey] ?? 0;
    const isFresh = () => {
      const s = get();
      return s.orgId === orgId
        && s.orgEpoch === reqOrgEpoch
        && (s.channelEpoch[chId] ?? 0) === epoch
        && (s.channelAuthEpoch[authKey] ?? 0) === reqAuthEpoch;
    };
    const cur = get().messages[chId] ?? [];
    const isHydrated = get().lastMutationSeq[chId] !== undefined;
    const startSeq = isHydrated ? (get().contiguousSeq[chId] ?? cur[cur.length - 1]?.seq ?? 0) : 0;
    if (!startSeq) {
      await get().openChannel(orgId, chId);
      return;
    }
    // R6-P1-01 / R7-P1-03：同一频道并发补拉严格去重，按 (orgId, orgEpoch, chId, channelEpoch, authEpoch) 复用在途 Promise
    const dedupKey = `${orgId}:${reqOrgEpoch}:${chId}:${epoch}:${reqAuthEpoch}`;
    const inFlight = syncInFlight.get(dedupKey);
    if (inFlight) return inFlight;

    const run = (async () => {
      // P1-01 / R3-P1-02 / R4-P1-02 / R6-P1-01 / R8-P1-01：
      // 1) 从连续水位逐页拉取新消息（每页 100 条，单批最多 100 页 = 10,000 条）
      // 2) 独立按服务端单调 mutation_seq 分页拉取全部历史编辑/撤回/表情回应变更（不修改 oldestLoadedSeq）
      // 3) 每轮结束前复核期间是否出现新缺口（WS 乱序或突变接口提前带回更高 seq），若有则自动续拉并在真正连续前绝不清除 syncGap
      let cursor = startSeq;
      try {
        for (let pass = 0; pass < 5; pass++) {
          const passDirtyVer = get().dirtyVersion[chId] ?? 0;
          const passStartCursor = cursor;
          let exhausted = false;
          for (let page = 0; page < 100; page++) {
            const res = await ImAPI.messages(orgId, chId, { sinceSeq: cursor, limit: 100 });
            if (!isFresh()) return;
            const visFrom = get().visibleFromSeq[chId] ?? 0;
            const batch = visFrom > 0 ? res.messages.filter(m => m.seq >= visFrom) : res.messages;
            if (batch.length) {
              cursor = batch[batch.length - 1].seq;
              set(s => {
                const merged = mergeMessages(s.messages[chId] ?? [], batch);
                const nextContig = computeContiguousSeq(merged, Math.max(s.contiguousSeq[chId] ?? 0, cursor));
                return {
                  messages: { ...s.messages, [chId]: merged },
                  contiguousSeq: { ...s.contiguousSeq, [chId]: nextContig },
                };
              });
            }
            if (!res.hasMore) {
              exhausted = true;
              break;
            }
          }

          let mutCursor = get().lastMutationSeq[chId] ?? 0;
          let mutExhausted = false;
          for (let page = 0; page < 100; page++) {
            const res = await ImAPI.messages(orgId, chId, { mutatedAfterSeq: mutCursor, mutationLimit: 100 });
            if (!isFresh()) return;
            const visFrom = get().visibleFromSeq[chId] ?? 0;
            const rawMutated = res.mutatedMessages ?? [];
            const mutated = visFrom > 0 ? rawMutated.filter(m => m.seq >= visFrom) : rawMutated;
            if (rawMutated.length) {
              const batchMaxMut = rawMutated.reduce((mx, m) => Math.max(mx, m.mutationSeq ?? 0), mutCursor);
              mutCursor = batchMaxMut;
              set(s => {
                const merged = mutated.length ? mergeMessages(s.messages[chId] ?? [], mutated) : (s.messages[chId] ?? []);
                const nextContig = computeContiguousSeq(merged, Math.max(s.contiguousSeq[chId] ?? 0, cursor));
                const latestSeq = merged.length ? merged[merged.length - 1].seq : 0;
                const introducedGap = latestSeq > nextContig;
                return {
                  messages: mutated.length ? { ...s.messages, [chId]: merged } : s.messages,
                  contiguousSeq: { ...s.contiguousSeq, [chId]: nextContig },
                  lastMutationSeq: { ...s.lastMutationSeq, [chId]: Math.max(s.lastMutationSeq[chId] ?? 0, mutCursor) },
                  ...(introducedGap
                    ? {
                        syncGap: { ...s.syncGap, [chId]: true },
                        needsSync: { ...s.needsSync, [chId]: true },
                      }
                    : {}),
                };
              });
            }
            if (!res.hasMoreMutations) {
              mutExhausted = true;
              const serverMut = res.lastMutationSeq ?? mutCursor;
              if (serverMut > mutCursor) {
                mutCursor = serverMut;
                set(s => ({
                  lastMutationSeq: { ...s.lastMutationSeq, [chId]: Math.max(s.lastMutationSeq[chId] ?? 0, mutCursor) },
                }));
              }
              break;
            }
          }

          if (!isFresh()) return;
          if (!exhausted || !mutExhausted) {
            set(s => {
              const curMsgs = s.messages[chId] ?? [];
              const nextContig = computeContiguousSeq(curMsgs, Math.max(s.contiguousSeq[chId] ?? 0, cursor));
              return {
                contiguousSeq: { ...s.contiguousSeq, [chId]: nextContig },
                syncGap: { ...s.syncGap, [chId]: true },
                needsSync: { ...s.needsSync, [chId]: true },
              };
            });
            // R4-P1-02：超过 100 页积压时自动续拉，避免用户停留在不完整历史
            setTimeout(() => {
              if (isFresh()) void get().syncMissed(orgId, chId);
            }, 100);
            return;
          }

          // R8-P1-01：复核本轮请求期间是否出现新缺口（WS 乱序消息或突变接口带回更高 seq）或新脏标记
          const afterPass = get();
          const curMsgs = afterPass.messages[chId] ?? [];
          const nextContig = computeContiguousSeq(curMsgs, Math.max(afterPass.contiguousSeq[chId] ?? 0, cursor));
          const latestMsgSeq = curMsgs.length ? curMsgs[curMsgs.length - 1].seq : 0;
          const hasTailGap = latestMsgSeq > nextContig;
          const dirtyBumped = (afterPass.dirtyVersion[chId] ?? 0) !== passDirtyVer;
          if (hasTailGap || dirtyBumped) {
            set(s => ({
              contiguousSeq: { ...s.contiguousSeq, [chId]: nextContig },
              syncGap: { ...s.syncGap, [chId]: true },
              needsSync: { ...s.needsSync, [chId]: true },
            }));
            const canRetryPass = pass < 4 && (pass === 0 || dirtyBumped || cursor > passStartCursor);
            cursor = nextContig;
            if (canRetryPass) continue;
            // 若远端仍未返回缺失消息，保持 syncGap=true & contiguousSeq 不变，绝不越过缺口放行已读
            return;
          }

          set(s => ({
            contiguousSeq: { ...s.contiguousSeq, [chId]: nextContig },
            syncGap: { ...s.syncGap, [chId]: false },
            needsSync: { ...s.needsSync, [chId]: false },
          }));
          break;
        }

        if (opts?.skipStateRefresh) return;
        // 追平后刷新频道元信息与最近 50 条状态，但保留缺口保护与可见历史水位校验
        const snap = await ImAPI.state(orgId, chId, 50).catch((e) => {
          if (e instanceof APIError && (e.status === 403 || e.status === 404) && isFresh()) {
            get().evictChannel(orgId, chId, { deniedStatus: e.status, deniedMessage: e.message });
          }
          return null;
        });
        if (!snap || !isFresh()) return;
        const srvVisible = snap.visibleFromSeq ?? 0;
        const srvJoined = snap.membershipJoinedAt ?? 0;
        const srvMemberEpoch = snap.memberEpoch ?? 0;
        const srvAuthMeta: ImChannelAuthMeta = {
          visibleFromSeq: srvVisible,
          membershipJoinedAt: srvJoined,
          memberEpoch: srvMemberEpoch,
        };
        set(s => {
          // R9-P1-02：与 openChannel 统一使用 resolvePrevAuthMeta + compareChannelAuth，允许新授权合法放宽 visibleFromSeq
          const prevAuth = resolvePrevAuthMeta(
            {
              visibleFromSeq: s.visibleFromSeq[chId] ?? 0,
              membershipJoinedAt: s.membershipJoinedAt[chId] ?? 0,
              memberEpoch: s.memberEpoch[chId] ?? 0,
            },
            s.knownAuthMeta[authKey],
          );
          const authCmp = compareChannelAuth(prevAuth, srvAuthMeta);
          if (authCmp === "stale") return s;

          const changed = authCmp === "upgraded";
          const draftInvalidated = changed
            ? (imDrafts.clearChannel(orgId, chId), true)
            : imDrafts.validateAuth(orgId, chId, srvAuthMeta);
          const baseMsgs = changed ? [] : (srvVisible > 0 ? (s.messages[chId] ?? []).filter(m => m.seq >= srvVisible) : (s.messages[chId] ?? []));
          const prevContig = changed ? 0 : Math.max(s.contiguousSeq[chId] ?? 0, cursor);
          const firstSnapSeq = snap.messages[0]?.seq ?? 0;
          const snapLast = snap.messages[snap.messages.length - 1]?.seq ?? prevContig;
          const hasMiddleGap = prevContig > 0 && firstSnapSeq > prevContig + 1;
          const merged = mergeMessages(baseMsgs, snap.messages);
          const nextContig = computeContiguousSeq(merged, hasMiddleGap ? prevContig : Math.max(prevContig, snapLast));
          const hasGap = hasMiddleGap || (merged.length > 0 && merged[merged.length - 1].seq > nextContig);
          const nextChannels = sortChannels([...s.channels.filter(c => c.id !== snap.channel.id), snap.channel]);
          const bumpAuth = changed || draftInvalidated;
          const shouldUpdateHasMore = changed || (firstSnapSeq > 0 && (s.oldestLoadedSeq[chId] ?? 0) === firstSnapSeq);
          return {
            channels: nextChannels,
            totalUnread: calcUnread(nextChannels),
            messages: { ...s.messages, [chId]: merged },
            members: { ...s.members, [chId]: snap.members },
            ...(shouldUpdateHasMore ? { hasMore: { ...s.hasMore, [chId]: snap.hasMore } } : {}),
            contiguousSeq: { ...s.contiguousSeq, [chId]: nextContig },
            syncGap: { ...s.syncGap, [chId]: hasGap },
            needsSync: { ...s.needsSync, [chId]: hasGap },
            visibleFromSeq: { ...s.visibleFromSeq, [chId]: Math.max(srvVisible, 0) },
            membershipJoinedAt: srvJoined > 0 ? { ...s.membershipJoinedAt, [chId]: srvJoined } : s.membershipJoinedAt,
            memberEpoch: srvMemberEpoch > 0 ? { ...s.memberEpoch, [chId]: srvMemberEpoch } : s.memberEpoch,
            channelTouchVersion: { ...s.channelTouchVersion, [chId]: (s.channelTouchVersion[chId] ?? 0) + 1 },
            knownAuthMeta: {
              ...s.knownAuthMeta,
              [authKey]: {
                visibleFromSeq: Math.max(srvVisible, 0),
                membershipJoinedAt: srvJoined || prevAuth.membershipJoinedAt,
                memberEpoch: srvMemberEpoch || prevAuth.memberEpoch,
              },
            },
            ...(changed
              ? {
                  oldestLoadedSeq: { ...s.oldestLoadedSeq, [chId]: firstSnapSeq },
                  lastMutationSeq: { ...s.lastMutationSeq, [chId]: snap.lastMutationSeq ?? 0 },
                }
              : {}),
            ...(bumpAuth
              ? { channelAuthEpoch: { ...s.channelAuthEpoch, [authKey]: (s.channelAuthEpoch[authKey] ?? 0) + 1 } }
              : {}),
          };
        });
      } catch (e) {
        if (e instanceof APIError && (e.status === 403 || e.status === 404) && isFresh()) {
          get().evictChannel(orgId, chId, { deniedStatus: e.status, deniedMessage: e.message });
        }
        throw e;
      }
    })();

    syncInFlight.set(dedupKey, run);
    try {
      await run;
    } finally {
      if (syncInFlight.get(dedupKey) === run) syncInFlight.delete(dedupKey);
    }
  },

  upsertChannel(ch) {
    set(s => {
      const next = sortChannels([...s.channels.filter(c => c.id !== ch.id), ch]);
      return {
        channels: next,
        totalUnread: calcUnread(next),
        channelTouchVersion: { ...s.channelTouchVersion, [ch.id]: (s.channelTouchVersion[ch.id] ?? 0) + 1 },
        accessDenied: omitKey(s.accessDenied, ch.id),
      };
    });
  },

  applyEvent(orgId, ev) {
    if (get().orgId !== orgId) return;
    switch (ev.type) {
      case "hello_ack":
        set({ onlineUserIds: ev.onlineUserIds });
        break;
      case "presence":
        set(s => {
          const next = new Set(s.onlineUserIds);
          if (ev.online) next.add(ev.userId);
          else next.delete(ev.userId);
          return { onlineUserIds: [...next] };
        });
        break;
      case "channel_upsert":
        get().upsertChannel(ev.channel);
        break;
      case "channel_removed":
        // P1-01 / P1-06 / P2-02 / R6-P1-02 / R7-P1-01：移出或归档移除会话时清理本地缓存与草稿、标记无权并递增代次，使在途请求自动作废
        get().evictChannel(orgId, ev.channelId, { deniedStatus: 403, deniedMessage: "" });
        break;
      case "message_new":
        set(s => {
          const visFrom = s.visibleFromSeq[ev.channelId] ?? 0;
          if (visFrom > 0 && ev.message.seq < visFrom) return s;
          const curStream = s.botStreams[ev.channelId];
          const clearStream = curStream && curStream.botActorId === ev.message.senderId;
          const merged = mergeMessages(s.messages[ev.channelId] ?? [], [ev.message]);
          // R9-P2-03：首次权威快照完成前（lastMutationSeq 未建立），绝不凭首条 WS 消息推进 contiguousSeq，避免越过缺失消息提前标已读
          const isHydrated = s.lastMutationSeq[ev.channelId] !== undefined;
          const prevContig = s.contiguousSeq[ev.channelId];
          const hasGap = isHydrated && prevContig !== undefined && prevContig > 0 && ev.message.seq > prevContig + 1;
          const nextContig = isHydrated
            ? (prevContig === undefined ? ev.message.seq : computeContiguousSeq(merged, prevContig))
            : undefined;
          const stillHasGap = isHydrated && (hasGap || (merged.length > 0 && nextContig !== undefined && merged[merged.length - 1].seq > nextContig));
          // R9-P2-02：同步更新频道摘要 lastSeq，配合 channelTouchVersion 防止在途旧列表把最新摘要回退到旧序号
          let nextChannels = s.channels;
          const chIdx = s.channels.findIndex(c => c.id === ev.channelId);
          if (chIdx >= 0 && ev.message.seq > s.channels[chIdx].lastSeq) {
            const updatedCh: ImChannelSummary = {
              ...s.channels[chIdx],
              lastSeq: ev.message.seq,
              lastMsgAt: Math.max(s.channels[chIdx].lastMsgAt, ev.message.createdAt),
            };
            nextChannels = sortChannels([...s.channels.slice(0, chIdx), updatedCh, ...s.channels.slice(chIdx + 1)]);
          }
          return {
            ...(nextChannels !== s.channels ? { channels: nextChannels } : {}),
            messages: {
              ...s.messages,
              [ev.channelId]: merged,
            },
            ...(nextContig !== undefined ? { contiguousSeq: { ...s.contiguousSeq, [ev.channelId]: nextContig } } : {}),
            syncGap: { ...s.syncGap, [ev.channelId]: s.syncGap[ev.channelId] || stillHasGap },
            channelTouchVersion: { ...s.channelTouchVersion, [ev.channelId]: (s.channelTouchVersion[ev.channelId] ?? 0) + 1 },
            ...(stillHasGap
              ? {
                  needsSync: { ...s.needsSync, [ev.channelId]: true },
                  dirtyVersion: { ...s.dirtyVersion, [ev.channelId]: (s.dirtyVersion[ev.channelId] ?? 0) + 1 },
                }
              : {}),
            ...(clearStream ? { botStreams: { ...s.botStreams, [ev.channelId]: null } } : {}),
          };
        });
        break;
      case "bot_stream":
        set(s => ({
          botStreams: {
            ...s.botStreams,
            [ev.channelId]:
              ev.status === "running" || ev.status === "queued"
                ? {
                    runId: ev.runId,
                    botActorId: ev.botActorId,
                    botName: ev.botName,
                    botType: ev.botType,
                    text: ev.text,
                    status: ev.status,
                  }
                : null,
          },
        }));
        break;
      case "message_edited":
        set(s => {
          const prevMut = s.lastMutationSeq[ev.channelId];
          const evMut = ev.message.mutationSeq;
          const mutPatch = evMut !== undefined && prevMut !== undefined
            ? (evMut === prevMut + 1
                ? { lastMutationSeq: { ...s.lastMutationSeq, [ev.channelId]: evMut } }
                : (evMut > prevMut + 1
                    ? {
                        needsSync: { ...s.needsSync, [ev.channelId]: true },
                        dirtyVersion: { ...s.dirtyVersion, [ev.channelId]: (s.dirtyVersion[ev.channelId] ?? 0) + 1 },
                      }
                    : {}))
            : {};
          return {
            messages: {
              ...s.messages,
              [ev.channelId]: (s.messages[ev.channelId] ?? []).map(m => m.id === ev.message.id ? preferMessage(m, ev.message) : m),
            },
            channelTouchVersion: { ...s.channelTouchVersion, [ev.channelId]: (s.channelTouchVersion[ev.channelId] ?? 0) + 1 },
            ...mutPatch,
          };
        });
        break;
      case "message_recalled":
        set(s => {
          const prevMut = s.lastMutationSeq[ev.channelId];
          const evMut = ev.mutationSeq;
          const mutPatch = evMut !== undefined && prevMut !== undefined
            ? (evMut === prevMut + 1
                ? { lastMutationSeq: { ...s.lastMutationSeq, [ev.channelId]: evMut } }
                : (evMut > prevMut + 1
                    ? {
                        needsSync: { ...s.needsSync, [ev.channelId]: true },
                        dirtyVersion: { ...s.dirtyVersion, [ev.channelId]: (s.dirtyVersion[ev.channelId] ?? 0) + 1 },
                      }
                    : {}))
            : {};
          // R10-P2-02：同步更新频道摘要撤回预览并递增 channelTouchVersion，防止迟到旧列表恢复已撤回正文
          const channels = s.channels.map(c =>
            c.id === ev.channelId && ev.seq && c.lastSeq === ev.seq
              ? { ...c, lastPreview: "[已撤回]" }
              : c
          );
          return {
            channels,
            messages: {
              ...s.messages,
              [ev.channelId]: (s.messages[ev.channelId] ?? []).map(m =>
                m.id === ev.msgId
                  ? {
                      ...m,
                      content: "",
                      attachments: [],
                      reactions: [],
                      recalledAt: ev.recalledAt,
                      recalledBy: ev.recalledBy,
                      mutationSeq: Math.max(m.mutationSeq ?? 0, ev.mutationSeq ?? 0),
                    }
                  : m
              ),
            },
            channelTouchVersion: { ...s.channelTouchVersion, [ev.channelId]: (s.channelTouchVersion[ev.channelId] ?? 0) + 1 },
            ...mutPatch,
          };
        });
        break;
      case "reaction_updated":
        set(s => {
          const prevMut = s.lastMutationSeq[ev.channelId];
          const evMut = ev.mutationSeq;
          const mutPatch = evMut !== undefined && prevMut !== undefined
            ? (evMut === prevMut + 1
                ? { lastMutationSeq: { ...s.lastMutationSeq, [ev.channelId]: evMut } }
                : (evMut > prevMut + 1
                    ? {
                        needsSync: { ...s.needsSync, [ev.channelId]: true },
                        dirtyVersion: { ...s.dirtyVersion, [ev.channelId]: (s.dirtyVersion[ev.channelId] ?? 0) + 1 },
                      }
                    : {}))
            : {};
          return {
            messages: {
              ...s.messages,
              [ev.channelId]: (s.messages[ev.channelId] ?? []).map(m => {
                if (m.id !== ev.msgId) return m;
                if (m.recalledAt) return m;
                if (ev.mutationSeq !== undefined && (m.mutationSeq ?? 0) > ev.mutationSeq) return m;
                return {
                  ...m,
                  reactions: ev.reactions,
                  mutationSeq: Math.max(m.mutationSeq ?? 0, ev.mutationSeq ?? 0),
                };
              }),
            },
            ...mutPatch,
          };
        });
        break;
      case "read_updated":
        set(s => {
          const meActor = auth.userId ? `u:${auth.userId}` : "";
          const channels = ev.actorId === meActor
            ? s.channels.map(c => c.id === ev.channelId
              ? { ...c, readSeq: Math.max(c.readSeq, ev.readSeq), unreadCount: ev.unreadCount ?? 0, mentionCount: ev.mentionCount ?? 0 }
              : c)
            : s.channels;
          const members = s.members[ev.channelId]
            ? {
                ...s.members,
                [ev.channelId]: s.members[ev.channelId].map(m =>
                  m.actorId === ev.actorId ? { ...m, readSeq: Math.max(m.readSeq, ev.readSeq) } : m
                ),
              }
            : s.members;
          return {
            channels,
            totalUnread: calcUnread(channels),
            members,
            channelTouchVersion: { ...s.channelTouchVersion, [ev.channelId]: (s.channelTouchVersion[ev.channelId] ?? 0) + 1 },
          };
        });
        break;
      case "members_updated":
        if (get().activeChannelId === ev.channelId && !get().accessDenied[ev.channelId]) {
          void get().openChannel(orgId, ev.channelId).catch(() => undefined);
        }
        break;
      default:
        break;
    }
  },

  reset() {
    syncInFlight.clear();
    committedOpenSeq.clear();
    committedChannelsSeq = 0;
    lastDraftUserId = null;
    set(s => ({
      orgId: null,
      orgEpoch: s.orgEpoch + 1,
      connection: "offline",
      channels: [],
      channelsLoaded: false,
      onlineUserIds: [],
      totalUnread: 0,
      activeChannelId: null,
      messages: {},
      members: {},
      hasMore: {},
      oldestLoadedSeq: {},
      contiguousSeq: {},
      syncGap: {},
      lastMutationSeq: {},
      needsSync: {},
      dirtyVersion: {},
      visibleFromSeq: {},
      membershipJoinedAt: {},
      memberEpoch: {},
      channelEpoch: {},
      channelTouchVersion: {},
      channelAuthEpoch: {},
      knownAuthMeta: {},
      accessDenied: {},
      botStreams: {},
    }));
  },
}));
