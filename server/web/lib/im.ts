// 团队 IM 前端 API 与 Zustand 状态库（SSOT：以服务端 seq 与响应为准）
import { create } from "zustand";
import { api, auth } from "./api";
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
  send: (orgId: string, chId: string, body: { content: string; clientMsgId: string; replyToId?: string | null; mentions?: string[]; attachmentIds?: string[] }) =>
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
    const headers: Record<string, string> = {};
    if (auth.userId) headers["x-ardelva-user"] = encodeURIComponent(auth.userId);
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
  channelEpoch: Record<string, number>;
  botStreams: Record<string, ImBotStreamPreview | null>;

  setOrg(orgId: string | null): void;
  setConnection(c: "offline" | "connecting" | "online"): void;
  setActiveChannel(chId: string | null): void;
  loadChannels(orgId: string): Promise<void>;
  openChannel(orgId: string, chId: string): Promise<ImChannelStateResponse>;
  loadMore(orgId: string, chId: string): Promise<void>;
  syncMissed(orgId: string, chId: string): Promise<void>;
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
  channelEpoch: {},
  botStreams: {},

  setOrg(orgId) {
    if (get().orgId === orgId) return;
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
      channelEpoch: {},
      botStreams: {},
    }));
  },

  setConnection(connection) { set({ connection }); },
  setActiveChannel(activeChannelId) { set({ activeChannelId }); },

  async loadChannels(orgId) {
    const reqOrgEpoch = get().orgEpoch;
    const epochSnapshot = { ...get().channelEpoch };
    const res = await ImAPI.channels(orgId);
    const cur = get();
    if (cur.orgId !== orgId || cur.orgEpoch !== reqOrgEpoch) return;
    // P2-02：过滤在途期间已收到 channel_removed（channelEpoch 递增）的旧列表频道与响铃，防止被移除频道回弹
    const filtered = res.channels.filter(c => (cur.channelEpoch[c.id] ?? 0) === (epochSnapshot[c.id] ?? 0));
    const channels = sortChannels(filtered);
    set({
      channels,
      channelsLoaded: true,
      onlineUserIds: res.onlineUserIds,
      totalUnread: calcUnread(channels),
    });
    if (res.ringing) {
      const validRinging = res.ringing.filter(r => (cur.channelEpoch[r.channelId] ?? 0) === (epochSnapshot[r.channelId] ?? 0));
      useHuddleStore.getState().setIncomingCalls(validRinging);
    }
  },

  async openChannel(orgId, chId) {
    const reqOrgEpoch = get().orgEpoch;
    const epoch = get().channelEpoch[chId] ?? 0;
    set({ activeChannelId: chId });
    const res = await ImAPI.state(orgId, chId, 50);
    if (get().orgId !== orgId || get().orgEpoch !== reqOrgEpoch || (get().channelEpoch[chId] ?? 0) !== epoch) return res;
    set(s => {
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
      const existing = s.messages[chId] ?? [];
      const prevContig = s.contiguousSeq[chId] ?? 0;
      const firstSnapSeq = res.messages[0]?.seq ?? 0;
      const latestLoaded = res.messages[res.messages.length - 1]?.seq ?? res.channel.lastSeq;
      // P1-01：若本地已有更早的连续消息且本次快照头部与 prevContig 之间仍有断层，必须保留 syncGap 与原连续水位
      const hasMiddleGap = existing.length > 0 && prevContig > 0 && firstSnapSeq > prevContig + 1;
      const merged = mergeMessages(existing, res.messages);
      const prevOldest = s.oldestLoadedSeq[chId];
      const nextOldest = firstSnapSeq > 0
        ? (prevOldest && prevOldest > 0 && !hasMiddleGap ? Math.min(prevOldest, firstSnapSeq) : firstSnapSeq)
        : (prevOldest ?? 0);
      // R3-P1-02：仅在首次打开（尚未建立本地历史）时以服务端 lastMutationSeq 初始化游标；若已有旧消息则保留旧游标待 syncMissed 追平变更
      const serverMutSeq = res.lastMutationSeq ?? 0;
      const prevMutSeq = s.lastMutationSeq[chId];
      const nextMutSeq = prevMutSeq === undefined
        ? serverMutSeq
        : (existing.length === 0 ? Math.max(prevMutSeq, serverMutSeq) : prevMutSeq);
      return {
        channels: nextChannels,
        totalUnread: calcUnread(nextChannels),
        messages: { ...s.messages, [chId]: merged },
        members: { ...s.members, [chId]: res.members },
        hasMore: { ...s.hasMore, [chId]: res.hasMore },
        oldestLoadedSeq: { ...s.oldestLoadedSeq, [chId]: nextOldest },
        contiguousSeq: { ...s.contiguousSeq, [chId]: hasMiddleGap ? prevContig : Math.max(prevContig, latestLoaded) },
        syncGap: { ...s.syncGap, [chId]: hasMiddleGap },
        lastMutationSeq: { ...s.lastMutationSeq, [chId]: nextMutSeq },
        botStreams: { ...s.botStreams, [chId]: nextStream },
      };
    });
    useHuddleStore.getState().setChannelMeeting(chId, res.activeMeeting ?? null);
    return res;
  },

  async loadMore(orgId, chId) {
    const reqOrgEpoch = get().orgEpoch;
    const epoch = get().channelEpoch[chId] ?? 0;
    const cur = get().messages[chId] ?? [];
    // R4-P1-02：优先按独立维护的连续历史最小游标 oldestLoadedSeq 翻页，避免稀疏变更消息把 beforeSeq 拉到极小值跳过中间历史
    const cursorSeq = get().oldestLoadedSeq[chId] || cur[0]?.seq || 0;
    if (!cursorSeq) return;
    const res = await ImAPI.messages(orgId, chId, { beforeSeq: cursorSeq, limit: 50 });
    if (get().orgId !== orgId || get().orgEpoch !== reqOrgEpoch || (get().channelEpoch[chId] ?? 0) !== epoch) return;
    const batchFirstSeq = res.messages[0]?.seq ?? 0;
    set(s => ({
      messages: { ...s.messages, [chId]: mergeMessages(res.messages, s.messages[chId] ?? []) },
      hasMore: { ...s.hasMore, [chId]: res.hasMore },
      oldestLoadedSeq: batchFirstSeq > 0
        ? { ...s.oldestLoadedSeq, [chId]: s.oldestLoadedSeq[chId] ? Math.min(s.oldestLoadedSeq[chId], batchFirstSeq) : batchFirstSeq }
        : s.oldestLoadedSeq,
    }));
  },

  async syncMissed(orgId, chId) {
    const reqOrgEpoch = get().orgEpoch;
    const epoch = get().channelEpoch[chId] ?? 0;
    const cur = get().messages[chId] ?? [];
    const startSeq = get().contiguousSeq[chId] ?? cur[cur.length - 1]?.seq ?? 0;
    if (!startSeq) {
      await get().openChannel(orgId, chId);
      return;
    }
    // P1-01 / R3-P1-02 / R4-P1-02：
    // 1) 从连续水位逐页拉取新消息（每页 100 条，单批最多 100 页 = 10,000 条）
    // 2) 独立按服务端单调 mutation_seq 分页拉取全部历史编辑/撤回/表情回应变更（不修改 oldestLoadedSeq）
    // 3) 若超过单批 100 页积压，保持 syncGap=true 并自动续拉下一批直至彻底追平
    let cursor = startSeq;
    let exhausted = false;
    for (let page = 0; page < 100; page++) {
      const res = await ImAPI.messages(orgId, chId, { sinceSeq: cursor, limit: 100 });
      if (get().orgId !== orgId || get().orgEpoch !== reqOrgEpoch || (get().channelEpoch[chId] ?? 0) !== epoch) return;
      if (res.messages.length) {
        cursor = res.messages[res.messages.length - 1].seq;
        set(s => ({
          messages: { ...s.messages, [chId]: mergeMessages(s.messages[chId] ?? [], res.messages) },
          contiguousSeq: { ...s.contiguousSeq, [chId]: Math.max(s.contiguousSeq[chId] ?? 0, cursor) },
        }));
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
      if (get().orgId !== orgId || get().orgEpoch !== reqOrgEpoch || (get().channelEpoch[chId] ?? 0) !== epoch) return;
      const mutated = res.mutatedMessages ?? [];
      if (mutated.length) {
        const batchMaxMut = mutated.reduce((mx, m) => Math.max(mx, m.mutationSeq ?? 0), mutCursor);
        mutCursor = batchMaxMut;
        set(s => ({
          messages: { ...s.messages, [chId]: mergeMessages(s.messages[chId] ?? [], mutated) },
          lastMutationSeq: { ...s.lastMutationSeq, [chId]: Math.max(s.lastMutationSeq[chId] ?? 0, mutCursor) },
        }));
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

    if (!exhausted || !mutExhausted) {
      set(s => ({
        contiguousSeq: { ...s.contiguousSeq, [chId]: Math.max(s.contiguousSeq[chId] ?? 0, cursor) },
        syncGap: { ...s.syncGap, [chId]: true },
      }));
      // R4-P1-02：超过 100 页积压时自动续拉，避免用户停留在不完整历史
      setTimeout(() => {
        const latest = get();
        if (latest.orgId === orgId && latest.orgEpoch === reqOrgEpoch && (latest.channelEpoch[chId] ?? 0) === epoch) {
          void latest.syncMissed(orgId, chId);
        }
      }, 100);
      return;
    }
    set(s => ({
      contiguousSeq: { ...s.contiguousSeq, [chId]: Math.max(s.contiguousSeq[chId] ?? 0, cursor) },
      syncGap: { ...s.syncGap, [chId]: false },
    }));
    // 追平后刷新频道元信息与最近 50 条状态，但保留缺口保护判断
    const snap = await ImAPI.state(orgId, chId, 50).catch(() => null);
    if (!snap || get().orgId !== orgId || get().orgEpoch !== reqOrgEpoch || (get().channelEpoch[chId] ?? 0) !== epoch) return;
    set(s => {
      const prevContig = Math.max(s.contiguousSeq[chId] ?? 0, cursor);
      const firstSnapSeq = snap.messages[0]?.seq ?? 0;
      const snapLast = snap.messages[snap.messages.length - 1]?.seq ?? prevContig;
      const hasMiddleGap = prevContig > 0 && firstSnapSeq > prevContig + 1;
      const merged = mergeMessages(s.messages[chId] ?? [], snap.messages);
      const nextChannels = sortChannels([...s.channels.filter(c => c.id !== snap.channel.id), snap.channel]);
      return {
        channels: nextChannels,
        totalUnread: calcUnread(nextChannels),
        messages: { ...s.messages, [chId]: merged },
        members: { ...s.members, [chId]: snap.members },
        contiguousSeq: { ...s.contiguousSeq, [chId]: hasMiddleGap ? prevContig : Math.max(prevContig, snapLast) },
        syncGap: { ...s.syncGap, [chId]: hasMiddleGap },
      };
    });
  },

  upsertChannel(ch) {
    set(s => {
      const next = sortChannels([...s.channels.filter(c => c.id !== ch.id), ch]);
      return { channels: next, totalUnread: calcUnread(next) };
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
        // P1-01 / P1-06 / P2-02：移出或归档移除会话时清理本地缓存并递增 channelEpoch，使在途请求自动作废
        useHuddleStore.getState().setChannelMeeting(ev.channelId, null);
        set(s => {
          const next = s.channels.filter(c => c.id !== ev.channelId);
          return {
            channels: next,
            totalUnread: calcUnread(next),
            activeChannelId: s.activeChannelId === ev.channelId ? null : s.activeChannelId,
            messages: omitKey(s.messages, ev.channelId),
            members: omitKey(s.members, ev.channelId),
            hasMore: omitKey(s.hasMore, ev.channelId),
            oldestLoadedSeq: omitKey(s.oldestLoadedSeq, ev.channelId),
            contiguousSeq: omitKey(s.contiguousSeq, ev.channelId),
            syncGap: omitKey(s.syncGap, ev.channelId),
            lastMutationSeq: omitKey(s.lastMutationSeq, ev.channelId),
            channelEpoch: { ...s.channelEpoch, [ev.channelId]: (s.channelEpoch[ev.channelId] ?? 0) + 1 },
            botStreams: omitKey(s.botStreams, ev.channelId),
          };
        });
        break;
      case "message_new":
        set(s => {
          const curStream = s.botStreams[ev.channelId];
          const clearStream = curStream && curStream.botActorId === ev.message.senderId;
          const prevContig = s.contiguousSeq[ev.channelId];
          const hasGap = prevContig !== undefined && prevContig > 0 && ev.message.seq > prevContig + 1;
          const nextContig = prevContig === undefined
            ? ev.message.seq
            : hasGap ? prevContig : Math.max(prevContig, ev.message.seq);
          return {
            messages: {
              ...s.messages,
              [ev.channelId]: mergeMessages(s.messages[ev.channelId] ?? [], [ev.message]),
            },
            contiguousSeq: { ...s.contiguousSeq, [ev.channelId]: nextContig },
            syncGap: { ...s.syncGap, [ev.channelId]: s.syncGap[ev.channelId] || hasGap },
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
        set(s => ({
          messages: {
            ...s.messages,
            [ev.channelId]: (s.messages[ev.channelId] ?? []).map(m => m.id === ev.message.id ? preferMessage(m, ev.message) : m),
          },
        }));
        break;
      case "message_recalled":
        set(s => ({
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
        }));
        break;
      case "reaction_updated":
        set(s => ({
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
        }));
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
          return { channels, totalUnread: calcUnread(channels), members };
        });
        break;
      case "members_updated":
        if (get().activeChannelId === ev.channelId) {
          void get().openChannel(orgId, ev.channelId).catch(() => undefined);
        }
        break;
      default:
        break;
    }
  },

  reset() {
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
      channelEpoch: {},
      botStreams: {},
    }));
  },
}));
