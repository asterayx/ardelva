// 组织级实时通信中枢（每组织一个 Durable Object）：
// 统一 WebSocket Hibernation 长连接、在线状态、会话目录与未读汇总、部门群同步、以及跨端离线推送调度。
// 遵循 D8 隐私铁律：管理员治理接口仅暴露群组元数据，绝不返回 1:1 私聊或非本人群组的聊天正文。
import { mayContact } from "./communication";
import { DurableObject, socketPair, upgrade } from "../platform/objects";
import type { Env } from "../types";
import { isAdmin, type OrgRole } from "../org/model";
import { call, callerFrom, orgStub, randomId, userAgentStub } from "../org/stubs";
import { imRoomStub } from "./stubs";
import type { OrgAccessResult } from "./room";
import type { ResolvedRtcConfig } from "../rtc/adapter";
import {
  IM_MAX_GROUP_MEMBERS,
  IM_MAX_GROUP_NAME,
  actorAssistantOwnerId,
  actorBotId,
  actorTypeOf,
  actorUserId,
  dmKeyFor,
  isBotActor,
  userActor,
  userAssistantActor,
  type ImActorType,
  type ImAdminChannelSummary,
  type ImBotRunStatus,
  type ImChannelKind,
  type ImChannelSummary,
  type ImIncomingCall,
  type ImMeetingKind,
  type ImMeetingStatus,
  type ImMeetingSummary,
  type ImMemberRole,
  type ImMessage,
  type ImReaction,
  type ImWsEvent,
} from "./types";

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (error: string, status = 400) => json({ error }, status);

type SocketMeta = {
  userId: string;
  sessionId: string;
  platform: string;
  active: boolean;
  activeAt: number;
  memberEpoch?: number;
};

type HubChannelRow = {
  channel_id: string;
  kind: ImChannelKind;
  dm_key: string | null;
  dept_id: string | null;
  name: string;
  announcement: string;
  allow_bot_relay: number;
  created_by: string;
  created_at: number;
  archived_at: number | null;
  last_seq: number;
  last_msg_at: number;
  last_preview: string;
  last_event_seq: number;
  member_count: number;
  active_meeting_id: string | null;
  active_meeting_count: number;
  active_meeting_kind: ImMeetingKind | null;
};

type HubMemberRow = {
  channel_id: string;
  actor_id: string;
  actor_type: string;
  role: ImMemberRole;
  read_seq: number;
  visible_from_seq: number;
  mention_count: number;
  pinned: number;
  muted: number;
  member_epoch?: number;
};

type HubRingingRow = {
  meeting_id: string;
  channel_id: string;
  channel_name: string;
  caller_actor_id: string;
  caller_user_id: string;
  caller_name: string;
  callee_user_id: string;
  kind: "direct_audio" | "direct_video";
  expires_at: number;
};

type RoomSnapshot = {
  channel: {
    id: string;
    kind: ImChannelKind;
    dmKey: string | null;
    deptId: string | null;
    name: string;
    announcement: string;
    allowBotRelay?: boolean;
    createdBy: string;
    createdAt: number;
    archivedAt: number | null;
    lastSeq: number;
    lastMsgAt: number;
    lastPreview: string;
    activeMeetingId?: string | null;
    activeMeetingCount?: number;
    activeMeetingKind?: ImMeetingKind | null;
  };
  members: {
    actorId: string;
    actorType: string;
    role: ImMemberRole;
    readSeq: number;
    visibleFromSeq: number;
    mentionCount?: number;
    pinned: number;
    muted: number;
    memberEpoch?: number;
  }[];
};

async function deterministicChannelId(prefix: string, key: string): Promise<string> {
  const buf = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += buf[i].toString(16).padStart(2, "0");
  return `${prefix}${hex}`;
}

type DeptInfo = { id: string; name: string; members: string[] };

