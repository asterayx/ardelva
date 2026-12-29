// 团队 IM 共享类型（服务端 DO 与网页前端共用，不能依赖 Workers 运行时类型）

export type ImActorType = "user" | "org_bot" | "user_assistant";
export type ImChannelKind = "dm" | "group" | "dept";
export type ImMemberRole = "owner" | "admin" | "member" | "bot";
export type ImMessageKind = "text" | "file" | "system" | "call_card" | "ai_card";
export type ImMeetingKind = "direct_audio" | "direct_video" | "group_meeting";
export type ImMeetingStatus = "ringing" | "active" | "ended" | "missed" | "declined";
export type ImMeetingParticipantState = "ringing" | "joined" | "left" | "declined" | "kicked";
export type ImClientPlatform = "desktop" | "mobile";
export type ImBotRunStatus = "queued" | "running" | "done" | "aborted" | "failed";

export const IM_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB
export const IM_MAX_ATTACHMENTS = 10;
export const IM_RECALL_WINDOW_MS = 120_000; // 2 分钟
export const IM_MAX_MESSAGE_CHARS = 16_000;
export const IM_MAX_GROUP_NAME = 80;
export const IM_MAX_ANNOUNCEMENT = 1000;
export const IM_MAX_GROUP_MEMBERS = 200;
export const IM_RING_TIMEOUT_MS = 45_000; // 1:1 呼叫响铃超时 45 秒
export const IM_MEETING_HEARTBEAT_TTL_MS = 75_000; // 无 Webhook 时的参与者心跳超时兜底
export const IM_MAX_BOT_HOP = 2; // 群内多助手有限接力最大跳数（D11）

export const userActor = (userId: string) => `u:${userId}`;
export const orgBotActor = (botId: string) => `bot:${botId}`;
export const userAssistantActor = (userId: string) => `ua:${userId}`;

export const actorUserId = (actorId: string): string | null =>
  actorId.startsWith("u:") ? actorId.slice(2) : null;
export const actorBotId = (actorId: string): string | null =>
  actorId.startsWith("bot:") ? actorId.slice(4) : null;
export const actorAssistantOwnerId = (actorId: string): string | null =>
  actorId.startsWith("ua:") ? actorId.slice(3) : null;
export const actorTypeOf = (actorId: string): ImActorType =>
  actorId.startsWith("bot:") ? "org_bot" : actorId.startsWith("ua:") ? "user_assistant" : "user";
export const isBotActor = (actorId: string): boolean =>
  actorId.startsWith("bot:") || actorId.startsWith("ua:");

export const dmKeyFor = (actorA: string, actorB: string) =>
  [actorA, actorB].sort().join("|");

/** 解析一条消息应触发的助手列表（D11：1:1 私聊助手自动触发；群聊显式 @ 触发；默认禁止助手互触；开启接力时严格限制 bot_hop <= 2） */
export function resolveTriggeredBots(params: {
  channelKind: ImChannelKind;
  senderId: string;
  senderType: ImActorType;
  senderBotHop: number;
  mentions: string[];
  roomBotActors: string[];
  allowBotRelay: boolean;
}): { botActorId: string; nextHop: number }[] {
  const bots = new Set(params.roomBotActors.filter(isBotActor));
  if (!bots.size) return [];

  if (params.senderType !== "user") {
    if (!params.allowBotRelay) return [];
    const nextHop = params.senderBotHop + 1;
    if (nextHop > IM_MAX_BOT_HOP) return [];
    const triggered: { botActorId: string; nextHop: number }[] = [];
    for (const m of params.mentions) {
      if (m !== params.senderId && bots.has(m)) {
        triggered.push({ botActorId: m, nextHop });
      }
    }
    return triggered;
  }

  // 人类发送的消息
  if (params.channelKind === "dm") {
    const peerBot = [...bots].find((b) => b !== params.senderId);
    return peerBot ? [{ botActorId: peerBot, nextHop: 0 }] : [];
  }

  const seen = new Set<string>();
  const triggered: { botActorId: string; nextHop: number }[] = [];
  for (const m of params.mentions) {
    if (bots.has(m) && !seen.has(m)) {
      seen.add(m);
      triggered.push({ botActorId: m, nextHop: 0 });
    }
  }
  return triggered;
}

