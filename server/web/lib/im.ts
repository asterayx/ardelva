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
  messages: (orgId: string, chId: string, params: { sinceSeq?: number; beforeSeq?: number; limit?: number }) => {
    const q = new URLSearchParams();
    if (params.sinceSeq !== undefined) q.set("sinceSeq", String(params.sinceSeq));
    if (params.beforeSeq !== undefined) q.set("beforeSeq", String(params.beforeSeq));
    if (params.limit !== undefined) q.set("limit", String(params.limit));
    return api<{ messages: ImMessage[]; hasMore: boolean; lastSeq: number }>(
      "GET", base(orgId, `/channels/${encodeURIComponent(chId)}/messages?${q}`)
    );
  },
  send: (orgId: string, chId: string, body: { content: string; clientMsgId: string; replyToId?: string | null; mentions?: string[]; attachmentIds?: string[] }) =>
    api<{ message: ImMessage }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/messages`), body),
  edit: (orgId: string, chId: string, msgId: string, content: string) =>
    api<{ message: ImMessage }>("PATCH", base(orgId, `/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(msgId)}`), { content }),
  recall: (orgId: string, chId: string, msgId: string) =>
    api<{ ok: boolean; recalledAt: number }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(msgId)}/recall`), {}),
  react: (orgId: string, chId: string, msgId: string, emoji: string) =>
    api<{ reactions: ImReaction[] }>("POST", base(orgId, `/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(msgId)}/reactions`), { emoji }),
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

function mergeMessages(existing: ImMessage[], incoming: ImMessage[]): ImMessage[] {
  const byId = new Map<string, ImMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) {
    if (m.clientMsgId) {
      for (const [k, v] of byId) {
        if (v.clientMsgId === m.clientMsgId && k !== m.id) byId.delete(k);
      }
    }
    byId.set(m.id, m);
  }
  return [...byId.values()].sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
}

interface ImState {
  orgId: string | null;
  connection: "offline" | "connecting" | "online";
  channels: ImChannelSummary[];
  channelsLoaded: boolean;
  onlineUserIds: string[];
  totalUnread: number;
  activeChannelId: string | null;
  messages: Record<string, ImMessage[]>;
  members: Record<string, ImMember[]>;
  hasMore: Record<string, boolean>;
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
  connection: "offline",
  channels: [],
  channelsLoaded: false,
  onlineUserIds: [],
  totalUnread: 0,
  activeChannelId: null,
  messages: {},
  members: {},
  hasMore: {},
  botStreams: {},

  setOrg(orgId) {
    if (get().orgId === orgId) return;
    set({
      orgId,
      channels: [],
      channelsLoaded: false,
      onlineUserIds: [],
      totalUnread: 0,
      activeChannelId: null,
      messages: {},
      members: {},
      hasMore: {},
      botStreams: {},
    });
  },

  setConnection(connection) { set({ connection }); },
  setActiveChannel(activeChannelId) { set({ activeChannelId }); },

  async loadChannels(orgId) {
    const res = await ImAPI.channels(orgId);
    if (get().orgId !== orgId) return;
    const channels = sortChannels(res.channels);
    set({
      channels,
      channelsLoaded: true,
      onlineUserIds: res.onlineUserIds,
      totalUnread: calcUnread(channels),
    });
    if (res.ringing) useHuddleStore.getState().setIncomingCalls(res.ringing);
  },

  async openChannel(orgId, chId) {
    set({ activeChannelId: chId });
    const res = await ImAPI.state(orgId, chId, 50);
    if (get().orgId !== orgId) return res;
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
      return {
        channels: nextChannels,
        totalUnread: calcUnread(nextChannels),
        messages: { ...s.messages, [chId]: mergeMessages(s.messages[chId] ?? [], res.messages) },
        members: { ...s.members, [chId]: res.members },
        hasMore: { ...s.hasMore, [chId]: res.hasMore },
        botStreams: { ...s.botStreams, [chId]: nextStream },
      };
    });
    useHuddleStore.getState().setChannelMeeting(chId, res.activeMeeting ?? null);
    return res;
  },

  async loadMore(orgId, chId) {
    const cur = get().messages[chId] ?? [];
    const first = cur[0];
    if (!first) return;
    const res = await ImAPI.messages(orgId, chId, { beforeSeq: first.seq, limit: 50 });
    if (get().orgId !== orgId) return;
    set(s => ({
      messages: { ...s.messages, [chId]: mergeMessages(res.messages, s.messages[chId] ?? []) },
      hasMore: { ...s.hasMore, [chId]: res.hasMore },
    }));
  },

  async syncMissed(orgId, chId) {
    const cur = get().messages[chId] ?? [];
    const last = cur[cur.length - 1];
    if (!last) {
      await get().openChannel(orgId, chId);
      return;
    }
    const res = await ImAPI.messages(orgId, chId, { sinceSeq: last.seq, limit: 100 });
    if (get().orgId !== orgId || !res.messages.length) return;
    set(s => ({
      messages: { ...s.messages, [chId]: mergeMessages(s.messages[chId] ?? [], res.messages) },
    }));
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
        set(s => {
          const next = s.channels.filter(c => c.id !== ev.channelId);
          return {
            channels: next,
            totalUnread: calcUnread(next),
            activeChannelId: s.activeChannelId === ev.channelId ? null : s.activeChannelId,
          };
        });
        break;
      case "message_new":
        set(s => {
          const curStream = s.botStreams[ev.channelId];
          const clearStream = curStream && curStream.botActorId === ev.message.senderId;
          return {
            messages: {
              ...s.messages,
              [ev.channelId]: mergeMessages(s.messages[ev.channelId] ?? [], [ev.message]),
            },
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
            [ev.channelId]: (s.messages[ev.channelId] ?? []).map(m => m.id === ev.message.id ? ev.message : m),
          },
        }));
        break;
      case "message_recalled":
        set(s => ({
          messages: {
            ...s.messages,
            [ev.channelId]: (s.messages[ev.channelId] ?? []).map(m =>
              m.id === ev.msgId
                ? { ...m, content: "", attachments: [], reactions: [], recalledAt: ev.recalledAt, recalledBy: ev.recalledBy }
                : m
            ),
          },
        }));
        break;
      case "reaction_updated":
        set(s => ({
          messages: {
            ...s.messages,
            [ev.channelId]: (s.messages[ev.channelId] ?? []).map(m =>
              m.id === ev.msgId ? { ...m, reactions: ev.reactions } : m
            ),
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
    set({
      orgId: null,
      connection: "offline",
      channels: [],
      channelsLoaded: false,
      onlineUserIds: [],
      totalUnread: 0,
      activeChannelId: null,
      messages: {},
      members: {},
      hasMore: {},
      botStreams: {},
    });
  },
}));