export class OrgHub extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hub_channels (
        channel_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        dm_key TEXT UNIQUE,
        dept_id TEXT,
        name TEXT NOT NULL DEFAULT '',
        announcement TEXT NOT NULL DEFAULT '',
        allow_bot_relay INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        archived_at INTEGER,
        last_seq INTEGER NOT NULL DEFAULT 0,
        last_msg_at INTEGER NOT NULL DEFAULT 0,
        last_preview TEXT NOT NULL DEFAULT '',
        last_event_seq INTEGER NOT NULL DEFAULT 0,
        member_count INTEGER NOT NULL DEFAULT 0,
        active_meeting_id TEXT,
        active_meeting_count INTEGER NOT NULL DEFAULT 0,
        active_meeting_kind TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS hub_channels_dept ON hub_channels(dept_id) WHERE dept_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS hub_members (
        channel_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        role TEXT NOT NULL,
        read_seq INTEGER NOT NULL DEFAULT 0,
        visible_from_seq INTEGER NOT NULL DEFAULT 0,
        mention_count INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        muted INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (channel_id, actor_id)
      );
      CREATE INDEX IF NOT EXISTS hub_members_actor ON hub_members(actor_id, channel_id);
      CREATE TABLE IF NOT EXISTS hub_ringing (
        meeting_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        channel_name TEXT NOT NULL DEFAULT '',
        caller_actor_id TEXT NOT NULL,
        caller_user_id TEXT NOT NULL,
        caller_name TEXT NOT NULL DEFAULT '',
        callee_user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS hub_ringing_callee ON hub_ringing(callee_user_id, expires_at);
      CREATE TABLE IF NOT EXISTS hub_pending_ops (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        path TEXT NOT NULL,
        body_json TEXT NOT NULL,
        op_version INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hub_meeting_channels (
        meeting_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS hub_meeting_channels_expires ON hub_meeting_channels(expires_at);
    `);
    // 兼容已初始化的 Phase 1/2 数据库补列
    for (const ddl of [
      "ALTER TABLE hub_channels ADD COLUMN active_meeting_id TEXT",
      "ALTER TABLE hub_channels ADD COLUMN active_meeting_count INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE hub_channels ADD COLUMN active_meeting_kind TEXT",
      "ALTER TABLE hub_channels ADD COLUMN allow_bot_relay INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE hub_pending_ops ADD COLUMN op_version INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE hub_members ADD COLUMN member_epoch INTEGER NOT NULL DEFAULT 0",
    ]) {
      try { this.sql.exec(ddl); } catch { /* 列已存在 */ }
    }
  }

  private kv(key: string): string {
    return this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray()[0]?.value ?? "";
  }
  private setKV(key: string, value: string) {
    this.sql.exec("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, value);
  }
  private nextOpVersion(): number {
    const next = (Number(this.kv("pending_op_seq") || "0") || 0) + 1;
    this.setKV("pending_op_seq", String(next));
    return next;
  }
  /** R4-P1-01：保留会议到频道映射至 Token（≤900s）与 Webhook 重放窗口结束后，确保无房间 metadata 的迟到重连仍可路由至 Room 驱逐 */
  private rememberMeetingChannel(meetingId: string | null | undefined, channelId: string, ttlMs = 3_600_000) {
    if (!meetingId || !channelId) return;
    this.sql.exec(
      `INSERT INTO hub_meeting_channels(meeting_id, channel_id, expires_at)
       VALUES(?, ?, ?)
       ON CONFLICT(meeting_id) DO UPDATE SET channel_id = excluded.channel_id, expires_at = MAX(expires_at, excluded.expires_at)`,
      meetingId, channelId, Date.now() + ttlMs,
    );
  }
  private get orgId(): string { return this.kv("org_id"); }
  private rememberOrg(orgId: string) { if (orgId && !this.orgId) this.setKV("org_id", orgId); }

  private onlineUserIds(): string[] {
    const ids = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() as SocketMeta | null;
      if (meta?.userId) ids.add(meta.userId);
    }
    return [...ids];
  }

  private hasActiveDesktop(userId: string, now = Date.now()): boolean {
    for (const ws of this.ctx.getWebSockets(`u:${userId}`)) {
      const meta = ws.deserializeAttachment() as SocketMeta | null;
      if (meta && meta.platform !== "ios" && meta.platform !== "android" && meta.active && now - meta.activeAt < 60_000) {
        return true;
      }
    }
    return false;
  }

  /** R11-P1-02：检查用户是否有处于前台焦点的活跃客户端，避免后台浏览器标签页的静默 WS 误抑制移动端离线推送 */
  private hasActiveClient(userId: string, now = Date.now()): boolean {
    for (const ws of this.ctx.getWebSockets(`u:${userId}`)) {
      const meta = ws.deserializeAttachment() as SocketMeta | null;
      if (meta && meta.active && now - meta.activeAt < 60_000) {
        return true;
      }
    }
    return false;
  }

  private sendToSocket(ws: WebSocket, ev: ImWsEvent) {
    try { ws.send(JSON.stringify(ev)); } catch { /* 连接已关闭 */ }
  }

  private broadcastAll(ev: ImWsEvent, except?: WebSocket) {
    const data = JSON.stringify(ev);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(data); } catch {}
    }
  }

  private broadcastToUsers(userIds: Iterable<string>, ev: ImWsEvent) {
    const data = JSON.stringify(ev);
    for (const uid of new Set(userIds)) {
      for (const ws of this.ctx.getWebSockets(`u:${uid}`)) {
        try { ws.send(data); } catch {}
      }
    }
  }

  private applySnapshot(snap: RoomSnapshot, eventSeq?: number): boolean {
    const c = snap.channel;
    const prev = this.sql.exec<{ last_event_seq: number; last_seq: number }>(
      "SELECT last_event_seq, last_seq FROM hub_channels WHERE channel_id = ?", c.id
    ).toArray()[0];
    // NEW-P1-02：若 Hub 已投影更新的事件序号，拒绝较旧或无版本号的快照覆盖，防止 init 返回慢于 outbox 时倒退状态
    if (prev) {
      if (eventSeq && eventSeq > 0 && prev.last_event_seq >= eventSeq) {
        return false;
      }
      if ((!eventSeq || eventSeq <= 0) && prev.last_event_seq > 0 && c.lastSeq <= prev.last_seq) {
        return false;
      }
    }
    const nextEventSeq = eventSeq ? Math.max(prev?.last_event_seq ?? 0, eventSeq) : (prev?.last_event_seq ?? 0);
    const existingMentions = new Map<string, number>(
      this.sql.exec<{ actor_id: string; mention_count: number }>(
        "SELECT actor_id, mention_count FROM hub_members WHERE channel_id = ?", c.id
      ).toArray().map(r => [r.actor_id, r.mention_count])
    );

    this.sql.exec(
      `INSERT INTO hub_channels(channel_id, kind, dm_key, dept_id, name, announcement, allow_bot_relay, created_by, created_at, archived_at, last_seq, last_msg_at, last_preview, last_event_seq, member_count, active_meeting_id, active_meeting_count, active_meeting_kind)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET
         kind=excluded.kind, dm_key=excluded.dm_key, dept_id=excluded.dept_id, name=excluded.name,
         announcement=excluded.announcement, allow_bot_relay=excluded.allow_bot_relay,
         archived_at=excluded.archived_at, last_seq=excluded.last_seq,
         last_msg_at=excluded.last_msg_at, last_preview=excluded.last_preview,
         last_event_seq=excluded.last_event_seq, member_count=excluded.member_count,
         active_meeting_id=excluded.active_meeting_id, active_meeting_count=excluded.active_meeting_count,
         active_meeting_kind=excluded.active_meeting_kind`,
      c.id, c.kind, c.dmKey, c.deptId, c.name, c.announcement, c.allowBotRelay ? 1 : 0, c.createdBy, c.createdAt,
      c.archivedAt, c.lastSeq, c.lastMsgAt, c.lastPreview, nextEventSeq, snap.members.length,
      c.activeMeetingId ?? null, c.activeMeetingCount ?? 0, c.activeMeetingKind ?? null,
    );
    if (c.activeMeetingId) {
      this.rememberMeetingChannel(c.activeMeetingId, c.id);
    }

    const keep = new Set(snap.members.map(m => m.actorId));
    for (const old of existingMentions.keys()) {
      if (!keep.has(old)) {
        this.sql.exec("DELETE FROM hub_members WHERE channel_id = ? AND actor_id = ?", c.id, old);
      }
    }
    for (const m of snap.members) {
      const effRead = Math.max(m.readSeq, m.visibleFromSeq > 0 ? m.visibleFromSeq - 1 : 0);
      const unread = Math.max(0, c.lastSeq - effRead);
      const prevMention = existingMentions.get(m.actorId) ?? 0;
      const mentionCount = typeof m.mentionCount === "number"
        ? Math.max(0, Math.min(m.mentionCount, unread))
        : (unread === 0 ? 0 : Math.min(prevMention, unread));
      this.sql.exec(
        `INSERT INTO hub_members(channel_id, actor_id, actor_type, role, read_seq, visible_from_seq, mention_count, pinned, muted, member_epoch)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_id, actor_id) DO UPDATE SET
           role=excluded.role, read_seq=excluded.read_seq, visible_from_seq=excluded.visible_from_seq,
           mention_count=excluded.mention_count, pinned=excluded.pinned, muted=excluded.muted,
           member_epoch=CASE WHEN excluded.member_epoch > 0 THEN excluded.member_epoch ELSE member_epoch END`,
        c.id, m.actorId, m.actorType, m.role, m.readSeq, m.visibleFromSeq, mentionCount, m.pinned, m.muted, m.memberEpoch ?? 0
      );
    }
    return true;
  }

  private ringingForUser(userId: string): ImIncomingCall[] {
    const now = Date.now();
    this.sql.exec("DELETE FROM hub_ringing WHERE expires_at <= ?", now);
    return this.sql.exec<HubRingingRow>(
      "SELECT * FROM hub_ringing WHERE callee_user_id = ? AND expires_at > ? ORDER BY expires_at DESC",
      userId, now,
    ).toArray().map((r) => ({
      meetingId: r.meeting_id,
      orgId: this.orgId,
      channelId: r.channel_id,
      channelName: r.channel_name,
      callerActorId: r.caller_actor_id,
      callerUserId: r.caller_user_id,
      callerName: r.caller_name,
      kind: r.kind,
      expiresAt: r.expires_at,
    }));
  }

  private resolveActorName(actorId: string, access: Pick<OrgAccessResult, "members" | "bots" | "memberAssistants">): string {
    const uid = actorUserId(actorId);
    if (uid) return access.members[uid]?.name || uid;
    const bid = actorBotId(actorId);
    if (bid) return access.bots?.[bid]?.name || `助手 ${bid}`;
    const ownerId = actorAssistantOwnerId(actorId);
    if (ownerId) {
      const ma = access.memberAssistants?.[ownerId];
      if (ma?.displayName) return ma.displayName;
      const ownerName = access.members[ownerId]?.name || ownerId;
      return `${ownerName}的助理`;
    }
    return actorId;
  }

  private buildSummaryFor(ch: HubChannelRow, me: HubMemberRow, access: Pick<OrgAccessResult, "members" | "bots" | "memberAssistants">): ImChannelSummary {
    const effRead = Math.max(me.read_seq, me.visible_from_seq > 0 ? me.visible_from_seq - 1 : 0);
    const unreadCount = Math.max(0, ch.last_seq - effRead);
    let name = ch.name;
    let peerUserId: string | null = null;
    let peerActorId: string | null = null;
    let peerActorType: ImActorType | null = null;
    if (ch.kind === "dm") {
      const peer = this.sql.exec<{ actor_id: string; actor_type: string }>(
        "SELECT actor_id, actor_type FROM hub_members WHERE channel_id = ? AND actor_id != ? LIMIT 1",
        ch.channel_id, me.actor_id
      ).toArray()[0] ?? { actor_id: me.actor_id, actor_type: me.actor_type };
      peerActorId = peer.actor_id;
      peerActorType = (peer.actor_type as ImActorType) || actorTypeOf(peer.actor_id);
      peerUserId = actorUserId(peer.actor_id);
      name = this.resolveActorName(peer.actor_id, access);
    }
    return {
      id: ch.channel_id,
      kind: ch.kind,
      name,
      deptId: ch.dept_id,
      announcement: ch.announcement,
      peerUserId,
      peerActorId,
      peerActorType,
      allowBotRelay: !!ch.allow_bot_relay,
      archivedAt: ch.archived_at,
      lastSeq: ch.last_seq,
      lastMsgAt: ch.last_msg_at,
      lastPreview: ch.last_seq >= me.visible_from_seq ? ch.last_preview : "",
      unreadCount,
      mentionCount: unreadCount > 0 ? me.mention_count : 0,
      readSeq: me.read_seq,
      pinned: !!me.pinned,
      muted: !!me.muted,
      memberCount: ch.member_count,
      myRole: me.role,
      activeMeetingId: ch.active_meeting_id ?? null,
      activeMeetingCount: ch.active_meeting_count ?? 0,
      activeMeetingKind: ch.active_meeting_kind ?? null,
    };
  }

  private listForUser(userId: string, access: Pick<OrgAccessResult, "members" | "bots" | "memberAssistants">): { channels: ImChannelSummary[]; totalUnread: number } {
    const actor = userActor(userId);
    const curEpoch = access.members[userId]?.memberEpoch ?? 1;
    const rows = this.sql.exec<HubChannelRow & HubMemberRow>(
      `SELECT c.*, m.actor_id, m.actor_type, m.role, m.read_seq, m.visible_from_seq, m.mention_count, m.pinned, m.muted, COALESCE(m.member_epoch, 0) AS member_epoch
       FROM hub_members m JOIN hub_channels c ON c.channel_id = m.channel_id
       WHERE m.actor_id = ?
       ORDER BY m.pinned DESC, c.last_msg_at DESC, c.created_at DESC`,
      actor
    ).toArray().filter((r) => {
      // R5-P0-03：成员退出后恢复为新任期（memberEpoch 递增）时，旧任期的非 DM 群组不再可见
      if (r.kind !== "dm" && (r.member_epoch ?? 0) > 0 && curEpoch > (r.member_epoch ?? 0)) return false;
      return true;
    });
    let totalUnread = 0;
    const channels = rows.map(r => {
      const s = this.buildSummaryFor(r, r, access);
      if (!s.muted) totalUnread += s.unreadCount;
      return s;
    });
    return { channels, totalUnread };
  }

  private totalUnreadFor(userId: string): number {
    const actor = userActor(userId);
    const rows = this.sql.exec<{ last_seq: number; read_seq: number; visible_from_seq: number; muted: number }>(
      `SELECT c.last_seq, m.read_seq, m.visible_from_seq, m.muted
       FROM hub_members m JOIN hub_channels c ON c.channel_id = m.channel_id
       WHERE m.actor_id = ?`,
      actor
    ).toArray();
    let total = 0;
    for (const r of rows) {
      if (r.muted) continue;
      const eff = Math.max(r.read_seq, r.visible_from_seq > 0 ? r.visible_from_seq - 1 : 0);
      total += Math.max(0, r.last_seq - eff);
    }
    return total;
  }

  private async verifyOrgMember(orgId: string, userId: string): Promise<OrgAccessResult> {
    return call<OrgAccessResult>(orgStub(this.env, orgId), "/internal/im-access", { userId });
  }

  private audit(orgId: string, actor: string, action: string, target: string | null, detail?: string) {
    if (!orgId || !this.env.ORG) return;
    this.ctx.waitUntil(
      call(orgStub(this.env, orgId), "/internal/im-audit", { actor, action, target, detail })
        .catch(e => console.error("[org-hub] audit", e))
    );
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/internal/")) return await this.handleInternal(req, url.pathname);
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") return await this.handleWs(req, url);
      return await this.handleApi(req, url);
    } catch (e: any) {
      if (e?.status && typeof e.status === "number") return fail(e.message, e.status);
      console.error("[org-hub]", e);
      return fail("服务暂不可用", 500);
    }
  }

  // MARK: WebSocket Hibernation

  private async handleWs(req: Request, url: URL): Promise<Response> {
    const match = /^\/api\/o\/([^/]+)\/ws$/.exec(url.pathname);
    if (!match) return fail("路径无效", 404);
    const orgId = decodeURIComponent(match[1]);
    const userId = req.headers.get("x-user-id") ?? "";
    const sessionId = req.headers.get("x-session-id") ?? "legacy";
    const platform = req.headers.get("x-device-platform") || url.searchParams.get("platform") || "web";
    if (!userId) return fail("未登录", 401);

    const access = await this.verifyOrgMember(orgId, userId);
    if (!access.active || this.env.SERVER_ADMIN?.blocked(userId,sessionId==="legacy")) return fail("你已不是该组织成员", 403);
    this.rememberOrg(orgId);

    const wasOnline = this.ctx.getWebSockets(`u:${userId}`).length > 0;
    const pair = socketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [`u:${userId}`, `s:${sessionId}`]);
    const memberEpoch = access.memberEpoch ?? access.members[userId]?.memberEpoch ?? 1;
    const meta: SocketMeta = { userId, sessionId, platform, active: true, activeAt: Date.now(), memberEpoch };
    server.serializeAttachment(meta);

    if (!wasOnline && access.communication?.policy.directory==="all") {
      this.broadcastAll({ type: "presence", userId, online: true }, server);
    }
    return upgrade(pair[0]);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    let msg: any;
    try { msg = JSON.parse(message); } catch { return; }
    const meta = ws.deserializeAttachment() as SocketMeta | null;
    if (!meta?.userId) return;

    if (msg.type === "ping") {
      if (typeof msg.active === "boolean") {
        meta.active = msg.active;
        meta.activeAt = Date.now();
        ws.serializeAttachment(meta);
      } else if (meta.active) {
        meta.activeAt = Date.now();
        ws.serializeAttachment(meta);
      }
      this.sendToSocket(ws, { type: "pong", at: Date.now() });
      return;
    }
    if (msg.type === "hello") {
      const access=await this.verifyOrgMember(this.orgId,meta.userId);
      if (!access.active) return;
      this.sendToSocket(ws, {
        type: "hello_ack",
        userId: meta.userId,
        sessionId: meta.sessionId,
        onlineUserIds: access.communication?.policy.directory==="all" ? this.onlineUserIds() : [],
        totalUnread: this.totalUnreadFor(meta.userId),
        ringing: this.ringingForUser(meta.userId),
      });
      return;
    }
    if (msg.type === "focus") {
      meta.active = !!msg.active;
      meta.activeAt = Date.now();
      ws.serializeAttachment(meta);
    }
  }

  async webSocketClose(ws: WebSocket) {
    const meta = ws.deserializeAttachment() as SocketMeta | null;
    if (!meta?.userId) return;
    const remaining = this.ctx.getWebSockets(`u:${meta.userId}`).filter(s => s !== ws);
    if (remaining.length === 0 &&
        (await this.verifyOrgMember(this.orgId,meta.userId).catch(()=>null))?.communication?.policy.directory==="all") {
      this.broadcastAll({ type: "presence", userId: meta.userId, online: false }, ws);
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  // MARK: 内部通知与同步

  private async handleInternal(req: Request, path: string): Promise<Response> {
    const b = await req.json<any>().catch(() => ({}));

    if (path === "/internal/room-event") {
      const orgId = String(b.orgId ?? "");
      const channelId = String(b.channelId ?? "");
      const events: any[] = Array.isArray(b.events) ? b.events : [];
      this.rememberOrg(orgId);
      if (!channelId || !events.length) return json({ ok: true });

      // NEW-P1-01：组织成员权限查询失败时绝不降级为空名单或推进事件水位——必须返回 503 让 Room outbox 保留并在恢复后幂等重投
      let access: OrgAccessResult;
      if (orgId) {
        try {
          access = await call<OrgAccessResult>(orgStub(this.env, orgId), "/internal/im-access", { userId: "" });
        } catch (e) {
          console.error("[org-hub] im-access lookup failed during room-event, deferring retry", e);
          return fail("组织权限服务暂不可用，请重试", 503);
        }
      } else {
        access = { active: false, role: null, rosterVersion: "0", members: {} };
      }
      const isActiveOrgUser = (uid: string) => access.members[uid]?.status === "active";

      const offlinePushes: {
        userId: string;
        kind: "im" | "call_invite" | "call_handled";
        title: string;
        body: string;
        channelId: string;
        meetingId?: string;
        callKind?: string;
        callerName?: string;
        reason?: string;
        expiresAt?: number;
        excludeSessionId?: string;
      }[] = [];

      const redactMessageFor = (msg: ImMessage, visibleFromSeq: number, replyToSeq?: number): ImMessage => {
        if (!msg.replyTo) return msg;
        const rSeq = typeof replyToSeq === "number" ? replyToSeq : msg.replyTo.seq;
        if (visibleFromSeq > 0 && rSeq > 0 && rSeq < visibleFromSeq) {
          return {
            ...msg,
            replyTo: {
              ...msg.replyTo,
              senderName: "",
              content: "",
              recalled: true,
            },
          };
        }
        return msg;
      };

      for (const ev of events) {
        const eventSeq = Number(ev.eventSeq ?? 0);
        const cur = this.sql.exec<{ last_event_seq: number }>(
          "SELECT last_event_seq FROM hub_channels WHERE channel_id = ?", channelId
        ).toArray()[0];
        if (eventSeq && cur && eventSeq <= cur.last_event_seq) continue;

        const snap = ev.snapshot as RoomSnapshot | undefined;
        if (snap) {
          this.ctx.storage.transactionSync(() => {
            this.applySnapshot(snap, eventSeq);
          });
        }

        const chRow = this.sql.exec<HubChannelRow>("SELECT * FROM hub_channels WHERE channel_id = ?", channelId).toArray()[0];
        const memberRows = this.sql.exec<HubMemberRow>("SELECT * FROM hub_members WHERE channel_id = ?", channelId).toArray();
        const activeMemberRows = memberRows.filter((m) => {
          const uid = actorUserId(m.actor_id);
          if (!uid || !isActiveOrgUser(uid)) return false;
          // R5-P0-03：非 DM 频道成员任期落后于当前组织任期时，立即停止广播与推送旧私密群消息
          if (chRow && chRow.kind !== "dm" && (m.member_epoch ?? 0) > 0) {
            const curEpoch = access.members[uid]?.memberEpoch ?? 1;
            if (curEpoch > (m.member_epoch ?? 0)) return false;
          }
          return true;
        });
        const userIds = activeMemberRows.map(m => actorUserId(m.actor_id)).filter((u): u is string => !!u);

        if (ev.kind === "message_new" && ev.message) {
          const msg = ev.message as ImMessage;
          const replyToSeq = typeof ev.replyToSeq === "number" ? ev.replyToSeq : msg.replyTo?.seq;
          for (const m of activeMemberRows) {
            const uid = actorUserId(m.actor_id);
            if (!uid) continue;
            if (m.visible_from_seq > 0 && msg.seq < m.visible_from_seq) continue;
            // P0-01：按收件人可见水位脱敏引用预览，防止 showHistory=false 新成员收到历史正文
            const scopedMsg = redactMessageFor(msg, m.visible_from_seq, replyToSeq);
            this.broadcastToUsers([uid], { type: "message_new", channelId, message: scopedMsg });
            if (chRow) {
              const summary = this.buildSummaryFor(chRow, m, access);
              this.broadcastToUsers([uid], { type: "channel_upsert", channel: summary });
              // R11-P1-02：离线/后台推送——仅限活跃组织成员、非本人、未静音；
              // 当用户没有任何前台聚焦客户端（例如桌面浏览器切到后台标签页）或被 @ 提及时，均推送移动端提醒
              const isMentioned = Array.isArray(ev.mentions) && (ev.mentions.includes("@all") || ev.mentions.includes(m.actor_id));
              if (uid !== ev.senderUserId && !m.muted && (isMentioned || (!this.hasActiveDesktop(uid) && !this.hasActiveClient(uid)))) {
                offlinePushes.push({
                  userId: uid,
                  kind: "im",
                  title: chRow.kind === "dm" ? scopedMsg.senderName : `${chRow.name} · ${scopedMsg.senderName}`,
                  body: scopedMsg.content ? scopedMsg.content.slice(0, 100) : (scopedMsg.attachments.length ? `[文件] ${scopedMsg.attachments[0].name}` : "新消息"),
                  channelId,
                });
              }
            }
          }
        } else if (ev.kind === "message_edited" && ev.message) {
          const msg = ev.message as ImMessage;
          const targetSeq = typeof ev.targetSeq === "number" ? ev.targetSeq : msg.seq;
          const replyToSeq = typeof ev.replyToSeq === "number" ? ev.replyToSeq : msg.replyTo?.seq;
          for (const m of activeMemberRows) {
            const uid = actorUserId(m.actor_id);
            if (!uid) continue;
            // P0-01：入群前的旧消息编辑绝不广播给 showHistory=false 的新成员
            if (m.visible_from_seq > 0 && targetSeq < m.visible_from_seq) continue;
            this.broadcastToUsers([uid], { type: "message_edited", channelId, message: redactMessageFor(msg, m.visible_from_seq, replyToSeq) });
            if (chRow) this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
          }
        } else if (ev.kind === "message_recalled") {
          const targetSeq = Number(ev.seq ?? 0);
          const mutationSeq = typeof ev.mutationSeq === "number" ? ev.mutationSeq : undefined;
          for (const m of activeMemberRows) {
            const uid = actorUserId(m.actor_id);
            if (!uid) continue;
            if (m.visible_from_seq > 0 && targetSeq > 0 && targetSeq < m.visible_from_seq) continue;
            this.broadcastToUsers([uid], {
              type: "message_recalled",
              channelId,
              msgId: String(ev.msgId),
              seq: targetSeq,
              recalledAt: Number(ev.recalledAt),
              recalledBy: String(ev.recalledBy),
              ...(mutationSeq !== undefined ? { mutationSeq } : {}),
            });
            if (chRow) this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
          }
        } else if (ev.kind === "reaction_updated") {
          const targetSeq = Number(ev.targetSeq ?? 0);
          const mutationSeq = typeof ev.mutationSeq === "number" ? ev.mutationSeq : undefined;
          for (const m of activeMemberRows) {
            const uid = actorUserId(m.actor_id);
            if (!uid) continue;
            if (m.visible_from_seq > 0 && targetSeq > 0 && targetSeq < m.visible_from_seq) continue;
            this.broadcastToUsers([uid], {
              type: "reaction_updated",
              channelId,
              msgId: String(ev.msgId),
              reactions: (ev.reactions ?? []) as ImReaction[],
              ...(mutationSeq !== undefined ? { mutationSeq } : {}),
            });
          }
        } else if (ev.kind === "read_updated") {
          const readerUid = actorUserId(String(ev.actorId ?? ""));
          const readerRow = memberRows.find(m => m.actor_id === ev.actorId);
          const unreadCount = chRow && readerRow
            ? Math.max(0, chRow.last_seq - Math.max(readerRow.read_seq, readerRow.visible_from_seq > 0 ? readerRow.visible_from_seq - 1 : 0))
            : 0;
          this.broadcastToUsers(userIds, {
            type: "read_updated",
            channelId,
            actorId: String(ev.actorId),
            readSeq: Number(ev.readSeq),
            ...(readerUid ? { unreadCount, mentionCount: unreadCount === 0 ? 0 : (readerRow?.mention_count ?? 0) } : {}),
          });
        } else if (ev.kind === "members_updated") {
          const removed: string[] = Array.isArray(ev.removedActors) ? ev.removedActors : [];
          for (const ra of removed) {
            const uid = actorUserId(ra);
            if (uid) this.broadcastToUsers([uid], { type: "channel_removed", channelId });
          }
          if (chRow) {
            for (const m of activeMemberRows) {
              const uid = actorUserId(m.actor_id);
              if (uid) this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
            }
          }
          this.broadcastToUsers(userIds, { type: "members_updated", channelId });
        } else if (ev.kind === "sync_channel" && chRow) {
          for (const m of activeMemberRows) {
            const uid = actorUserId(m.actor_id);
            if (uid) this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
          }
        } else if (ev.kind === "call_invite" && ev.call && ev.calleeUserId) {
          const callInfo = ev.call as ImIncomingCall;
          const calleeUid = String(ev.calleeUserId);
          this.rememberMeetingChannel(callInfo.meetingId, callInfo.channelId || channelId);
          // NEW-P1-01：恢复重投时过滤已过期的来电邀请，避免迟到响铃
          if (typeof callInfo.expiresAt === "number" && callInfo.expiresAt <= Date.now()) continue;
          if (!isActiveOrgUser(calleeUid)) continue;
          this.sql.exec(
            `INSERT INTO hub_ringing(meeting_id, channel_id, channel_name, caller_actor_id, caller_user_id, caller_name, callee_user_id, kind, expires_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(meeting_id) DO UPDATE SET expires_at=excluded.expires_at`,
            callInfo.meetingId, callInfo.channelId, callInfo.channelName,
            callInfo.callerActorId, callInfo.callerUserId, callInfo.callerName,
            calleeUid, callInfo.kind, callInfo.expiresAt,
          );
          this.broadcastToUsers([calleeUid], { type: "call_invite", call: callInfo });
          // Huddle 来电不受桌面前台焦点抑制，立刻触达移动端（iOS PushKit VoIP / Android FCM 高优数据）
          offlinePushes.push({
            userId: calleeUid,
            kind: "call_invite",
            title: callInfo.callerName,
            body: callInfo.kind === "direct_video" ? "邀请你进行视频通话" : "邀请你进行语音通话",
            channelId,
            meetingId: callInfo.meetingId,
            callKind: callInfo.kind,
            callerName: callInfo.callerName,
            expiresAt: callInfo.expiresAt,
          });
        } else if (ev.kind === "call_handled" && ev.meetingId) {
          const mid = String(ev.meetingId);
          this.rememberMeetingChannel(mid, channelId);
          const ringRow = this.sql.exec<{ callee_user_id: string }>(
            "SELECT callee_user_id FROM hub_ringing WHERE meeting_id = ?", mid
          ).toArray()[0];
          this.sql.exec("DELETE FROM hub_ringing WHERE meeting_id = ?", mid);
          const reason = (ev.reason ?? "ended") as "accepted" | "declined" | "missed" | "ended";
          const handledBySessionId = typeof ev.handledBySessionId === "string" && ev.handledBySessionId ? ev.handledBySessionId : undefined;
          const targetUsers = new Set<string>(userIds);
          const calleeUid = ev.calleeUserId ? String(ev.calleeUserId) : ringRow?.callee_user_id;
          if (calleeUid && isActiveOrgUser(calleeUid)) targetUsers.add(calleeUid);
          this.broadcastToUsers(targetUsers, {
            type: "call_handled",
            meetingId: mid,
            channelId,
            reason,
            ...(handledBySessionId ? { handledBySessionId } : {}),
          });
          // P1-12：停铃信号仅发往其他终端会话，避免误停刚刚接听成功的本机 CallKit
          if (calleeUid) {
            offlinePushes.push({
              userId: calleeUid,
              kind: "call_handled",
              title: "",
              body: "",
              channelId,
              meetingId: mid,
              reason,
              ...(handledBySessionId ? { excludeSessionId: handledBySessionId } : {}),
            });
          }
        } else if (ev.kind === "meeting_updated" && ev.meeting) {
          const summary = ev.meeting as ImMeetingSummary;
          this.rememberMeetingChannel(summary.id, channelId);
          this.broadcastToUsers(userIds, {
            type: "meeting_updated",
            channelId,
            meeting: summary,
          });
          if (chRow) {
            for (const m of activeMemberRows) {
              const uid = actorUserId(m.actor_id);
              if (uid) this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
            }
          }
        } else if (ev.kind === "meeting_ended" && ev.meetingId) {
          const mid = String(ev.meetingId);
          // R4-P1-01：会议结束后保留 1 小时映射，覆盖 LiveKit Token TTL 与 Webhook 重放窗口
          this.rememberMeetingChannel(mid, channelId, 3_600_000);
          const ringRow = this.sql.exec<{ callee_user_id: string }>(
            "SELECT callee_user_id FROM hub_ringing WHERE meeting_id = ?", mid
          ).toArray()[0];
          this.sql.exec("DELETE FROM hub_ringing WHERE meeting_id = ?", mid);
          this.broadcastToUsers(userIds, {
            type: "meeting_ended",
            channelId,
            meetingId: mid,
            status: (ev.status ?? "ended") as ImMeetingStatus,
          });
          if (ringRow?.callee_user_id) {
            offlinePushes.push({
              userId: ringRow.callee_user_id,
              kind: "call_handled",
              title: "",
              body: "",
              channelId,
              meetingId: mid,
              reason: "ended",
            });
          }
          if (chRow) {
            for (const m of activeMemberRows) {
              const uid = actorUserId(m.actor_id);
              if (uid) this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
            }
          }
        } else if (ev.kind === "screen_share_revoked" && ev.targetUserId) {
          const targetUid = String(ev.targetUserId);
          if (isActiveOrgUser(targetUid)) {
            this.broadcastToUsers([targetUid], {
              type: "screen_share_revoked",
              channelId,
              meetingId: String(ev.meetingId ?? ""),
              takenByActorId: String(ev.takenByActorId ?? ""),
              takenByName: String(ev.takenByName ?? ""),
            });
          }
        }
      }

      if (offlinePushes.length && orgId) {
        this.ctx.waitUntil(Promise.allSettled(offlinePushes.map(p =>
          call(userAgentStub(this.env, p.userId), "/internal/im-push", {
            orgId,
            channelId: p.channelId,
            kind: p.kind,
            title: p.title,
            body: p.body,
            ...(p.meetingId ? { meetingId: p.meetingId } : {}),
            ...(p.callKind ? { callKind: p.callKind } : {}),
            ...(p.callerName ? { callerName: p.callerName } : {}),
            ...(p.reason ? { reason: p.reason } : {}),
            ...(p.expiresAt ? { expiresAt: p.expiresAt } : {}),
            ...(p.excludeSessionId ? { excludeSessionId: p.excludeSessionId } : {}),
          }, { "x-user-id": p.userId })
        )));
      }
      return json({ ok: true });
    }

    if (path === "/internal/bot-stream") {
      const channelId = String(b.channelId ?? "");
      const rawUsers: string[] = Array.isArray(b.userIds) ? b.userIds.map(String).filter(Boolean) : [];
      const status = (b.status as ImBotRunStatus) || "running";
      const triggerSeq = typeof b.triggerSeq === "number" && Number.isFinite(b.triggerSeq) ? b.triggerSeq : 0;
      const messageId = typeof b.messageId === "string" && b.messageId ? b.messageId : undefined;
      if (channelId && rawUsers.length) {
        // R4-P0-01 / P0-05：done 与 aborted 帧严禁携带正文（正文只走经水位鉴权的 message_new）；
        // 运行中流式帧必须按 Hub 成员投影与 visible_from_seq 交集过滤，成员投影为空时 fail-closed 不降级广播
        const isTerminal = status === "aborted" || status === "done";
        let targetUsers = rawUsers;
        if (!isTerminal) {
          const memberRows = this.sql.exec<{ actor_id: string; visible_from_seq: number }>(
            "SELECT actor_id, visible_from_seq FROM hub_members WHERE channel_id = ?",
            channelId,
          ).toArray();
          if (memberRows.length === 0) {
            targetUsers = [];
          } else {
            const eligible = new Set(
              memberRows
                .filter((r) => !(triggerSeq > 0 && r.visible_from_seq > triggerSeq))
                .map((r) => r.actor_id),
            );
            targetUsers = rawUsers.filter((uid) => eligible.has(userActor(uid)));
          }
        }
        if (targetUsers.length) {
          this.broadcastToUsers(targetUsers, {
            type: "bot_stream",
            channelId,
            runId: String(b.runId ?? ""),
            botActorId: String(b.botActorId ?? ""),
            botName: String(b.botName ?? ""),
            botType: (b.botType as ImActorType) || actorTypeOf(String(b.botActorId ?? "")),
            text: isTerminal ? "" : String(b.text ?? ""),
            status,
            ...(messageId ? { messageId } : {}),
          });
        }
      }
      return json({ ok: true });
    }

    if (path === "/internal/bot-revoked") {
      const orgId = String(b.orgId ?? this.orgId);
      const botActorId = String(b.botActorId ?? "");
      const removeFromRooms = b.removeFromRooms === true;
      if (!orgId || !isBotActor(botActorId)) return json({ ok: true });
      const channels = this.sql.exec<{ channel_id: string }>(
        "SELECT DISTINCT channel_id FROM hub_members WHERE actor_id = ?",
        botActorId,
      ).toArray();
      for (const ch of channels) {
        await this.deliverRoomOp(orgId, ch.channel_id, "/internal/revoke-bot", {
          botActorId,
          removeFromRooms,
        });
      }
      return json({ ok: true });
    }

    if (path === "/internal/member-revoked") {
      const orgId = String(b.orgId ?? this.orgId);
      const userId = String(b.userId ?? "");
      if (!userId) return json({ ok: true });
      const rawRevokedEpoch = typeof b.revokedEpoch === "number" && Number.isFinite(b.revokedEpoch) && b.revokedEpoch > 0
        ? Math.floor(b.revokedEpoch)
        : null;
      // R5-P0-03：按组织任期代次（revokedEpoch）精确清理旧任期 WS、旧私密群授权、旧 RTC 与旧助理任务；
      // 即使成员已被恢复为新任期（memberEpoch > revokedEpoch），仍必须清理旧任期全部权限，同时保留新任期新建的连接与授权。
      let publicPresence = false;
      let curActive = false;
      let curEpoch = 0;
      if (orgId) {
        const cur = await this.verifyOrgMember(orgId, userId);
        publicPresence = cur.communication?.policy.directory==="all";
        curActive = cur.active;
        curEpoch = cur.memberEpoch ?? cur.members[userId]?.memberEpoch ?? (curActive ? 1 : 0);
      }
      const effectiveRevokedEpoch = rawRevokedEpoch !== null
        ? rawRevokedEpoch
        : (curActive ? Math.max(0, curEpoch - 1) : Number.MAX_SAFE_INTEGER);
      const sockets = this.ctx.getWebSockets(`u:${userId}`);
      let closedCount = 0;
      for (const ws of sockets) {
        const meta = ws.deserializeAttachment() as SocketMeta | null;
        const wsEpoch = typeof meta?.memberEpoch === "number" && meta.memberEpoch > 0 ? meta.memberEpoch : 1;
        if (wsEpoch <= effectiveRevokedEpoch) {
          this.sendToSocket(ws, { type: "revoked", reason: "你已离开该组织" });
          try { ws.close(4003, "member_revoked"); } catch {}
          closedCount++;
        }
      }
      if (publicPresence && closedCount > 0 && closedCount >= sockets.length) {
        this.broadcastAll({ type: "presence", userId, online: false });
      }
      if (!curActive || curEpoch <= effectiveRevokedEpoch) {
        this.sql.exec("DELETE FROM hub_ringing WHERE callee_user_id = ? OR caller_user_id = ?", userId, userId);
      }
      // 同步通知该用户及其对外助理所在的全部旧任期会话（群聊移出旧任期成员及 ua，所有旧任期活跃会议踢出，持久重试保障收敛）
      if (orgId && effectiveRevokedEpoch > 0) {
        const channels = this.sql.exec<{ channel_id: string }>(
          `SELECT DISTINCT c.channel_id FROM hub_members m JOIN hub_channels c ON c.channel_id = m.channel_id
           WHERE (
             (m.actor_id = ? AND (c.kind != 'dm' OR c.active_meeting_id IS NOT NULL))
             OR m.actor_id = ?
           ) AND COALESCE(m.member_epoch, 0) <= ?`,
          userActor(userId),
          userAssistantActor(userId),
          effectiveRevokedEpoch,
        ).toArray();
        for (const ch of channels) {
          await this.deliverRoomOp(orgId, ch.channel_id, "/internal/revoke-member", {
            userId,
            revokedEpoch: effectiveRevokedEpoch,
          });
        }
      }
      return json({ ok: true });
    }

    if (path === "/internal/resolve-meeting-channel") {
      const meetingId = String(b.meetingId ?? "");
      if (!meetingId) return json({ channelId: null });
      const activeRow = this.sql.exec<{ channel_id: string }>(
        "SELECT channel_id FROM hub_channels WHERE active_meeting_id = ? LIMIT 1",
        meetingId,
      ).toArray()[0];
      if (activeRow?.channel_id) return json({ channelId: activeRow.channel_id });
      const retainedRow = this.sql.exec<{ channel_id: string }>(
        "SELECT channel_id FROM hub_meeting_channels WHERE meeting_id = ? AND expires_at > ? LIMIT 1",
        meetingId, Date.now(),
      ).toArray()[0];
      return json({ channelId: retainedRow?.channel_id ?? null });
    }

    if (path === "/internal/session-revoked") {
      const sessionId = String(b.sessionId ?? "");
      const userId = String(b.userId ?? "");
      if (!sessionId) return json({ ok: true });
      let affectedUser = userId;
      for (const ws of this.ctx.getWebSockets(`s:${sessionId}`)) {
        const meta = (ws.deserializeAttachment() as SocketMeta | null);
        if (!affectedUser && meta?.userId) affectedUser = meta.userId;
        this.sendToSocket(ws, { type: "revoked", reason: "会话已退出" });
        try { ws.close(4001, "session_revoked"); } catch {}
      }
      // P1-06：按被撤销的 sessionId 精准清理其参会态（若该会话正在参会则踢出；不影响其他设备上已独立入会的会话）
      if (affectedUser && this.orgId) {
        const noOtherSockets = this.ctx.getWebSockets(`u:${affectedUser}`).length === 0;
        const activeRooms = this.sql.exec<{ channel_id: string }>(
          `SELECT DISTINCT c.channel_id FROM hub_members m JOIN hub_channels c ON c.channel_id = m.channel_id
           WHERE m.actor_id = ? AND c.active_meeting_id IS NOT NULL`,
          userActor(affectedUser),
        ).toArray();
        for (const r of activeRooms) {
          await this.deliverRoomOp(this.orgId, r.channel_id, "/internal/evict-meeting-user", {
            userId: affectedUser,
            sessionId,
            evictIfUnbound: noOtherSockets,
          });
        }
      }
      return json({ ok: true });
    }

    if (path === "/internal/roster-sync") {
      const orgId = String(b.orgId ?? this.orgId);
      if (!orgId) return json({ ok: true });
      this.rememberOrg(orgId);
      let deptsRes: { departments: DeptInfo[]; rosterVersion?: number } | null = null;
      try {
        deptsRes = await call<{ departments: DeptInfo[]; rosterVersion?: number }>(orgStub(this.env, orgId), "/internal/im-depts", {});
      } catch {
        return json({ ok: false, synced: 0 }, 503);
      }
      const depts = deptsRes.departments ?? [];
      const deptRosterVersion = Number(deptsRes.rosterVersion ?? b.rosterVersion ?? 0) || 0;
      const byId = new Map(depts.map(d => [d.id, d]));
      const bound = this.sql.exec<{ channel_id: string; dept_id: string; archived_at: number | null }>(
        "SELECT channel_id, dept_id, archived_at FROM hub_channels WHERE kind = 'dept' AND dept_id IS NOT NULL"
      ).toArray();
      for (const row of bound) {
        const dept = byId.get(row.dept_id);
        if (!dept) {
          // P1-06：部门被删除时归档并清空绑定部门群，避免幽灵群继续收发消息
          if (!row.archived_at) {
            await this.deliverRoomOp(orgId, row.channel_id, "/internal/sync-dept", {
              deptId: row.dept_id,
              memberIds: [],
              deptDeleted: true,
              deptRosterVersion,
            });
          }
          continue;
        }
        await this.deliverRoomOp(orgId, row.channel_id, "/internal/sync-dept", {
          deptId: row.dept_id,
          memberIds: dept.members,
          deptName: dept.name,
          deptRosterVersion,
        });
      }
      return json({ ok: true, synced: bound.length, rosterVersion: deptRosterVersion });
    }

    return fail("内部接口不存在", 404);
  }

  /** P1-06 / NEW-P0-03 / R3-P0-02 / R4-P0-05：跨 DO 撤权与同步调用持久化重试；sync-dept 直接以 Org 权威 rosterVersion 作为 op_version，防止慢批次拿到更大代次覆盖或误删新版本重试 */
  private async deliverRoomOp(orgId: string, channelId: string, path: string, body: Record<string, unknown>) {
    const opId = path === "/internal/sync-dept"
      ? `${channelId}:${path}`
      : `${channelId}:${path}:${JSON.stringify(body)}`.slice(0, 180);
    const authRosterVer = path === "/internal/sync-dept" ? Number(body.deptRosterVersion ?? 0) : 0;
    const myOpVersion = Number.isFinite(authRosterVer) && authRosterVer > 0 ? authRosterVer : this.nextOpVersion();
    try {
      await call(imRoomStub(this.env, orgId, channelId), path, body);
      // R4-P0-05：仅删除 op_version <= 权威版本 的同 opId 任务，绝不误删新版本失败重试项
      if (path === "/internal/sync-dept") {
        this.sql.exec("DELETE FROM hub_pending_ops WHERE id = ? AND op_version <= ?", opId, myOpVersion);
      }
    } catch (e) {
      console.error(`[org-hub] defer ${path} -> ${channelId}`, e);
      const now = Date.now();
      this.sql.exec(
        `INSERT INTO hub_pending_ops(id, org_id, channel_id, path, body_json, op_version, attempts, next_retry_at, created_at)
         VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           body_json=excluded.body_json,
           op_version=excluded.op_version,
           next_retry_at=excluded.next_retry_at
         WHERE excluded.op_version >= hub_pending_ops.op_version`,
        opId, orgId, channelId, path, JSON.stringify(body), myOpVersion, now + 5_000, now,
      );
      await this.ctx.storage.setAlarm(now + 5_000);
    }
  }

  async alarm() {
    const now = Date.now();
    this.sql.exec("DELETE FROM hub_ringing WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM hub_meeting_channels WHERE expires_at <= ?", now);
    const ops = this.sql.exec<{
      id: string; org_id: string; channel_id: string; path: string; body_json: string; op_version: number; attempts: number;
    }>(
      "SELECT id, org_id, channel_id, path, body_json, op_version, attempts FROM hub_pending_ops WHERE next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT 20",
      now,
    ).toArray();
    for (const op of ops) {
      try {
        let payload = JSON.parse(op.body_json) as Record<string, unknown>;
        let confirmedVer = op.op_version;
        // NEW-P0-03 / R4-P0-05：部门名单同步重试时绝不重放旧缓存名单，必须重新向 Org 读取最新权威名单与版本号
        if (op.path === "/internal/sync-dept") {
          const chMeta = this.sql.exec<{ dept_id: string | null }>(
            "SELECT dept_id FROM hub_channels WHERE channel_id = ?",
            op.channel_id,
          ).toArray()[0];
          const deptId = String(payload.deptId ?? chMeta?.dept_id ?? "");
          if (deptId) {
            const fresh = await call<{ departments: DeptInfo[]; rosterVersion?: number }>(
              orgStub(this.env, op.org_id),
              "/internal/im-depts",
              {},
            );
            const dept = (fresh.departments ?? []).find((d) => d.id === deptId);
            const freshVer = Number(fresh.rosterVersion ?? 0) || 0;
            if (freshVer > confirmedVer) confirmedVer = freshVer;
            payload = dept
              ? { deptId, memberIds: dept.members, deptName: dept.name, deptRosterVersion: freshVer }
              : { deptId, memberIds: [], deptDeleted: true, deptRosterVersion: freshVer };
          }
        }
        await call(imRoomStub(this.env, op.org_id, op.channel_id), op.path, payload);
        this.sql.exec("DELETE FROM hub_pending_ops WHERE id = ? AND op_version <= ?", op.id, confirmedVer);
      } catch {
        const nextAttempts = op.attempts + 1;
        // R4-P0-05 / P1-13：保留失败撤权/同步任务并以 5 分钟封顶持续对账，绝不静默丢弃
        const delay = Math.min(300_000, 5_000 * Math.pow(2, Math.min(nextAttempts, 6)));
        this.sql.exec(
          "UPDATE hub_pending_ops SET attempts = ?, next_retry_at = ? WHERE id = ? AND op_version = ?",
          nextAttempts, now + delay, op.id, op.op_version,
        );
      }
    }
    const next = this.sql.exec<{ t: number | null }>("SELECT MIN(next_retry_at) t FROM hub_pending_ops").one().t;
    if (next) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, next));
  }

  // MARK: HTTP API

  private async handleApi(req: Request, url: URL): Promise<Response> {
    const match = /^\/api\/o\/([^/]+)\/im(.*)$/.exec(url.pathname);
    if (!match) return fail("路径无效", 404);
    const orgId = decodeURIComponent(match[1]);
    const rest = match[2];
    const seg = rest.split("/").filter(Boolean).map(decodeURIComponent);
    const caller = callerFrom(req);
    if (!caller.userId) return fail("未登录", 401);

    const access = await this.verifyOrgMember(orgId, caller.userId);
    if (!access.active) return fail("你已不是该组织成员", 403);
    this.rememberOrg(orgId);
    const m = req.method;

    // GET /api/o/:orgId/im/rtc-status（仅返回是否已配置与提供方类型，绝不暴露密钥）
    if (seg.length === 1 && seg[0] === "rtc-status" && m === "GET") {
      const res = await call<{ config: ResolvedRtcConfig | null }>(orgStub(this.env, orgId), "/internal/rtc-config", {})
        .catch(() => ({ config: null }));
      return json({
        configured: !!res.config,
        provider: res.config?.provider ?? null,
        source: res.config?.source ?? null,
      });
    }

    // GET /api/o/:orgId/im/channels
    if (seg.length === 1 && seg[0] === "channels" && m === "GET") {
      const { channels, totalUnread } = this.listForUser(caller.userId, access);
      return json({
        channels,
        onlineUserIds: access.communication?.policy.directory==="all" ? this.onlineUserIds() : [],
        totalUnread,
        ringing: this.ringingForUser(caller.userId),
      });
    }

    // POST /api/o/:orgId/im/channels（建 1:1 私聊[人/组织助手/同事助理] / 自建群 / 部门群）
    if (seg.length === 1 && seg[0] === "channels" && m === "POST") {
      const b = await req.json<any>().catch(() => ({}));
      const kind = String(b.kind ?? "group") as ImChannelKind;
      const meActor = userActor(caller.userId);

      if (kind === "dm") {
        const rawPeerActor = typeof b.peerActorId === "string" ? b.peerActorId.trim() : "";
        const rawPeerUser = typeof b.peerUserId === "string" ? b.peerUserId.trim() : "";
        let peerActor = "";
        let peerType: ImActorType = "user";

        const target=rawPeerActor || userActor(rawPeerUser);
        if (!mayContact(access.communication,caller.userId,target,b.forCall===true?"calls":"directMessages"))
          return fail("组织限制此联系，请在通讯录查看授权",403);
        if (rawPeerActor.startsWith("bot:")) {
          const bid = actorBotId(rawPeerActor)!;
          if (!access.bots?.[bid]?.enabled) return fail("组织助手不存在或未启用", 404);
          peerActor = rawPeerActor;
          peerType = "org_bot";
        } else if (rawPeerActor.startsWith("ua:")) {
          const ownerUid = actorAssistantOwnerId(rawPeerActor)!;
          // D9：禁止和自己的对外助理新建私聊（应进入配置与待确认收件箱）
          if (ownerUid === caller.userId) return fail("不能与自己的对外助理建私聊，请在助理配置中管理或前往「助理」Tab", 400);
          if (access.members[ownerUid]?.status !== "active" || !access.memberAssistants?.[ownerUid]?.enabled) {
            return fail("对方尚未开启对外助理", 404);
          }
          peerActor = rawPeerActor;
          peerType = "user_assistant";
        } else {
          const peerId = rawPeerActor.startsWith("u:") ? rawPeerActor.slice(2) : rawPeerUser;
          if (!peerId) return fail("请选择要私聊的成员");
          if (access.members[peerId]?.status !== "active") return fail("对方不是组织活跃成员", 404);
          peerActor = userActor(peerId);
          peerType = "user";
        }

        if (!mayContact(access.communication,caller.userId,peerActor,b.forCall===true?"calls":"directMessages"))
          return fail("组织限制此联系，请在通讯录查看授权",403);
        const isSelfDm = peerType === "user" && peerActor === meActor;
        const dmKey = dmKeyFor(meActor, peerActor);
        const existing = this.sql.exec<HubChannelRow>("SELECT * FROM hub_channels WHERE dm_key = ?", dmKey).toArray()[0];
        if (existing) {
          const meRow = this.sql.exec<HubMemberRow>(
            "SELECT * FROM hub_members WHERE channel_id = ? AND actor_id = ?", existing.channel_id, meActor
          ).toArray()[0];
          if (meRow) return json({ channel: this.buildSummaryFor(existing, meRow, access), existed: true });
        }
        // P1-03：确定性频道 ID，避免并发建 DM 产生孤立 DO 或撞唯一约束
        const chId = await deterministicChannelId("dm-", `${orgId}:${dmKey}`);
        const epochOf = (actorId: string): number => {
          const uid = actorUserId(actorId) ?? actorAssistantOwnerId(actorId);
          return uid ? (access.members[uid]?.memberEpoch ?? 1) : 0;
        };
        const initMembers = isSelfDm
          ? [{ actorId: meActor, actorType: "user" as ImActorType, role: "member" as ImMemberRole, memberEpoch: epochOf(meActor) }]
          : [
              { actorId: meActor, actorType: "user" as ImActorType, role: "member" as ImMemberRole, memberEpoch: epochOf(meActor) },
              { actorId: peerActor, actorType: peerType, role: (isBotActor(peerActor) ? "bot" : "member") as ImMemberRole, memberEpoch: epochOf(peerActor) },
            ];
        const initRes = await call<{ snapshot: RoomSnapshot; existed?: boolean; initEventSeq?: number }>(imRoomStub(this.env, orgId, chId), "/internal/init", {
          orgId,
          channelId: chId,
          kind: "dm",
          dmKey,
          name: "",
          createdBy: caller.userId,
          members: initMembers,
        });
        const initSeq = !initRes.existed ? Number(initRes.initEventSeq ?? 0) : 0;
        const applied = this.ctx.storage.transactionSync(() => this.applySnapshot(initRes.snapshot, initSeq));
        const chRow = this.sql.exec<HubChannelRow>("SELECT * FROM hub_channels WHERE channel_id = ?", chId).one();
        if (!initRes.existed && applied) {
          // NEW-P1-02：仅当本次快照真正推进投影时广播 channel_upsert，若 Room outbox 已先到达则不重复或倒退
          const mRows = this.sql.exec<HubMemberRow>("SELECT * FROM hub_members WHERE channel_id = ?", chId).toArray();
          for (const m of mRows) {
            const uid = actorUserId(m.actor_id);
            if (uid && access.members[uid]?.status === "active") {
              this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
            }
          }
        }
        const meRow = this.sql.exec<HubMemberRow>("SELECT * FROM hub_members WHERE channel_id = ? AND actor_id = ?", chId, meActor).one();
        return json({ channel: this.buildSummaryFor(chRow, meRow, access), existed: !!initRes.existed }, initRes.existed ? 200 : 201);
      }

      if (kind === "dept") {
        const deptId = String(b.deptId ?? "").trim();
        if (!deptId) return fail("缺少部门 ID");
        const deptsRes = await call<{ departments: DeptInfo[]; rosterVersion?: number }>(orgStub(this.env, orgId), "/internal/im-depts", {});
        const depts = deptsRes.departments ?? [];
        const deptRosterVersion = Number(deptsRes.rosterVersion ?? 0) || 0;
        const dept = depts.find(d => d.id === deptId);
        if (!dept) return fail("部门不存在", 404);
        const inDept = dept.members.includes(caller.userId);
        if (!inDept && !isAdmin(access.role as OrgRole)) return fail("你不在该部门中", 403);

        const existing = this.sql.exec<HubChannelRow>("SELECT * FROM hub_channels WHERE dept_id = ?", deptId).toArray()[0];
        if (existing) {
          await call(imRoomStub(this.env, orgId, existing.channel_id), "/internal/sync-dept", {
            deptId,
            memberIds: dept.members,
            deptName: dept.name,
            deptRosterVersion,
          });
          const refreshed = this.sql.exec<HubChannelRow>("SELECT * FROM hub_channels WHERE channel_id = ?", existing.channel_id).one();
          const meRow = this.sql.exec<HubMemberRow>(
            "SELECT * FROM hub_members WHERE channel_id = ? AND actor_id = ?", existing.channel_id, meActor
          ).toArray()[0];
          if (!meRow) return fail("你不是该部门群成员", 403);
          return json({ channel: this.buildSummaryFor(refreshed, meRow, access), existed: true });
        }

        const uniqueUsers = [...new Set(dept.members.filter(u => access.members[u]?.status === "active"))];
        if (!uniqueUsers.length) return fail("该部门暂无活跃成员", 400);
        // P1-03：部门群使用确定性频道 ID，并发建群自动收敛到同一个 ImRoom DO
        const chId = await deterministicChannelId("dept-", `${orgId}:${deptId}`);
        const initRes = await call<{ snapshot: RoomSnapshot; existed?: boolean; initEventSeq?: number }>(imRoomStub(this.env, orgId, chId), "/internal/init", {
          orgId,
          channelId: chId,
          kind: "dept",
          deptId,
          deptRosterVersion,
          name: dept.name,
          createdBy: caller.userId,
          members: uniqueUsers.map(u => ({
            actorId: userActor(u),
            actorType: "user",
            role: u === caller.userId ? "owner" : "member",
            memberEpoch: access.members[u]?.memberEpoch ?? 1,
          })),
        });
        const initSeq = !initRes.existed ? Number(initRes.initEventSeq ?? 0) : 0;
        const applied = this.ctx.storage.transactionSync(() => this.applySnapshot(initRes.snapshot, initSeq));
        if (!initRes.existed) this.audit(orgId, caller.userId, "im.dept_group.create", chId, dept.name);
        const chRow = this.sql.exec<HubChannelRow>("SELECT * FROM hub_channels WHERE channel_id = ?", chId).one();
        if (!initRes.existed && applied) {
          const mRows = this.sql.exec<HubMemberRow>("SELECT * FROM hub_members WHERE channel_id = ?", chId).toArray();
          for (const m of mRows) {
            const uid = actorUserId(m.actor_id);
            if (uid && access.members[uid]?.status === "active") {
              this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
            }
          }
        }
        const meRow = this.sql.exec<HubMemberRow>("SELECT * FROM hub_members WHERE channel_id = ? AND actor_id = ?", chId, meActor).toArray()[0];
        if (!meRow) return json({ ok: true, id: chId }, initRes.existed ? 200 : 201);
        return json({ channel: this.buildSummaryFor(chRow, meRow, access), existed: !!initRes.existed }, initRes.existed ? 200 : 201);
      }

      if (kind === "group") {
        const name = String(b.name ?? "").trim().slice(0, IM_MAX_GROUP_NAME);
        if (!name) return fail("请填写群聊名称");
        const rawIds: string[] = Array.isArray(b.memberIds) ? b.memberIds.map(String) : [];
        const rawBotActors: string[] = Array.isArray(b.actorIds) ? [...new Set<string>(b.actorIds.map(String))] : [];
        if ([...rawIds.map(userActor),...rawBotActors].some(id=>!mayContact(access.communication,caller.userId,id,"directMessages")))
          return fail("组织限制此联系，请在通讯录查看授权",403);
        const uniqueUsers = [...new Set([caller.userId, ...rawIds])].filter(u => access.members[u]?.status === "active");
        const initMembers: { actorId: string; actorType: ImActorType; role: ImMemberRole; memberEpoch?: number }[] = uniqueUsers.map(u => ({
          actorId: userActor(u),
          actorType: "user",
          role: u === caller.userId ? "owner" : "member",
          memberEpoch: access.members[u]?.memberEpoch ?? 1,
        }));
        for (const aid of rawBotActors) {
          const bid = actorBotId(aid);
          if (bid && access.bots?.[bid]?.enabled) {
            initMembers.push({ actorId: aid, actorType: "org_bot", role: "bot", memberEpoch: 0 });
            continue;
          }
          const ownerUid = actorAssistantOwnerId(aid);
          if (ownerUid && access.members[ownerUid]?.status === "active" && access.memberAssistants?.[ownerUid]?.enabled) {
            initMembers.push({ actorId: aid, actorType: "user_assistant", role: "bot", memberEpoch: access.members[ownerUid]?.memberEpoch ?? 1 });
          }
        }
        if (initMembers.length > IM_MAX_GROUP_MEMBERS) return fail(`群成员不能超过 ${IM_MAX_GROUP_MEMBERS} 人`);
        const chId = randomId("ch-", 16);
        const initRes = await call<{ snapshot: RoomSnapshot; existed?: boolean; initEventSeq?: number }>(imRoomStub(this.env, orgId, chId), "/internal/init", {
          orgId,
          channelId: chId,
          kind: "group",
          name,
          createdBy: caller.userId,
          members: initMembers,
        });
        const initSeq = !initRes.existed ? Number(initRes.initEventSeq ?? 0) : 0;
        const applied = this.ctx.storage.transactionSync(() => this.applySnapshot(initRes.snapshot, initSeq));
        const chRow = this.sql.exec<HubChannelRow>("SELECT * FROM hub_channels WHERE channel_id = ?", chId).one();
        if (!initRes.existed && applied) {
          const mRows = this.sql.exec<HubMemberRow>("SELECT * FROM hub_members WHERE channel_id = ?", chId).toArray();
          for (const m of mRows) {
            const uid = actorUserId(m.actor_id);
            if (uid && access.members[uid]?.status === "active") {
              this.broadcastToUsers([uid], { type: "channel_upsert", channel: this.buildSummaryFor(chRow, m, access) });
            }
          }
        }
        const meRow = this.sql.exec<HubMemberRow>("SELECT * FROM hub_members WHERE channel_id = ? AND actor_id = ?", chId, meActor).one();
        return json({ channel: this.buildSummaryFor(chRow, meRow, access), existed: false }, 201);
      }

      return fail("不支持的会话类型");
    }

    // 严格 D8 治理（P0-04）：管理员仅可查看和归档「部门绑定群」或「本人已是成员的群」，严禁枚举或干预非成员私密群与任何 1:1 私聊
    if (seg.length === 2 && seg[0] === "admin" && seg[1] === "channels" && m === "GET") {
      if (!isAdmin(access.role as OrgRole)) return fail("需要组织管理员权限", 403);
      const adminActor = userActor(caller.userId);
      const rows = this.sql.exec<HubChannelRow>(
        `SELECT c.* FROM hub_channels c
         WHERE c.kind = 'dept'
            OR (c.kind = 'group' AND EXISTS (SELECT 1 FROM hub_members m WHERE m.channel_id = c.channel_id AND m.actor_id = ?))
         ORDER BY c.last_msg_at DESC, c.created_at DESC`,
        adminActor,
      ).toArray();
      const channels: ImAdminChannelSummary[] = rows.map(r => ({
        id: r.channel_id,
        kind: r.kind as "group" | "dept",
        name: r.name,
        deptId: r.dept_id,
        memberCount: r.member_count,
        createdBy: r.created_by,
        createdAt: r.created_at,
        lastMsgAt: r.last_msg_at,
        archivedAt: r.archived_at,
      }));
      return json({ channels });
    }

    if (seg.length === 4 && seg[0] === "admin" && seg[1] === "channels" && seg[3] === "archive" && m === "POST") {
      if (!isAdmin(access.role as OrgRole)) return fail("需要组织管理员权限", 403);
      const adminActor = userActor(caller.userId);
      const chId = seg[2];
      const ch = this.sql.exec<HubChannelRow>("SELECT * FROM hub_channels WHERE channel_id = ?", chId).toArray()[0];
      if (!ch || ch.kind === "dm") return fail("群组不存在", 404);
      if (ch.kind === "group") {
        const isMember = this.sql.exec(
          "SELECT 1 FROM hub_members WHERE channel_id = ? AND actor_id = ?", chId, adminActor
        ).toArray().length > 0;
        if (!isMember) return fail("群组不存在", 404);
      }
      const res = await call<{ ok: boolean; archivedAt: number }>(
        imRoomStub(this.env, orgId, chId),
        "/internal/admin-archive",
        { actor: caller.userId }
      );
      this.audit(
        orgId,
        caller.userId,
        "im.group.archive",
        ch.kind === "dept" ? chId : "private-group",
        ch.kind === "dept" ? ch.name : "private-group",
      );
      return json(res);
    }

    return fail("接口不存在", 404);
  }
}