export function canRecallMessage(params: {
  senderId: string;
  actorId: string;
  createdAt: number;
  now: number;
  kind: ImChannelKind;
  actorRole: ImMemberRole;
  msgKind: ImMessageKind;
}): boolean {
  if (params.msgKind === "system" || params.msgKind === "call_card") return false;
  if (params.kind !== "dm" && (params.actorRole === "owner" || params.actorRole === "admin")) return true;
  return params.senderId === params.actorId && params.now - params.createdAt <= IM_RECALL_WINDOW_MS;
}

export interface OrgBotInfo {
  id: string;
  actorId: string;
  name: string;
  avatar?: string | null;
  description: string;
  systemPrompt: string;
  modelId?: string | null;
  spaceIds: string[];
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface MemberAssistantInfo {
  userId: string;
  actorId: string;
  ownerName: string;
  enabled: boolean;
  displayName: string;
  bio: string;
  allowFreeBusy: boolean;
  allowInboxCapture: boolean;
  updatedAt: number;
}

export interface AssistantInboxItem {
  id: string;
  orgId: string;
  channelId: string;
  fromUserId: string;
  fromName: string;
  kind: "todo" | "message";
  title: string;
  detail: string;
  due?: string | null;
  status: "pending" | "approved" | "rejected";
  noteId?: string | null;
  createdAt: number;
  resolvedAt?: number | null;
}

export interface FreeBusySlot {
  start: number;
  end: number;
  busy: true;
}

export interface ImAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
}

export interface ImReaction {
  emoji: string;
  actors: string[];
}

export interface ImReplyPreview {
  id: string;
  seq: number;
  senderId: string;
  senderName: string;
  content: string;
  recalled: boolean;
}

export interface ImMessage {
  id: string;
  seq: number;
  clientMsgId?: string | null;
  senderId: string;
  senderType: ImActorType;
  senderName: string;
  senderOwnerName?: string | null;
  replyToId?: string | null;
  replyTo?: ImReplyPreview | null;
  kind: ImMessageKind;
  content: string;
  mentions: string[];
  attachments: ImAttachment[];
  reactions: ImReaction[];
  botHop?: number;
  createdAt: number;
  editedAt?: number | null;
  recalledAt?: number | null;
  recalledBy?: string | null;
  mutationSeq?: number;
}

export interface ImMember {
  actorId: string;
  userId?: string | null;
  ownerUserId?: string | null;
  ownerName?: string | null;
  actorType: ImActorType;
  name: string;
  email?: string | null;
  role: ImMemberRole;
  readSeq: number;
  visibleFromSeq?: number;
  joinedAt: number;
  online?: boolean;
}

export interface ImMeetingParticipant {
  actorId: string;
  userId?: string | null;
  name: string;
  state: ImMeetingParticipantState;
  joinedAt?: number | null;
  leftAt?: number | null;
  lastSeen?: number | null;
}

export interface ImMeetingSummary {
  id: string;
  channelId: string;
  orgId: string;
  kind: ImMeetingKind;
  providerKind: "livekit";
  startedBy: string;
  startedByName: string;
  status: ImMeetingStatus;
  screenSharerId?: string | null;
  screenSharerName?: string | null;
  createdAt: number;
  startedAt?: number | null;
  endedAt?: number | null;
  /** 纪要的分享链接（只有参会人打得开） */
  summaryNoteRef?: string | null;
  /** 正在记录纪要的人；一通电话同时只有一个人记录，结束后自动分享给所有参会人 */
  notesBy?: string | null;
  notesByName?: string | null;
  participants: ImMeetingParticipant[];
}

export interface ImMeetingRtcJoin {
  provider: "livekit";
  url: string;
  token: string;
  roomName: string;
  identity: string;
  canScreenShare: boolean;
}

export interface ImMeetingJoinResponse {
  meeting: ImMeetingSummary;
  rtc: ImMeetingRtcJoin;
}

export interface ImIncomingCall {
  meetingId: string;
  orgId: string;
  channelId: string;
  channelName: string;
  callerActorId: string;
  callerUserId: string;
  callerName: string;
  kind: "direct_audio" | "direct_video";
  expiresAt: number;
}

export interface ImChannelSummary {
  id: string;
  kind: ImChannelKind;
  name: string;
  deptId?: string | null;
  announcement?: string;
  peerUserId?: string | null;
  peerActorId?: string | null;
  peerActorType?: ImActorType | null;
  allowBotRelay?: boolean;
  archivedAt?: number | null;
  lastSeq: number;
  lastMsgAt: number;
  lastPreview: string;
  unreadCount: number;
  mentionCount: number;
  readSeq: number;
  pinned: boolean;
  muted: boolean;
  memberCount: number;
  myRole: ImMemberRole;
  activeMeetingId?: string | null;
  activeMeetingCount?: number;
  activeMeetingKind?: ImMeetingKind | null;
}

export interface ImChannelListResponse {
  channels: ImChannelSummary[];
  onlineUserIds: string[];
  totalUnread: number;
  ringing?: ImIncomingCall[];
}

export interface ImChannelStateResponse {
  channel: ImChannelSummary;
  members: ImMember[];
  messages: ImMessage[];
  hasMore: boolean;
  lastMutationSeq?: number;
  visibleFromSeq?: number;
  membershipJoinedAt?: number;
  memberEpoch?: number;
  activeMeeting?: ImMeetingSummary | null;
  activeBotRun?: { runId: string; botActorId: string; botName: string; status: ImBotRunStatus } | null;
}

export interface ImAdminChannelSummary {
  id: string;
  kind: "group" | "dept";
  name: string;
  deptId?: string | null;
  memberCount: number;
  createdBy: string;
  createdAt: number;
  lastMsgAt: number;
  archivedAt?: number | null;
}

export type ImWsEvent =
  | { type: "hello_ack"; userId: string; sessionId: string; onlineUserIds: string[]; totalUnread: number; ringing?: ImIncomingCall[] }
  | { type: "pong"; at: number }
  | { type: "presence"; userId: string; online: boolean }
  | { type: "channel_upsert"; channel: ImChannelSummary }
  | { type: "channel_removed"; channelId: string }
  | { type: "message_new"; channelId: string; message: ImMessage }
  | { type: "message_edited"; channelId: string; message: ImMessage }
  | { type: "message_recalled"; channelId: string; msgId: string; seq: number; recalledAt: number; recalledBy: string; mutationSeq?: number }
  | { type: "reaction_updated"; channelId: string; msgId: string; reactions: ImReaction[]; mutationSeq?: number }
  | { type: "read_updated"; channelId: string; actorId: string; readSeq: number; unreadCount?: number; mentionCount?: number }
  | { type: "members_updated"; channelId: string }
  | { type: "call_invite"; call: ImIncomingCall }
  | { type: "call_handled"; meetingId: string; channelId: string; reason: "accepted" | "declined" | "missed" | "ended" }
  | { type: "meeting_updated"; channelId: string; meeting: ImMeetingSummary }
  | { type: "meeting_ended"; channelId: string; meetingId: string; status: ImMeetingStatus }
  | { type: "screen_share_revoked"; channelId: string; meetingId: string; takenByActorId: string; takenByName: string }
  | { type: "bot_stream"; channelId: string; runId: string; botActorId: string; botName: string; botType: ImActorType; text: string; status: ImBotRunStatus; messageId?: string }
  | { type: "revoked"; reason: string };
