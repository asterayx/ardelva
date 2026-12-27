// 单个 IM 会话（1:1 私聊 / 群聊 / 部门群）的 Durable Object：消息、成员可见水位、附件与单会话检索的唯一权威来源（SSOT）。
// 严格遵循隐私铁律：任何读取消息、搜索、下载附件的接口均校验调用方在 room_members 中，组织管理员无隐含旁路读权。
import { DurableObject } from "cloudflare:workers";
import type { Env, Provider } from "../types";
import { configureNetGuard } from "../netguard";
import { isAdmin } from "../org/model";
import { call, callerFrom, orgStub, randomId, userAgentStub, type Caller } from "../org/stubs";
import type { ResolvedRtcConfig, RtcClientPlatform } from "../rtc/adapter";
import { createRtcAdapter } from "../rtc/livekit";
import { runImBotTurn, type ImBotHistoryEntry } from "./botRunner";
import { orgHubStub } from "./stubs";
import {
  IM_MAX_ANNOUNCEMENT,
  IM_MAX_FILE_BYTES,
  IM_MAX_GROUP_MEMBERS,
  IM_MAX_GROUP_NAME,
  IM_MAX_MESSAGE_CHARS,
  IM_MEETING_HEARTBEAT_TTL_MS,
  IM_RING_TIMEOUT_MS,
  actorAssistantOwnerId,
  actorBotId,
  actorTypeOf,
  actorUserId,
  canRecallMessage,
  isBotActor,
  resolveTriggeredBots,
  userActor,
  userAssistantActor,
  type FreeBusySlot,
  type ImActorType,
  type ImAttachment,
  type ImBotRunStatus,
  type ImChannelKind,
  type ImChannelSummary,
  type ImClientPlatform,
  type ImIncomingCall,
  type ImMeetingKind,
  type ImMeetingParticipant,
  type ImMeetingParticipantState,
  type ImMeetingStatus,
  type ImMeetingSummary,
  type ImMember,
  type ImMemberRole,
  type ImMessage,
  type ImMessageKind,
  type ImReaction,
  type ImReplyPreview,
} from "./types";

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (error: string, status = 400) => json({ error }, status);

const SAFE_INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

type MemberRow = {
  actor_id: string;
  actor_type: ImActorType;
  owner_user_id: string | null;
  role: ImMemberRole;
  visible_from_seq: number;
  read_seq: number;
  pinned: number;
  muted: number;
  joined_at: number;
};

type MessageRow = {
  seq: number;
  id: string;
  client_msg_id: string | null;
  sender_id: string;
  sender_type: ImActorType;
  reply_to_id: string | null;
  kind: ImMessageKind;
  content: string;
  mentions_json: string;
  attachments_json: string;
  bot_hop: number;
  created_at: number;
  edited_at: number | null;
  recalled_at: number | null;
  recalled_by: string | null;
};

type FileRow = {
  id: string;
  r2_key: string;
  name: string;
  mime: string;
  size: number;
  uploaded_by: string;
  created_at: number;
};

type MeetingRow = {
  id: string;
  kind: ImMeetingKind;
  provider_kind: "livekit";
  started_by: string;
  status: ImMeetingStatus;
  screen_sharer_id: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  summary_note_ref: string | null;
};

type MeetingParticipantRow = {
  meeting_id: string;
  actor_id: string;
  state: ImMeetingParticipantState;
  joined_at: number | null;
  left_at: number | null;
  last_seen: number | null;
};

type BotRunRow = {
  id: string;
  trigger_msg_id: string;
  trigger_user_id: string;
  bot_actor_id: string;
  bot_hop: number;
  status: ImBotRunStatus;
  reply_msg_id: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
};

export interface OrgAccessResult {
  active: boolean;
  role: string | null;
  rosterVersion: string;
  members: Record<string, { name: string; email: string | null; status: string }>;
  bots?: Record<string, { id: string; name: string; enabled: boolean }>;
  memberAssistants?: Record<string, {
    userId: string;
    ownerName: string;
    displayName: string;
    enabled: boolean;
    allowFreeBusy: boolean;
    allowInboxCapture: boolean;
  }>;
}

function previewText(kind: ImMessageKind, content: string, attachments: ImAttachment[], recalled: boolean): string {
  if (recalled) return "撤回了一条消息";
  const text = content.replace(/\s+/g, " ").trim();
  if (text) return text.slice(0, 120);
  if (attachments.length) return `[文件] ${attachments[0].name}`.slice(0, 120);
  if (kind === "call_card") return "通话记录";
  if (kind === "ai_card") return "助手回执";
  return kind === "system" ? "系统消息" : "";
}

function formatDurationText(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

function sanitizeFileName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, "_").trim();
  return (cleaned || "file").slice(0, 180);
}

export class ImRoom extends DurableObject<Env> {
  private sql: SqlStorage;
  private ftsReady = false;
  private botQueueRunning = false;
  private activeBotAbort: { runId: string; botActorId: string; controller: AbortController } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    configureNetGuard(env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS room_members (
        actor_id TEXT PRIMARY KEY,
        actor_type TEXT NOT NULL,
        owner_user_id TEXT,
        role TEXT NOT NULL,
        visible_from_seq INTEGER NOT NULL DEFAULT 0,
        read_seq INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        muted INTEGER NOT NULL DEFAULT 0,
        joined_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        client_msg_id TEXT,
        sender_id TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        reply_to_id TEXT,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        bot_hop INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        edited_at INTEGER,
        recalled_at INTEGER,
        recalled_by TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS room_client_dedup
        ON room_messages(sender_id, client_msg_id) WHERE client_msg_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS room_reactions (
        msg_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        emoji TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (msg_id, actor_id, emoji)
      );
      CREATE INDEX IF NOT EXISTS room_reactions_msg ON room_reactions(msg_id);
      CREATE TABLE IF NOT EXISTS room_files (
        id TEXT PRIMARY KEY,
        r2_key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_meetings (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        provider_kind TEXT NOT NULL DEFAULT 'livekit',
        started_by TEXT NOT NULL,
        status TEXT NOT NULL,
        screen_sharer_id TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        summary_note_ref TEXT
      );
      CREATE INDEX IF NOT EXISTS room_meetings_status ON room_meetings(status, created_at);
      CREATE TABLE IF NOT EXISTS room_meeting_participants (
        meeting_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        state TEXT NOT NULL,
        joined_at INTEGER,
        left_at INTEGER,
        last_seen INTEGER,
        PRIMARY KEY (meeting_id, actor_id)
      );
      CREATE TABLE IF NOT EXISTS room_bot_runs (
        id TEXT PRIMARY KEY,
        trigger_msg_id TEXT NOT NULL,
        trigger_user_id TEXT NOT NULL,
        bot_actor_id TEXT NOT NULL,
        bot_hop INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        reply_msg_id TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS room_bot_runs_status ON room_bot_runs(status, created_at ASC);
      CREATE TABLE IF NOT EXISTS room_hub_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        payload TEXT NOT NULL
      );
    `);
    try {
      this.sql.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS room_messages_fts USING fts5(
          content, tokenize='unicode61'
        );
      `);
      this.ftsReady = true;
    } catch {
      this.ftsReady = false;
    }
  }

  private meta(key: string): string {
    return this.sql.exec<{ value: string }>("SELECT value FROM room_meta WHERE key = ?", key).toArray()[0]?.value ?? "";
  }
  private setMeta(key: string, value: string) {
    this.sql.exec("INSERT INTO room_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, value);
  }

  private get orgId() { return this.meta("org_id"); }
  private get channelId() { return this.meta("id"); }
  private get kind(): ImChannelKind { return (this.meta("kind") || "group") as ImChannelKind; }
  private get allowBotRelay(): boolean { return this.meta("allow_bot_relay") === "1"; }
  private get initialized() { return !!this.meta("id"); }

  private lastSeq(): number {
    return this.sql.exec<{ s: number }>("SELECT COALESCE(MAX(seq), 0) s FROM room_messages").one().s;
  }

  private enqueueHub(payload: Record<string, unknown>) {
    this.sql.exec("INSERT INTO room_hub_outbox(payload) VALUES(?)", JSON.stringify(payload));
  }

  private async flushHub() {
    if (!this.orgId || !this.env.ORG_HUB) return;
    const hub = orgHubStub(this.env, this.orgId);
    for (;;) {
      const batch = this.sql.exec<{ seq: number; payload: string }>(
        "SELECT seq, payload FROM room_hub_outbox ORDER BY seq LIMIT 50"
      ).toArray();
      if (!batch.length) return;
      try {
        await call(hub, "/internal/room-event", {
          orgId: this.orgId,
          channelId: this.channelId,
          events: batch.map(b => ({ eventSeq: b.seq, ...JSON.parse(b.payload) })),
        });
        this.sql.exec("DELETE FROM room_hub_outbox WHERE seq <= ?", batch[batch.length - 1].seq);
      } catch (e) {
        console.error("[im-room] flushHub failed", e);
        const cur = await this.ctx.storage.getAlarm();
        if (!cur || cur > Date.now() + 10_000) await this.ctx.storage.setAlarm(Date.now() + 5_000);
        return;
      }
      if (batch.length < 50) return;
    }
  }

  async alarm() {
    await this.flushHub();
    if (!this.initialized) return;
    const now = Date.now();
    const active = this.activeMeetingRow();
    if (active) {
      const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
        active: false, role: null, rosterVersion: "0", members: {},
      }));
      if (active.status === "ringing" && now >= active.created_at + this.ringTimeoutMs()) {
        await this.finishMeeting(active, "missed", active.started_by, "未接通话", access.members);
      } else if (active.status === "active") {
        const staleBefore = now - IM_MEETING_HEARTBEAT_TTL_MS;
        let changed = false;
        this.ctx.storage.transactionSync(() => {
          const joined = this.meetingParticipants(active.id).filter((p) => p.state === "joined");
          for (const p of joined) {
            const seen = p.last_seen ?? p.joined_at ?? active.created_at;
            if (seen <= staleBefore) {
              this.sql.exec(
                "UPDATE room_meeting_participants SET state = 'left', left_at = ? WHERE meeting_id = ? AND actor_id = ?",
                now, active.id, p.actor_id,
              );
              if (active.screen_sharer_id === p.actor_id) {
                this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", active.id);
              }
              changed = true;
            }
          }
        });
        if (changed) {
          const refreshed = this.meetingById(active.id);
          const stillJoined = this.meetingParticipants(active.id).filter((p) => p.state === "joined");
          if (refreshed && stillJoined.length === 0) {
            const dur = formatDurationText(now - (refreshed.started_at ?? refreshed.created_at));
            await this.finishMeeting(refreshed, "ended", refreshed.started_by, `通话已结束 · 时长 ${dur}`, access.members);
          } else if (refreshed) {
            this.enqueueHub({
              kind: "meeting_updated",
              meeting: this.serializeMeeting(refreshed, access.members),
              snapshot: this.hubSnapshot(),
            });
            await this.flushHub();
          }
        }
      }
    }
    await this.scheduleNextAlarm();
  }

  private ringTimeoutMs(): number {
    const raw = Number((this.env as unknown as Record<string, string | undefined>).IM_RING_TIMEOUT_MS);
    if (Number.isFinite(raw) && raw >= 500 && raw <= 120_000) return raw;
    return IM_RING_TIMEOUT_MS;
  }

  private roomNameFor(meetingId: string): string {
    return `${this.orgId}:${meetingId}`;
  }

  private async rtcConfig(): Promise<ResolvedRtcConfig | null> {
    if (!this.orgId || !this.env.ORG) return null;
    const res = await call<{ config: ResolvedRtcConfig | null }>(orgStub(this.env, this.orgId), "/internal/rtc-config", {});
    return res.config ?? null;
  }

  private meetingById(id: string): MeetingRow | null {
    return this.sql.exec<MeetingRow>("SELECT * FROM room_meetings WHERE id = ?", id).toArray()[0] ?? null;
  }

  private activeMeetingRow(): MeetingRow | null {
    return this.sql.exec<MeetingRow>(
      "SELECT * FROM room_meetings WHERE status IN ('ringing', 'active') ORDER BY created_at DESC LIMIT 1"
    ).toArray()[0] ?? null;
  }

  private meetingParticipants(meetingId: string): MeetingParticipantRow[] {
    return this.sql.exec<MeetingParticipantRow>(
      "SELECT * FROM room_meeting_participants WHERE meeting_id = ? ORDER BY COALESCE(joined_at, 0) ASC",
      meetingId,
    ).toArray();
  }

  private activeMeetingBrief(): { activeMeetingId: string | null; activeMeetingCount: number; activeMeetingKind: ImMeetingKind | null } {
    const active = this.activeMeetingRow();
    if (!active) return { activeMeetingId: null, activeMeetingCount: 0, activeMeetingKind: null };
    const joinedCount = this.meetingParticipants(active.id).filter((p) => p.state === "joined").length;
    return {
      activeMeetingId: active.id,
      activeMeetingCount: joinedCount,
      activeMeetingKind: active.kind,
    };
  }

  private serializeMeeting(m: MeetingRow, names: OrgAccessResult["members"]): ImMeetingSummary {
    const participants: ImMeetingParticipant[] = this.meetingParticipants(m.id).map((p) => ({
      actorId: p.actor_id,
      userId: actorUserId(p.actor_id),
      name: this.nameOf(p.actor_id, names),
      state: p.state,
      joinedAt: p.joined_at,
      leftAt: p.left_at,
      lastSeen: p.last_seen,
    }));
    return {
      id: m.id,
      channelId: this.channelId,
      orgId: this.orgId,
      kind: m.kind,
      providerKind: m.provider_kind,
      startedBy: m.started_by,
      startedByName: this.nameOf(m.started_by, names),
      status: m.status,
      screenSharerId: m.screen_sharer_id,
      screenSharerName: m.screen_sharer_id ? this.nameOf(m.screen_sharer_id, names) : null,
      createdAt: m.created_at,
      startedAt: m.started_at,
      endedAt: m.ended_at,
      summaryNoteRef: m.summary_note_ref,
      participants,
    };
  }

  private async scheduleNextAlarm() {
    const now = Date.now();
    let target: number | null = null;
    const outboxCount = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM room_hub_outbox").one().n;
    if (outboxCount > 0) target = now + 5_000;
    const active = this.activeMeetingRow();
    if (active) {
      if (active.status === "ringing") {
        const ringAt = active.created_at + this.ringTimeoutMs();
        target = target === null ? ringAt : Math.min(target, ringAt);
      } else if (active.status === "active") {
        const joined = this.meetingParticipants(active.id).filter((p) => p.state === "joined");
        const earliest = joined.reduce((acc, p) => Math.min(acc, p.last_seen ?? p.joined_at ?? active.created_at), now);
        const sweepAt = Math.max(now + 10_000, earliest + IM_MEETING_HEARTBEAT_TTL_MS + 1_000);
        target = target === null ? sweepAt : Math.min(target, sweepAt);
      }
    }
    if (target !== null) {
      await this.ctx.storage.setAlarm(Math.max(now + 200, target));
    }
  }

  private insertCallCardMessage(senderActor: string, content: string, now: number, names: OrgAccessResult["members"]): ImMessage {
    const msgId = randomId("m-", 16);
    this.sql.exec(
      `INSERT INTO room_messages(id, sender_id, sender_type, kind, content, created_at)
       VALUES(?, ?, 'user', 'call_card', ?, ?)`,
      msgId, senderActor, content, now,
    );
    const row = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).one();
    return this.hydrateMessages([row], 0, names)[0];
  }

  private async finishMeeting(
    meeting: MeetingRow,
    status: "ended" | "missed" | "declined",
    actorId: string,
    cardText: string,
    names: OrgAccessResult["members"],
    deleteRemote = true,
  ) {
    const now = Date.now();
    const wasRinging = meeting.status === "ringing";
    const ringingCallee = wasRinging
      ? this.meetingParticipants(meeting.id).find((p) => p.state === "ringing")?.actor_id ?? null
      : null;
    this.ctx.storage.transactionSync(() => {
      const cur = this.meetingById(meeting.id);
      if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
      this.sql.exec(
        "UPDATE room_meetings SET status = ?, ended_at = ?, screen_sharer_id = NULL WHERE id = ?",
        status, now, meeting.id,
      );
      this.sql.exec(
        `UPDATE room_meeting_participants
         SET state = CASE WHEN state = 'ringing' AND ? = 'declined' THEN 'declined' ELSE 'left' END,
             left_at = COALESCE(left_at, ?)
         WHERE meeting_id = ? AND state IN ('ringing', 'joined')`,
        status, now, meeting.id,
      );
      const card = this.insertCallCardMessage(actorId, cardText, now, names);
      const snap = this.hubSnapshot();
      if (wasRinging) {
        this.enqueueHub({
          kind: "call_handled",
          meetingId: meeting.id,
          calleeUserId: ringingCallee ? actorUserId(ringingCallee) : null,
          reason: status,
          snapshot: snap,
        });
      }
      this.enqueueHub({
        kind: "meeting_ended",
        meetingId: meeting.id,
        status,
        snapshot: snap,
      });
      this.enqueueHub({
        kind: "message_new",
        message: card,
        senderUserId: actorUserId(actorId) ?? "",
        mentions: [],
        snapshot: snap,
      });
    });
    const uid = actorUserId(actorId);
    if (uid) this.audit(uid, "im.meeting.end", this.channelId, `${meeting.id}:${status}`);
    await this.flushHub();
    if (deleteRemote) {
      const cfg = await this.rtcConfig().catch(() => null);
      if (cfg) {
        await createRtcAdapter(cfg).deleteRoom(this.roomNameFor(meeting.id)).catch((e) => console.error("[im-room] deleteRoom", e));
      }
    }
  }

  private async evictActorFromActiveMeeting(actorId: string, names: OrgAccessResult["members"], auditActor?: string) {
    const active = this.activeMeetingRow();
    if (!active) return;
    const part = this.meetingParticipants(active.id).find((p) => p.actor_id === actorId);
    if (!part || (part.state !== "joined" && part.state !== "ringing")) return;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE room_meeting_participants SET state = 'kicked', left_at = ? WHERE meeting_id = ? AND actor_id = ?",
        now, active.id, actorId,
      );
      if (active.screen_sharer_id === actorId) {
        this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", active.id);
      }
    });
    const cfg = await this.rtcConfig().catch(() => null);
    if (cfg) {
      await createRtcAdapter(cfg).removeParticipant(this.roomNameFor(active.id), actorId).catch((e) => console.error("[im-room] removeParticipant", e));
    }
    if (auditActor) this.audit(auditActor, "im.meeting.kick", this.channelId, `${active.id}:${actorId}`);
    const refreshed = this.meetingById(active.id);
    if (!refreshed) return;
    const stillJoined = this.meetingParticipants(active.id).filter((p) => p.state === "joined");
    if (stillJoined.length === 0 || (this.kind === "dm" && stillJoined.length < 2 && refreshed.status === "active") || refreshed.status === "ringing") {
      const dur = refreshed.started_at ? ` · 时长 ${formatDurationText(now - refreshed.started_at)}` : "";
      await this.finishMeeting(refreshed, "ended", refreshed.started_by, `通话已结束${dur}`, names);
    } else {
      this.enqueueHub({
        kind: "meeting_updated",
        meeting: this.serializeMeeting(refreshed, names),
        snapshot: this.hubSnapshot(),
      });
      await this.flushHub();
    }
  }

  private allMembers(): MemberRow[] {
    return this.sql.exec<MemberRow>("SELECT * FROM room_members ORDER BY joined_at ASC").toArray();
  }

  private getMember(actorId: string): MemberRow | null {
    return this.sql.exec<MemberRow>("SELECT * FROM room_members WHERE actor_id = ?", actorId).toArray()[0] ?? null;
  }

  private latestPreview(): { lastSeq: number; lastMsgAt: number; lastPreview: string } {
    const row = this.sql.exec<MessageRow>("SELECT * FROM room_messages ORDER BY seq DESC LIMIT 1").toArray()[0];
    if (!row) return { lastSeq: 0, lastMsgAt: Number(this.meta("created_at") || 0), lastPreview: "" };
    let atts: ImAttachment[] = [];
    try { atts = JSON.parse(row.attachments_json); } catch {}
    return {
      lastSeq: row.seq,
      lastMsgAt: row.created_at,
      lastPreview: previewText(row.kind, row.content, atts, !!row.recalled_at),
    };
  }

  private hubSnapshot() {
    const members = this.allMembers();
    const { lastSeq, lastMsgAt, lastPreview } = this.latestPreview();
    const { activeMeetingId, activeMeetingCount, activeMeetingKind } = this.activeMeetingBrief();
    return {
      channel: {
        id: this.channelId,
        kind: this.kind,
        dmKey: this.meta("dm_key") || null,
        deptId: this.meta("dept_id") || null,
        name: this.meta("name"),
        announcement: this.meta("announcement"),
        allowBotRelay: this.allowBotRelay,
        createdBy: this.meta("created_by"),
        createdAt: Number(this.meta("created_at") || 0),
        archivedAt: this.meta("archived_at") ? Number(this.meta("archived_at")) : null,
        lastSeq,
        lastMsgAt,
        lastPreview,
        activeMeetingId,
        activeMeetingCount,
        activeMeetingKind,
      },
      members: members.map(m => ({
        actorId: m.actor_id,
        actorType: m.actor_type,
        role: m.role,
        readSeq: m.read_seq,
        visibleFromSeq: m.visible_from_seq,
        pinned: m.pinned,
        muted: m.muted,
      })),
    };
  }

  private asAccess(namesOrAccess: OrgAccessResult | OrgAccessResult["members"]): Pick<OrgAccessResult, "members" | "bots" | "memberAssistants"> {
    if ("members" in namesOrAccess && typeof (namesOrAccess as OrgAccessResult).active === "boolean") {
      return namesOrAccess as OrgAccessResult;
    }
    return { members: namesOrAccess as OrgAccessResult["members"] };
  }

  private nameOf(actorId: string, namesOrAccess: OrgAccessResult | OrgAccessResult["members"]): string {
    const acc = this.asAccess(namesOrAccess);
    const uid = actorUserId(actorId);
    if (uid) return acc.members[uid]?.name || uid;
    const bid = actorBotId(actorId);
    if (bid) return acc.bots?.[bid]?.name || `助手 ${bid}`;
    const ownerId = actorAssistantOwnerId(actorId);
    if (ownerId) {
      const ma = acc.memberAssistants?.[ownerId];
      if (ma?.displayName) return ma.displayName;
      const ownerName = acc.members[ownerId]?.name || ownerId;
      return `${ownerName}的助理`;
    }
    return actorId;
  }

  private ownerNameOf(actorId: string, namesOrAccess: OrgAccessResult | OrgAccessResult["members"]): string | null {
    const ownerId = actorAssistantOwnerId(actorId);
    if (!ownerId) return null;
    const acc = this.asAccess(namesOrAccess);
    return acc.memberAssistants?.[ownerId]?.ownerName || acc.members[ownerId]?.name || ownerId;
  }

  private buildSummary(me: MemberRow, namesOrAccess: OrgAccessResult | OrgAccessResult["members"]): ImChannelSummary {
    const members = this.allMembers();
    const { lastSeq, lastMsgAt, lastPreview } = this.latestPreview();
    const { activeMeetingId, activeMeetingCount, activeMeetingKind } = this.activeMeetingBrief();
    const effectiveRead = Math.max(me.read_seq, me.visible_from_seq > 0 ? me.visible_from_seq - 1 : 0);
    const unreadCount = Math.max(0, lastSeq - effectiveRead);
    const peer = this.kind === "dm" ? members.find(m => m.actor_id !== me.actor_id) : null;
    const peerUserId = peer ? actorUserId(peer.actor_id) : null;
    const peerActorId = peer ? peer.actor_id : null;
    const peerActorType = peer ? peer.actor_type : null;
    const displayName = this.kind === "dm"
      ? (peer ? this.nameOf(peer.actor_id, namesOrAccess) : this.meta("name"))
      : this.meta("name");
    const mentionCount = unreadCount > 0
      ? this.sql.exec<{ n: number }>(
          "SELECT COUNT(*) n FROM room_messages WHERE seq > ? AND seq >= ? AND recalled_at IS NULL AND mentions_json LIKE ?",
          effectiveRead, me.visible_from_seq, `%"${me.actor_id}"%`
        ).one().n
      : 0;
    return {
      id: this.channelId,
      kind: this.kind,
      name: displayName,
      deptId: this.meta("dept_id") || null,
      announcement: this.meta("announcement") || "",
      peerUserId,
      peerActorId,
      peerActorType,
      allowBotRelay: this.allowBotRelay,
      archivedAt: this.meta("archived_at") ? Number(this.meta("archived_at")) : null,
      lastSeq,
      lastMsgAt,
      lastPreview: lastSeq >= me.visible_from_seq ? lastPreview : "",
      unreadCount,
      mentionCount,
      readSeq: me.read_seq,
      pinned: !!me.pinned,
      muted: !!me.muted,
      memberCount: members.length,
      myRole: me.role,
      activeMeetingId,
      activeMeetingCount,
      activeMeetingKind,
    };
  }

  private hydrateMessages(rows: MessageRow[], visibleFromSeq: number, namesOrAccess: OrgAccessResult | OrgAccessResult["members"]): ImMessage[] {
    if (!rows.length) return [];
    const ids = rows.map(r => r.id);
    const placeholders = ids.map(() => "?").join(",");
    const reactionMap = new Map<string, Map<string, string[]>>();
    for (const r of this.sql.exec<{ msg_id: string; emoji: string; actor_id: string }>(
      `SELECT msg_id, emoji, actor_id FROM room_reactions WHERE msg_id IN (${placeholders}) ORDER BY created_at ASC`,
      ...ids
    ).toArray()) {
      let byEmoji = reactionMap.get(r.msg_id);
      if (!byEmoji) { byEmoji = new Map(); reactionMap.set(r.msg_id, byEmoji); }
      const list = byEmoji.get(r.emoji) ?? [];
      list.push(r.actor_id);
      byEmoji.set(r.emoji, list);
    }

    const replyIds = [...new Set(rows.map(r => r.reply_to_id).filter((x): x is string => !!x))];
    const replyMap = new Map<string, ImReplyPreview>();
    if (replyIds.length) {
      const rp = replyIds.map(() => "?").join(",");
      for (const t of this.sql.exec<MessageRow>(
        `SELECT * FROM room_messages WHERE id IN (${rp})`,
        ...replyIds
      ).toArray()) {
        const hidden = !!t.recalled_at || t.seq < visibleFromSeq;
        let atts: ImAttachment[] = [];
        if (!hidden) { try { atts = JSON.parse(t.attachments_json); } catch {} }
        replyMap.set(t.id, {
          id: t.id,
          seq: t.seq,
          senderId: t.sender_id,
          senderName: this.nameOf(t.sender_id, namesOrAccess),
          content: hidden ? "" : previewText(t.kind, t.content, atts, false),
          recalled: hidden,
        });
      }
    }

    return rows.map(r => {
      const recalled = !!r.recalled_at;
      let mentions: string[] = [];
      let attachments: ImAttachment[] = [];
      if (!recalled) {
        try { mentions = JSON.parse(r.mentions_json); } catch {}
        try { attachments = JSON.parse(r.attachments_json); } catch {}
      }
      const reactions: ImReaction[] = [];
      const byEmoji = reactionMap.get(r.id);
      if (byEmoji && !recalled) {
        for (const [emoji, actors] of byEmoji) reactions.push({ emoji, actors });
      }
      return {
        id: r.id,
        seq: r.seq,
        clientMsgId: r.client_msg_id,
        senderId: r.sender_id,
        senderType: r.sender_type,
        senderName: this.nameOf(r.sender_id, namesOrAccess),
        senderOwnerName: this.ownerNameOf(r.sender_id, namesOrAccess),
        replyToId: r.reply_to_id,
        replyTo: r.reply_to_id ? (replyMap.get(r.reply_to_id) ?? null) : null,
        kind: r.kind,
        content: recalled ? "" : r.content,
        mentions,
        attachments,
        reactions,
        botHop: r.bot_hop,
        createdAt: r.created_at,
        editedAt: r.edited_at,
        recalledAt: r.recalled_at,
        recalledBy: r.recalled_by,
      };
    });
  }

  // MARK: 助手串行执行队列（D10 / D11）

  private activeBotRunSummary(access: OrgAccessResult) {
    const row = this.sql
      .exec<BotRunRow>(
        "SELECT * FROM room_bot_runs WHERE status IN ('running', 'queued') ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, created_at ASC LIMIT 1",
      )
      .toArray()[0];
    if (!row) return null;
    return {
      runId: row.id,
      botActorId: row.bot_actor_id,
      botName: this.nameOf(row.bot_actor_id, access),
      status: row.status,
    };
  }

  private emitBotStream(payload: {
    runId: string;
    botActorId: string;
    botName: string;
    botType: ImActorType;
    text: string;
    status: ImBotRunStatus;
  }) {
    if (!this.orgId || !this.env.ORG_HUB) return;
    const humanUserIds = this.allMembers()
      .map((m) => actorUserId(m.actor_id))
      .filter((u): u is string => !!u);
    if (!humanUserIds.length) return;
    this.ctx.waitUntil(
      call(orgHubStub(this.env, this.orgId), "/internal/bot-stream", {
        orgId: this.orgId,
        channelId: this.channelId,
        userIds: humanUserIds,
        ...payload,
      }).catch(() => undefined),
    );
  }

  private abortBotRuns(filterBotActorId?: string): number {
    const now = Date.now();
    const active = this.sql
      .exec<BotRunRow>(
        filterBotActorId
          ? "SELECT * FROM room_bot_runs WHERE status IN ('queued', 'running') AND bot_actor_id = ?"
          : "SELECT * FROM room_bot_runs WHERE status IN ('queued', 'running')",
        ...(filterBotActorId ? [filterBotActorId] : []),
      )
      .toArray();
    if (!active.length) return 0;
    if (filterBotActorId) {
      this.sql.exec(
        "UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE status IN ('queued', 'running') AND bot_actor_id = ?",
        now,
        filterBotActorId,
      );
    } else {
      this.sql.exec(
        "UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE status IN ('queued', 'running')",
        now,
      );
    }
    if (this.activeBotAbort && (!filterBotActorId || this.activeBotAbort.botActorId === filterBotActorId)) {
      const cur = this.activeBotAbort;
      try { cur.controller.abort(); } catch {}
      this.emitBotStream({
        runId: cur.runId,
        botActorId: cur.botActorId,
        botName: "",
        botType: actorTypeOf(cur.botActorId),
        text: "",
        status: "aborted",
      });
    }
    return active.length;
  }

  private enqueueBotRunsForMessage(msg: MessageRow, triggerUserId: string, mentions: string[]) {
    if (this.meta("archived_at")) return;
    const roomBots = this.allMembers()
      .filter((m) => isBotActor(m.actor_id))
      .map((m) => m.actor_id);
    if (!roomBots.length) return;
    const triggered = resolveTriggeredBots({
      channelKind: this.kind,
      senderId: msg.sender_id,
      senderType: msg.sender_type,
      senderBotHop: msg.bot_hop,
      mentions,
      roomBotActors: roomBots,
      allowBotRelay: this.allowBotRelay,
    });
    if (!triggered.length) return;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const t of triggered) {
        const runId = randomId("br-", 14);
        this.sql.exec(
          `INSERT INTO room_bot_runs(id, trigger_msg_id, trigger_user_id, bot_actor_id, bot_hop, status, created_at)
           VALUES(?, ?, ?, ?, ?, 'queued', ?)`,
          runId, msg.id, triggerUserId, t.botActorId, t.nextHop, now,
        );
      }
    });
    this.ctx.waitUntil(this.drainBotQueue());
  }

  private async drainBotQueue() {
    if (this.botQueueRunning) return;
    this.botQueueRunning = true;
    try {
      for (;;) {
        const run = this.sql
          .exec<BotRunRow>(
            "SELECT * FROM room_bot_runs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1",
          )
          .toArray()[0];
        if (!run) break;

        // 每次执行前复核成员资格与归档状态
        if (this.meta("archived_at") || !this.getMember(run.bot_actor_id)) {
          this.sql.exec("UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE id = ?", Date.now(), run.id);
          continue;
        }

        const humanUserIds = this.allMembers()
          .map((m) => actorUserId(m.actor_id))
          .filter((u): u is string => !!u);
        if (!humanUserIds.length) {
          this.sql.exec("UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE id = ?", Date.now(), run.id);
          continue;
        }

        let botCtx: {
          orgName: string;
          bot: {
            actorId: string;
            actorType: "org_bot" | "user_assistant";
            name: string;
            description: string;
            systemPrompt: string;
            ownerUserId: string | null;
            ownerName: string | null;
            allowFreeBusy: boolean;
            allowInboxCapture: boolean;
          };
          provider: Provider;
          apiKey: string;
          allowedSpaceCount: number;
        };
        try {
          botCtx = await call(orgStub(this.env, this.orgId), "/internal/im-bot-context", {
            botActorId: run.bot_actor_id,
            humanUserIds,
          });
        } catch (e: any) {
          const msg = e instanceof Error ? e.message : "助手暂不可用";
          this.sql.exec(
            "UPDATE room_bot_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?",
            msg.slice(0, 200), Date.now(), run.id,
          );
          continue;
        }

        const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
          active: false, role: null, rosterVersion: "0", members: {}, bots: {}, memberAssistants: {},
        } as OrgAccessResult));

        const startedAt = Date.now();
        this.sql.exec("UPDATE room_bot_runs SET status = 'running', started_at = ? WHERE id = ?", startedAt, run.id);
        const controller = new AbortController();
        this.activeBotAbort = { runId: run.id, botActorId: run.bot_actor_id, controller };

        this.emitBotStream({
          runId: run.id,
          botActorId: run.bot_actor_id,
          botName: botCtx.bot.name,
          botType: botCtx.bot.actorType,
          text: "",
          status: "running",
        });

        const recentRows = this.sql
          .exec<MessageRow>(
            "SELECT * FROM room_messages WHERE recalled_at IS NULL AND kind IN ('text', 'ai_card') ORDER BY seq DESC LIMIT 20",
          )
          .toArray()
          .reverse();
        const history: ImBotHistoryEntry[] = recentRows.map((r) => ({
          seq: r.seq,
          senderId: r.sender_id,
          senderType: r.sender_type,
          senderName: this.nameOf(r.sender_id, access),
          content: r.content,
          createdAt: r.created_at,
        }));
        const triggerMsg = recentRows.find((r) => r.id === run.trigger_msg_id);
        const triggerSenderName = access.members[run.trigger_user_id]?.name || run.trigger_user_id;
        const roomBots = this.allMembers()
          .filter((m) => isBotActor(m.actor_id))
          .map((m) => ({ actorId: m.actor_id, name: this.nameOf(m.actor_id, access) }));

        let lastStreamAt = 0;
        const streamThrottle = (text: string) => {
          const now = Date.now();
          if (now - lastStreamAt < 250) return;
          lastStreamAt = now;
          this.emitBotStream({
            runId: run.id,
            botActorId: run.bot_actor_id,
            botName: botCtx.bot.name,
            botType: botCtx.bot.actorType,
            text: text.slice(0, IM_MAX_MESSAGE_CHARS),
            status: "running",
          });
        };

        try {
          const result = await runImBotTurn({
            meta: {
              orgName: botCtx.orgName,
              actorId: botCtx.bot.actorId,
              actorType: botCtx.bot.actorType,
              name: botCtx.bot.name,
              description: botCtx.bot.description,
              systemPrompt: botCtx.bot.systemPrompt,
              ownerUserId: botCtx.bot.ownerUserId,
              ownerName: botCtx.bot.ownerName,
              allowFreeBusy: botCtx.bot.allowFreeBusy,
              allowInboxCapture: botCtx.bot.allowInboxCapture,
              allowedSpaceCount: botCtx.allowedSpaceCount,
              allowBotRelay: this.allowBotRelay,
              botHop: run.bot_hop,
              roomBots,
            },
            provider: botCtx.provider,
            apiKey: botCtx.apiKey,
            history,
            triggerText: triggerMsg?.content ?? "",
            triggerSenderName,
            signal: controller.signal,
            onStream: streamThrottle,
            execTool: async (name, args) => {
              if (name === "search_company_knowledge") {
                const query = typeof args.query === "string" ? args.query.trim().slice(0, 500) : "";
                if (!query) return JSON.stringify({ sources: [], note: "检索词为空" });
                // 每次工具调用实时重算群内人类成员列表，防止中途拉人/踢人后越权
                const currentHumans = this.allMembers()
                  .map((m) => actorUserId(m.actor_id))
                  .filter((u): u is string => !!u);
                const rag = await call<{
                  sources: { id: string; space: string; spaceName: string; title: string; excerpt: string }[];
                  allowedSpaceCount: number;
                  partial: boolean;
                }>(orgStub(this.env, this.orgId), "/internal/im-bot-rag", {
                  botActorId: run.bot_actor_id,
                  humanUserIds: currentHumans,
                  query,
                  triggerUserId: run.trigger_user_id,
                });
                return JSON.stringify(rag);
              }
              if (name === "check_owner_freebusy" && botCtx.bot.actorType === "user_assistant" && botCtx.bot.allowFreeBusy && botCtx.bot.ownerUserId) {
                const from = typeof args.fromIso === "string" ? Date.parse(args.fromIso) : Date.now();
                const to = typeof args.toIso === "string" ? Date.parse(args.toIso) : (Number.isFinite(from) ? from : Date.now()) + 7 * 86400_000;
                const fb = await call<{ slots: FreeBusySlot[]; timeZone: string }>(
                  userAgentStub(this.env, botCtx.bot.ownerUserId),
                  "/internal/assistant-freebusy",
                  { from: Number.isFinite(from) ? from : Date.now(), to: Number.isFinite(to) ? to : Date.now() + 7 * 86400_000 },
                  { "x-user-id": botCtx.bot.ownerUserId },
                );
                return JSON.stringify(fb);
              }
              if (name === "submit_owner_inbox_item" && botCtx.bot.actorType === "user_assistant" && botCtx.bot.allowInboxCapture && botCtx.bot.ownerUserId) {
                const kind = args.kind === "message" ? "message" : "todo";
                const title = typeof args.title === "string" ? args.title.trim().slice(0, 160) : "";
                const detail = typeof args.detail === "string" ? args.detail.trim().slice(0, 1000) : "";
                const due = typeof args.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.due.trim()) ? args.due.trim() : null;
                if (!title) return JSON.stringify({ error: "标题不能为空" });
                const res = await call<{ item: { id: string; status: string } }>(
                  userAgentStub(this.env, botCtx.bot.ownerUserId),
                  "/internal/assistant-inbox",
                  {
                    orgId: this.orgId,
                    channelId: this.channelId,
                    fromUserId: run.trigger_user_id,
                    fromName: triggerSenderName,
                    kind,
                    title,
                    detail,
                    due,
                  },
                  { "x-user-id": botCtx.bot.ownerUserId },
                );
                return JSON.stringify({
                  queued: true,
                  inboxId: res.item.id,
                  status: res.item.status,
                  note: "已放入对方待确认收件箱，需本人确认后才会生效。",
                });
              }
              return JSON.stringify({ error: "未授权的工具调用" });
            },
          });

          this.activeBotAbort = null;
          const runRow = this.sql.exec<BotRunRow>("SELECT * FROM room_bot_runs WHERE id = ?", run.id).toArray()[0];
          const wasAborted = result.aborted || controller.signal.aborted || runRow?.status === "aborted" || !this.getMember(run.bot_actor_id);

          if (wasAborted) {
            this.sql.exec("UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE id = ?", Date.now(), run.id);
            this.emitBotStream({
              runId: run.id,
              botActorId: run.bot_actor_id,
              botName: botCtx.bot.name,
              botType: botCtx.bot.actorType,
              text: "",
              status: "aborted",
            });
            continue;
          }

          const replyText = (result.text || "（暂无回复）").slice(0, IM_MAX_MESSAGE_CHARS);
          const replyMentions = result.mentions.filter((m) => !!this.getMember(m));
          const replyId = randomId("m-", 16);
          const finishedAt = Date.now();
          let inserted!: MessageRow;

          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              `INSERT INTO room_messages(id, client_msg_id, sender_id, sender_type, reply_to_id, kind, content, mentions_json, attachments_json, bot_hop, created_at)
               VALUES(?, NULL, ?, ?, ?, 'text', ?, ?, '[]', ?, ?)`,
              replyId,
              run.bot_actor_id,
              botCtx.bot.actorType,
              run.trigger_msg_id,
              replyText,
              JSON.stringify(replyMentions),
              run.bot_hop,
              finishedAt,
            );
            inserted = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", replyId).one();
            if (this.ftsReady && replyText) {
              this.sql.exec("INSERT INTO room_messages_fts(rowid, content) VALUES(?, ?)", inserted.seq, replyText);
            }
            this.sql.exec(
              "UPDATE room_bot_runs SET status = 'done', reply_msg_id = ?, finished_at = ? WHERE id = ?",
              replyId, finishedAt, run.id,
            );
            const hydrated = this.hydrateMessages([inserted], 0, access)[0];
            this.enqueueHub({
              kind: "message_new",
              snapshot: this.hubSnapshot(),
              message: hydrated,
              mentions: replyMentions,
              senderUserId: "",
            });
          });

          await this.flushHub();
          this.emitBotStream({
            runId: run.id,
            botActorId: run.bot_actor_id,
            botName: botCtx.bot.name,
            botType: botCtx.bot.actorType,
            text: replyText,
            status: "done",
          });

          this.ctx.waitUntil(
            call(orgStub(this.env, this.orgId), "/internal/im-bot-usage", {
              logId: run.id,
              userId: run.trigger_user_id,
              botActorId: run.bot_actor_id,
              channelId: this.channelId,
              inputTokens: result.inputTokens,
              outputTokens: result.outputTokens,
              status: "done",
            }).catch(() => undefined),
          );

          // D11：仅当群开启有限接力且 bot_hop < 2 时才允许触发被 @ 的下一个助手
          if (replyMentions.length > 0) {
            this.enqueueBotRunsForMessage(inserted, run.trigger_user_id, replyMentions);
          }
        } catch (e: any) {
          this.activeBotAbort = null;
          const aborted = controller.signal.aborted;
          const errMsg = e instanceof Error ? e.message : "生成失败";
          this.sql.exec(
            "UPDATE room_bot_runs SET status = ?, error = ?, finished_at = ? WHERE id = ?",
            aborted ? "aborted" : "failed",
            aborted ? null : errMsg.slice(0, 200),
            Date.now(),
            run.id,
          );
          this.emitBotStream({
            runId: run.id,
            botActorId: run.bot_actor_id,
            botName: botCtx.bot.name,
            botType: botCtx.bot.actorType,
            text: "",
            status: aborted ? "aborted" : "failed",
          });
        }
      }
    } finally {
      this.botQueueRunning = false;
      this.activeBotAbort = null;
    }
  }

  private async verifyOrgMember(orgId: string, userId: string): Promise<OrgAccessResult> {
    return call<OrgAccessResult>(orgStub(this.env, orgId), "/internal/im-access", { userId });
  }

  private audit(actor: string, action: string, target: string | null, detail?: string) {
    if (!this.orgId || !this.env.ORG) return;
    this.ctx.waitUntil(
      call(orgStub(this.env, this.orgId), "/internal/im-audit", { actor, action, target, detail })
        .catch(e => console.error("[im-room] audit", e))
    );
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/internal/")) return await this.handleInternal(req, url.pathname);
      return await this.handleApi(req, url);
    } catch (e: any) {
      if (e?.status && typeof e.status === "number") return fail(e.message, e.status);
      console.error("[im-room]", e);
      return fail("服务暂不可用", 500);
    }
  }

  private async handleInternal(req: Request, path: string): Promise<Response> {
    const b = await req.json<any>().catch(() => ({}));
    const now = Date.now();

    if (path === "/internal/init") {
      if (this.initialized) return json({ ok: true, snapshot: this.hubSnapshot() });
      const orgId = String(b.orgId ?? "");
      const channelId = String(b.channelId ?? "");
      const kind = String(b.kind ?? "group") as ImChannelKind;
      const name = String(b.name ?? "").trim().slice(0, IM_MAX_GROUP_NAME);
      const createdBy = String(b.createdBy ?? "");
      const members = Array.isArray(b.members) ? b.members as { actorId: string; actorType?: ImActorType; role: ImMemberRole }[] : [];
      if (!orgId || !channelId || !members.length) return fail("初始化参数无效");

      this.ctx.storage.transactionSync(() => {
        this.setMeta("id", channelId);
        this.setMeta("org_id", orgId);
        this.setMeta("kind", kind);
        this.setMeta("name", name);
        this.setMeta("announcement", "");
        this.setMeta("created_by", createdBy);
        this.setMeta("created_at", String(now));
        if (b.dmKey) this.setMeta("dm_key", String(b.dmKey));
        if (b.deptId) this.setMeta("dept_id", String(b.deptId));
        for (const m of members) {
          this.sql.exec(
            `INSERT OR IGNORE INTO room_members(actor_id, actor_type, owner_user_id, role, visible_from_seq, read_seq, pinned, muted, joined_at)
             VALUES(?, ?, ?, ?, 0, 0, 0, 0, ?)`,
            m.actorId, m.actorType ?? actorTypeOf(m.actorId), actorAssistantOwnerId(m.actorId), m.role, now
          );
        }
        if (kind !== "dm") {
          const msgId = randomId("m-", 16);
          const content = kind === "dept" ? `已建立部门群「${name}」` : `已创建群聊「${name}」`;
          this.sql.exec(
            `INSERT INTO room_messages(id, sender_id, sender_type, kind, content, created_at)
             VALUES(?, ?, 'user', 'system', ?, ?)`,
            msgId, userActor(createdBy), content, now
          );
        }
        this.enqueueHub({ kind: "sync_channel", snapshot: this.hubSnapshot() });
      });
      await this.flushHub();
      return json({ ok: true, snapshot: this.hubSnapshot() });
    }

    if (path === "/internal/sync-dept") {
      if (!this.initialized || this.kind !== "dept") return json({ ok: true });
      const userIds: string[] = Array.isArray(b.memberIds) ? b.memberIds.map(String) : [];
      const deptName = typeof b.deptName === "string" ? b.deptName.trim().slice(0, IM_MAX_GROUP_NAME) : "";
      const desired = new Set(userIds.map(userActor));
      const existing = new Map(this.allMembers().filter(m => m.actor_type === "user").map(m => [m.actor_id, m]));
      const removedActors: string[] = [];
      let changed = false;

      this.ctx.storage.transactionSync(() => {
        if (deptName && deptName !== this.meta("name")) {
          this.setMeta("name", deptName);
          changed = true;
        }
        for (const actorId of desired) {
          if (!existing.has(actorId)) {
            this.sql.exec(
              `INSERT OR IGNORE INTO room_members(actor_id, actor_type, owner_user_id, role, visible_from_seq, read_seq, pinned, muted, joined_at)
               VALUES(?, 'user', NULL, 'member', 0, 0, 0, 0, ?)`,
              actorId, now
            );
            changed = true;
          }
        }
        for (const [actorId] of existing) {
          if (!desired.has(actorId)) {
            this.sql.exec("DELETE FROM room_members WHERE actor_id = ?", actorId);
            removedActors.push(actorId);
            changed = true;
          }
        }
        if (changed) {
          this.enqueueHub({ kind: "members_updated", snapshot: this.hubSnapshot(), removedActors });
        }
      });
      if (changed) await this.flushHub();
      if (removedActors.length && this.activeMeetingRow()) {
        const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
          active: false, role: null, rosterVersion: "0", members: {},
        }));
        for (const ra of removedActors) {
          await this.evictActorFromActiveMeeting(ra, access.members);
        }
      }
      return json({ ok: true, changed });
    }

    if (path === "/internal/revoke-member") {
      if (!this.initialized) return json({ ok: true });
      const rawUid = String(b.userId ?? "");
      if (!rawUid) return json({ ok: true });
      const actorId = userActor(rawUid);
      const assistantId = userAssistantActor(rawUid);
      // 立即中止该离职/撤权成员个人对外助理正在执行或排队的任务（D11）
      this.abortBotRuns(assistantId);
      const removedActors: string[] = [];
      if (this.kind !== "dm") {
        this.ctx.storage.transactionSync(() => {
          if (this.getMember(actorId)) {
            this.sql.exec("DELETE FROM room_members WHERE actor_id = ?", actorId);
            removedActors.push(actorId);
          }
          if (this.getMember(assistantId)) {
            this.sql.exec("DELETE FROM room_members WHERE actor_id = ?", assistantId);
            removedActors.push(assistantId);
          }
          if (removedActors.length) {
            this.enqueueHub({ kind: "members_updated", snapshot: this.hubSnapshot(), removedActors });
          }
        });
        if (removedActors.length) await this.flushHub();
      }
      // 无论私聊还是群聊，离职/撤权成员若正在会议中必须立即从 LiveKit 踢出
      if (this.activeMeetingRow()) {
        const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
          active: false, role: null, rosterVersion: "0", members: {},
        }));
        await this.evictActorFromActiveMeeting(actorId, access.members);
      }
      return json({ ok: true });
    }

    if (path === "/internal/revoke-bot") {
      if (!this.initialized) return json({ ok: true });
      const botActorId = String(b.botActorId ?? "");
      if (!isBotActor(botActorId)) return json({ ok: true });
      this.abortBotRuns(botActorId);
      if (b.removeFromRooms === true && this.kind !== "dm" && this.getMember(botActorId)) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("DELETE FROM room_members WHERE actor_id = ?", botActorId);
          this.enqueueHub({ kind: "members_updated", snapshot: this.hubSnapshot(), removedActors: [botActorId] });
        });
        await this.flushHub();
      }
      return json({ ok: true });
    }

    if (path === "/internal/inbox-receipt") {
      if (!this.initialized) return json({ ok: true });
      const ownerUserId = String(b.ownerUserId ?? "");
      const ownerName = String(b.ownerName ?? ownerUserId).trim() || ownerUserId;
      const action = b.action === "approve" ? "approve" : "reject";
      const kind = b.kind === "message" ? "message" : "todo";
      const title = String(b.title ?? "").trim().slice(0, 160);
      if (!ownerUserId || !title) return json({ ok: true });
      const senderId = userAssistantActor(ownerUserId);
      const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
        active: false, role: null, rosterVersion: "0", members: {}, bots: {}, memberAssistants: {},
      } as OrgAccessResult));
      const content = action === "approve"
        ? `✅ ${ownerName} 已确认${kind === "todo" ? "并将待办写入个人日程" : "收到转达留言"}：**${title}**`
        : `ℹ️ ${ownerName} 已婉拒${kind === "todo" ? "待办请求" : "转达请求"}：${title}`;
      const msgId = randomId("m-", 16);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT INTO room_messages(id, sender_id, sender_type, kind, content, created_at)
           VALUES(?, ?, 'user_assistant', 'ai_card', ?, ?)`,
          msgId, senderId, content, now,
        );
        const inserted = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).one();
        const hydrated = this.hydrateMessages([inserted], 0, access)[0];
        this.enqueueHub({
          kind: "message_new",
          snapshot: this.hubSnapshot(),
          message: hydrated,
          mentions: [],
          senderUserId: "",
        });
      });
      await this.flushHub();
      return json({ ok: true });
    }

    if (path === "/internal/admin-archive") {
      if (!this.initialized) return fail("会话不存在", 404);
      if (this.kind === "dm") return fail("不可归档私聊会话", 403);
      const actor = String(b.actor ?? "admin");
      const archivedAt = this.meta("archived_at") ? Number(this.meta("archived_at")) : now;
      this.abortBotRuns();
      this.ctx.storage.transactionSync(() => {
        if (!this.meta("archived_at")) {
          this.setMeta("archived_at", String(archivedAt));
          const msgId = randomId("m-", 16);
          this.sql.exec(
            `INSERT INTO room_messages(id, sender_id, sender_type, kind, content, created_at)
             VALUES(?, ?, 'user', 'system', '该群组已被管理员归档', ?)`,
            msgId, userActor(actor), now
          );
          this.enqueueHub({ kind: "sync_channel", snapshot: this.hubSnapshot() });
        }
      });
      await this.flushHub();
      const active = this.activeMeetingRow();
      if (active) {
        const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
          active: false, role: null, rosterVersion: "0", members: {},
        }));
        await this.finishMeeting(active, "ended", userActor(actor), "群组已归档，通话结束", access.members);
      }
      return json({ ok: true, archivedAt });
    }

    if (path === "/internal/rtc-webhook") {
      if (!this.initialized) return json({ ok: true });
      const event = String(b.event ?? "");
      const meetingId = String(b.meetingId ?? "");
      const identity = typeof b.participantIdentity === "string" ? b.participantIdentity : "";
      const meeting = meetingId ? this.meetingById(meetingId) : this.activeMeetingRow();
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return json({ ok: true });
      const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
        active: false, role: null, rosterVersion: "0", members: {},
      }));
      if (event === "room_finished") {
        const dur = meeting.started_at ? ` · 时长 ${formatDurationText(now - meeting.started_at)}` : "";
        await this.finishMeeting(meeting, "ended", meeting.started_by, `通话已结束${dur}`, access.members, false);
        return json({ ok: true });
      }
      if (event === "participant_joined" && identity) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(
            `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen)
             VALUES(?, ?, 'joined', ?, NULL, ?)
             ON CONFLICT(meeting_id, actor_id) DO UPDATE SET state='joined', joined_at=COALESCE(joined_at, excluded.joined_at), left_at=NULL, last_seen=excluded.last_seen`,
            meeting.id, identity, now, now,
          );
        });
        const refreshed = this.meetingById(meeting.id);
        if (refreshed) {
          this.enqueueHub({ kind: "meeting_updated", meeting: this.serializeMeeting(refreshed, access.members), snapshot: this.hubSnapshot() });
          await this.flushHub();
        }
        return json({ ok: true });
      }
      if (event === "participant_left" && identity) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(
            "UPDATE room_meeting_participants SET state = 'left', left_at = ? WHERE meeting_id = ? AND actor_id = ? AND state = 'joined'",
            now, meeting.id, identity,
          );
          if (meeting.screen_sharer_id === identity) {
            this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", meeting.id);
          }
        });
        const refreshed = this.meetingById(meeting.id);
        const stillJoined = this.meetingParticipants(meeting.id).filter((p) => p.state === "joined");
        if (refreshed && stillJoined.length === 0) {
          const dur = refreshed.started_at ? ` · 时长 ${formatDurationText(now - refreshed.started_at)}` : "";
          await this.finishMeeting(refreshed, "ended", refreshed.started_by, `通话已结束${dur}`, access.members, false);
        } else if (refreshed) {
          this.enqueueHub({ kind: "meeting_updated", meeting: this.serializeMeeting(refreshed, access.members), snapshot: this.hubSnapshot() });
          await this.flushHub();
        }
        return json({ ok: true });
      }
      return json({ ok: true });
    }

    return fail("内部接口不存在", 404);
  }

  private async handleApi(req: Request, url: URL): Promise<Response> {
    if (!this.initialized) return fail("会话不存在", 404);
    const caller: Caller = callerFrom(req);
    if (!caller.userId) return fail("未登录", 401);
    const orgId = this.orgId;
    const access = await this.verifyOrgMember(orgId, caller.userId);
    if (!access.active) return fail("你已不是该组织成员", 403);

    const meActor = userActor(caller.userId);
    const me = this.getMember(meActor);
    // D8 隐私铁律：即使调用方是组织管理员，不在 room_members 中也严禁读取或操作会话内容
    if (!me) return fail("你不是该会话的成员", 403);

    // 路径规范：/api/o/<orgId>/im/channels/<chId>/<rest...>
    const match = /^\/api\/o\/[^/]+\/im\/channels\/[^/]+(.*)$/.exec(url.pathname);
    const sub = match ? match[1] : "";
    const seg = sub.split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;

    // GET /state：获取会话详情、成员与最近消息
    if ((seg.length === 0 || (seg.length === 1 && seg[0] === "state")) && m === "GET") {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 50)));
      const rows = this.sql.exec<MessageRow>(
        "SELECT * FROM room_messages WHERE seq >= ? ORDER BY seq DESC LIMIT ?",
        me.visible_from_seq, limit + 1
      ).toArray();
      const hasMore = rows.length > limit;
      const slice = (hasMore ? rows.slice(0, limit) : rows).reverse();
      const members: ImMember[] = this.allMembers().map(row => {
        const uid = actorUserId(row.actor_id);
        return {
          actorId: row.actor_id,
          userId: uid,
          ownerUserId: row.owner_user_id ?? actorAssistantOwnerId(row.actor_id),
          ownerName: this.ownerNameOf(row.actor_id, access),
          actorType: row.actor_type,
          name: this.nameOf(row.actor_id, access),
          email: uid ? (access.members[uid]?.email ?? null) : null,
          role: row.role,
          readSeq: row.read_seq,
          joinedAt: row.joined_at,
        };
      });
      const active = this.activeMeetingRow();
      return json({
        channel: this.buildSummary(me, access),
        members,
        messages: this.hydrateMessages(slice, me.visible_from_seq, access),
        hasMore,
        activeMeeting: active ? this.serializeMeeting(active, access.members) : null,
        activeBotRun: this.activeBotRunSummary(access),
      });
    }

    // GET /messages?sinceSeq=&beforeSeq=&limit=
    if (seg.length === 1 && seg[0] === "messages" && m === "GET") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
      const sinceParam = url.searchParams.get("sinceSeq");
      const beforeParam = url.searchParams.get("beforeSeq");
      let rows: MessageRow[];
      let hasMore = false;
      if (sinceParam !== null && sinceParam !== "") {
        const since = Math.max(Number(sinceParam) || 0, me.visible_from_seq - 1);
        rows = this.sql.exec<MessageRow>(
          "SELECT * FROM room_messages WHERE seq > ? AND seq >= ? ORDER BY seq ASC LIMIT ?",
          since, me.visible_from_seq, limit + 1
        ).toArray();
        hasMore = rows.length > limit;
        if (hasMore) rows = rows.slice(0, limit);
      } else if (beforeParam !== null && beforeParam !== "") {
        const before = Number(beforeParam) || 0;
        rows = this.sql.exec<MessageRow>(
          "SELECT * FROM room_messages WHERE seq < ? AND seq >= ? ORDER BY seq DESC LIMIT ?",
          before, me.visible_from_seq, limit + 1
        ).toArray();
        hasMore = rows.length > limit;
        rows = (hasMore ? rows.slice(0, limit) : rows).reverse();
      } else {
        rows = this.sql.exec<MessageRow>(
          "SELECT * FROM room_messages WHERE seq >= ? ORDER BY seq DESC LIMIT ?",
          me.visible_from_seq, limit + 1
        ).toArray();
        hasMore = rows.length > limit;
        rows = (hasMore ? rows.slice(0, limit) : rows).reverse();
      }
      return json({
        messages: this.hydrateMessages(rows, me.visible_from_seq, access),
        hasMore,
        lastSeq: this.lastSeq(),
      });
    }

    // POST /messages（幂等发送）
    if (seg.length === 1 && seg[0] === "messages" && m === "POST") {
      if (this.meta("archived_at")) return fail("该会话已归档，无法发送消息", 403);
      const b = await req.json<any>().catch(() => ({}));
      const clientMsgId = typeof b.clientMsgId === "string" && b.clientMsgId.trim()
        ? b.clientMsgId.trim().slice(0, 128)
        : null;
      if (clientMsgId) {
        const dup = this.sql.exec<MessageRow>(
          "SELECT * FROM room_messages WHERE sender_id = ? AND client_msg_id = ?",
          meActor, clientMsgId
        ).toArray()[0];
        if (dup) {
          return json({ message: this.hydrateMessages([dup], me.visible_from_seq, access)[0], deduplicated: true });
        }
      }

      const rawContent = typeof b.content === "string" ? b.content : "";
      const content = rawContent.trim();
      if (content.length > IM_MAX_MESSAGE_CHARS) return fail(`消息长度不能超过 ${IM_MAX_MESSAGE_CHARS} 字`);

      const attIds: string[] = Array.isArray(b.attachmentIds)
        ? [...new Set<string>(b.attachmentIds.map((x: unknown) => String(x)))].slice(0, 10)
        : [];
      const attachments: ImAttachment[] = [];
      for (const fid of attIds) {
        const f = this.sql.exec<FileRow>("SELECT * FROM room_files WHERE id = ?", fid).toArray()[0];
        if (!f) return fail("引用的附件不存在", 400);
        attachments.push({ id: f.id, name: f.name, mime: f.mime, size: f.size });
      }
      if (!content && !attachments.length) return fail("消息内容不能为空");

      let replyToId: string | null = null;
      if (typeof b.replyToId === "string" && b.replyToId.trim()) {
        const target = this.sql.exec<{ id: string; seq: number }>(
          "SELECT id, seq FROM room_messages WHERE id = ?", b.replyToId.trim()
        ).toArray()[0];
        if (target && target.seq >= me.visible_from_seq) replyToId = target.id;
      }

      const memberIds = new Set(this.allMembers().map(x => x.actor_id));
      const mentionSet = new Set<string>(
        Array.isArray(b.mentions)
          ? b.mentions.map((x: unknown) => String(x)).filter((id: string) => id === "@all" || memberIds.has(id))
          : []
      );
      for (const hit of content.matchAll(/@\[(bot:[^\]\s]+|ua:[^\]\s]+)\]/g)) {
        if (memberIds.has(hit[1])) mentionSet.add(hit[1]);
      }
      const mentions = [...mentionSet];
      const msgKind: ImMessageKind = !content && attachments.length ? "file" : "text";
      const msgId = randomId("m-", 16);
      const now = Date.now();

      let inserted!: MessageRow;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT INTO room_messages(id, client_msg_id, sender_id, sender_type, reply_to_id, kind, content, mentions_json, attachments_json, bot_hop, created_at)
           VALUES(?, ?, ?, 'user', ?, ?, ?, ?, ?, 0, ?)`,
          msgId, clientMsgId, meActor, replyToId, msgKind, content,
          JSON.stringify(mentions), JSON.stringify(attachments), now
        );
        inserted = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).one();
        if (this.ftsReady && content) {
          this.sql.exec("INSERT INTO room_messages_fts(rowid, content) VALUES(?, ?)", inserted.seq, content);
        }
        this.sql.exec(
          "UPDATE room_members SET read_seq = CASE WHEN read_seq < ? THEN ? ELSE read_seq END WHERE actor_id = ?",
          inserted.seq, inserted.seq, meActor
        );
        const hydrated = this.hydrateMessages([inserted], 0, access)[0];
        this.enqueueHub({
          kind: "message_new",
          snapshot: this.hubSnapshot(),
          message: hydrated,
          mentions,
          senderUserId: caller.userId,
        });
      });
      await this.flushHub();
      this.enqueueBotRunsForMessage(inserted, caller.userId, mentions);
      return json({ message: this.hydrateMessages([inserted], me.visible_from_seq, access)[0] }, 201);
    }

    // PATCH /messages/:msgId（发送人编辑消息）
    if (seg.length === 2 && seg[0] === "messages" && m === "PATCH") {
      if (this.meta("archived_at")) return fail("该会话已归档", 403);
      const msgId = seg[1];
      const row = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).toArray()[0];
      if (!row || row.seq < me.visible_from_seq) return fail("消息不存在", 404);
      if (row.recalled_at) return fail("已撤回的消息不能编辑", 409);
      if (row.sender_id !== meActor || row.kind === "system") return fail("只能编辑自己发送的消息", 403);
      const b = await req.json<any>().catch(() => ({}));
      const content = typeof b.content === "string" ? b.content.trim() : "";
      if (!content || content.length > IM_MAX_MESSAGE_CHARS) return fail("消息内容无效");
      const now = Date.now();
      let updated!: MessageRow;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE room_messages SET content = ?, edited_at = ? WHERE id = ?", content, now, msgId);
        if (this.ftsReady) {
          this.sql.exec("DELETE FROM room_messages_fts WHERE rowid = ?", row.seq);
          this.sql.exec("INSERT INTO room_messages_fts(rowid, content) VALUES(?, ?)", row.seq, content);
        }
        updated = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).one();
        const hydrated = this.hydrateMessages([updated], 0, access.members)[0];
        this.enqueueHub({ kind: "message_edited", snapshot: this.hubSnapshot(), message: hydrated });
      });
      await this.flushHub();
      return json({ message: this.hydrateMessages([updated], me.visible_from_seq, access.members)[0] });
    }

    // POST /messages/:msgId/recall（2 分钟内本人撤回，或群主/群管随时撤回）
    if (seg.length === 3 && seg[0] === "messages" && seg[2] === "recall" && m === "POST") {
      const msgId = seg[1];
      const row = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).toArray()[0];
      if (!row || row.seq < me.visible_from_seq) return fail("消息不存在", 404);
      if (row.recalled_at) return json({ ok: true, recalledAt: row.recalled_at });
      const now = Date.now();
      if (!canRecallMessage({
        senderId: row.sender_id,
        actorId: meActor,
        createdAt: row.created_at,
        now,
        kind: this.kind,
        actorRole: me.role,
        msgKind: row.kind,
      })) {
        return fail("超过 2 分钟撤回时限或没有撤回权限", 403);
      }
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          "UPDATE room_messages SET recalled_at = ?, recalled_by = ?, content = '', attachments_json = '[]' WHERE id = ?",
          now, meActor, msgId
        );
        this.sql.exec("DELETE FROM room_reactions WHERE msg_id = ?", msgId);
        if (this.ftsReady) this.sql.exec("DELETE FROM room_messages_fts WHERE rowid = ?", row.seq);
        this.enqueueHub({
          kind: "message_recalled",
          snapshot: this.hubSnapshot(),
          msgId,
          seq: row.seq,
          recalledAt: now,
          recalledBy: meActor,
        });
      });
      await this.flushHub();
      return json({ ok: true, recalledAt: now });
    }

    // POST /messages/:msgId/reactions（切换表情回应）
    if (seg.length === 3 && seg[0] === "messages" && seg[2] === "reactions" && m === "POST") {
      const msgId = seg[1];
      const row = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).toArray()[0];
      if (!row || row.seq < me.visible_from_seq || row.recalled_at) return fail("消息不存在", 404);
      const b = await req.json<any>().catch(() => ({}));
      const emoji = typeof b.emoji === "string" ? b.emoji.trim() : "";
      if (!emoji || emoji.length > 16) return fail("表情无效");

      const reactions: ImReaction[] = [];
      this.ctx.storage.transactionSync(() => {
        const exists = this.sql.exec(
          "SELECT 1 FROM room_reactions WHERE msg_id = ? AND actor_id = ? AND emoji = ?",
          msgId, meActor, emoji
        ).toArray().length > 0;
        if (exists) {
          this.sql.exec("DELETE FROM room_reactions WHERE msg_id = ? AND actor_id = ? AND emoji = ?", msgId, meActor, emoji);
        } else {
          this.sql.exec(
            "INSERT INTO room_reactions(msg_id, actor_id, emoji, created_at) VALUES(?, ?, ?, ?)",
            msgId, meActor, emoji, Date.now()
          );
        }
        const byEmoji = new Map<string, string[]>();
        for (const r of this.sql.exec<{ emoji: string; actor_id: string }>(
          "SELECT emoji, actor_id FROM room_reactions WHERE msg_id = ? ORDER BY created_at ASC", msgId
        ).toArray()) {
          const list = byEmoji.get(r.emoji) ?? [];
          list.push(r.actor_id);
          byEmoji.set(r.emoji, list);
        }
        for (const [e, actors] of byEmoji) reactions.push({ emoji: e, actors });
        this.enqueueHub({ kind: "reaction_updated", msgId, reactions, snapshot: this.hubSnapshot() });
      });
      await this.flushHub();
      return json({ reactions });
    }

    // POST /read（单调推进已读水位，多端同步清红点）
    if (seg.length === 1 && seg[0] === "read" && m === "POST") {
      const b = await req.json<any>().catch(() => ({}));
      const maxSeq = this.lastSeq();
      const targetSeq = Math.min(maxSeq, Math.max(me.read_seq, Number(b.seq ?? maxSeq) || 0));
      if (targetSeq > me.read_seq) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("UPDATE room_members SET read_seq = ? WHERE actor_id = ?", targetSeq, meActor);
          this.enqueueHub({
            kind: "read_updated",
            actorId: meActor,
            readSeq: targetSeq,
            snapshot: this.hubSnapshot(),
          });
        });
        await this.flushHub();
      }
      return json({ ok: true, readSeq: targetSeq });
    }

    // GET /search?q=（单会话全文检索，严守 visible_from_seq 且排除已撤回）
    if (seg.length === 1 && seg[0] === "search" && m === "GET") {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
      if (!q) return json({ messages: [] });
      let rows: MessageRow[] = [];
      if (this.ftsReady) {
        try {
          const terms = q.split(/\s+/).filter(Boolean).map(t => `"${t.replace(/"/g, '""')}"`).join(" ");
          rows = this.sql.exec<MessageRow>(
            `SELECT m.* FROM room_messages m JOIN room_messages_fts f ON f.rowid = m.seq
             WHERE room_messages_fts MATCH ? AND m.seq >= ? AND m.recalled_at IS NULL
             ORDER BY m.seq DESC LIMIT 50`,
            terms, me.visible_from_seq
          ).toArray();
        } catch {
          rows = [];
        }
      }
      if (!rows.length) {
        const escaped = q.replace(/[%_\\]/g, "\\$&");
        rows = this.sql.exec<MessageRow>(
          `SELECT * FROM room_messages
           WHERE seq >= ? AND recalled_at IS NULL AND content LIKE ? ESCAPE '\\'
           ORDER BY seq DESC LIMIT 50`,
          me.visible_from_seq, `%${escaped}%`
        ).toArray();
      }
      return json({ messages: this.hydrateMessages(rows, me.visible_from_seq, access.members) });
    }

    // POST /files（上传附件到 R2，上限 20 MiB）
    if (seg.length === 1 && seg[0] === "files" && m === "POST") {
      if (this.meta("archived_at")) return fail("该会话已归档", 403);
      let fileName = "file";
      let mime = "application/octet-stream";
      let bytes: ArrayBuffer;
      const ct = (req.headers.get("content-type") ?? "").toLowerCase();
      if (ct.includes("multipart/form-data")) {
        const form = await req.formData();
        const f = form.get("file");
        if (!f || typeof f === "string") return fail("缺少上传文件");
        fileName = sanitizeFileName(f.name || "file");
        mime = (f.type || "application/octet-stream").slice(0, 120);
        if (f.size > IM_MAX_FILE_BYTES) return fail("文件不能超过 20 MB", 413);
        bytes = await f.arrayBuffer();
      } else {
        const rawName = req.headers.get("x-file-name");
        fileName = sanitizeFileName(rawName ? decodeURIComponent(rawName) : "file");
        mime = (req.headers.get("content-type") || "application/octet-stream").split(";")[0].trim().slice(0, 120);
        bytes = await req.arrayBuffer();
      }
      if (!bytes.byteLength) return fail("文件为空");
      if (bytes.byteLength > IM_MAX_FILE_BYTES) return fail("文件不能超过 20 MB", 413);

      const fileId = randomId("f-", 16);
      const r2Key = `o/${orgId}/im/${this.channelId}/${fileId}`;
      await this.env.FILES.put(r2Key, bytes, { httpMetadata: { contentType: mime } });
      this.sql.exec(
        "INSERT INTO room_files(id, r2_key, name, mime, size, uploaded_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
        fileId, r2Key, fileName, mime, bytes.byteLength, caller.userId, Date.now()
      );
      return json({ file: { id: fileId, name: fileName, mime, size: bytes.byteLength } }, 201);
    }

    // GET /files/:fileId（鉴权下载附件）
    if (seg.length === 2 && seg[0] === "files" && m === "GET") {
      const f = this.sql.exec<FileRow>("SELECT * FROM room_files WHERE id = ?", seg[1]).toArray()[0];
      if (!f) return fail("文件不存在", 404);
      const obj = await this.env.FILES.get(f.r2_key);
      if (!obj) return fail("文件已不存在", 404);
      const inline = url.searchParams.get("inline") === "1" && SAFE_INLINE_IMAGES.has(f.mime.toLowerCase());
      const disp = `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`;
      return new Response(obj.body, {
        headers: {
          "content-type": inline ? f.mime : "application/octet-stream",
          "content-disposition": disp,
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=3600",
        },
      });
    }

    // GET /members
    if (seg.length === 1 && seg[0] === "members" && m === "GET") {
      return json({
        members: this.allMembers().map(row => {
          const uid = actorUserId(row.actor_id);
          return {
            actorId: row.actor_id,
            userId: uid,
            ownerUserId: row.owner_user_id ?? actorAssistantOwnerId(row.actor_id),
            ownerName: this.ownerNameOf(row.actor_id, access),
            actorType: row.actor_type,
            name: this.nameOf(row.actor_id, access),
            email: uid ? (access.members[uid]?.email ?? null) : null,
            role: row.role,
            readSeq: row.read_seq,
            joinedAt: row.joined_at,
          };
        }),
      });
    }

    // POST /members（拉人或拉助手入群，默认 showHistory=true，取消则仅可见入群后消息）
    if (seg.length === 1 && seg[0] === "members" && m === "POST") {
      if (this.kind === "dm") return fail("私聊不能添加成员", 400);
      if (this.meta("archived_at")) return fail("该群已归档", 403);
      const b = await req.json<any>().catch(() => ({}));
      const userIds: string[] = Array.isArray(b.userIds)
        ? [...new Set<string>(b.userIds.map((x: unknown) => String(x)).filter(Boolean))]
        : [];
      const rawActorIds: string[] = Array.isArray(b.actorIds)
        ? [...new Set<string>(b.actorIds.map((x: unknown) => String(x)).filter(Boolean))]
        : [];
      if (this.kind === "dept" && userIds.length > 0) {
        return fail("部门群人类成员随部门自动同步，仅支持邀请助手加入", 400);
      }

      const toAdd: { actorId: string; actorType: ImActorType; ownerUserId: string | null; role: ImMemberRole; label: string }[] = [];
      for (const uid of userIds) {
        if (access.members[uid]?.status !== "active") continue;
        const aid = userActor(uid);
        if (this.getMember(aid)) continue;
        toAdd.push({
          actorId: aid,
          actorType: "user",
          ownerUserId: null,
          role: "member",
          label: access.members[uid]?.name || uid,
        });
      }
      for (const aid of rawActorIds) {
        if (this.getMember(aid)) continue;
        const bid = actorBotId(aid);
        if (bid) {
          const bot = access.bots?.[bid];
          if (!bot || !bot.enabled) continue;
          toAdd.push({
            actorId: aid,
            actorType: "org_bot",
            ownerUserId: null,
            role: "bot",
            label: bot.name,
          });
          continue;
        }
        const ownerUid = actorAssistantOwnerId(aid);
        if (ownerUid) {
          const ma = access.memberAssistants?.[ownerUid];
          if (access.members[ownerUid]?.status !== "active" || !ma || !ma.enabled) continue;
          toAdd.push({
            actorId: aid,
            actorType: "user_assistant",
            ownerUserId: ownerUid,
            role: "bot",
            label: ma.displayName,
          });
        }
      }

      if (!toAdd.length) return fail("没有可添加的活跃成员或已启用助手");
      if (this.allMembers().length + toAdd.length > IM_MAX_GROUP_MEMBERS) {
        return fail(`群成员不能超过 ${IM_MAX_GROUP_MEMBERS} 人`);
      }

      const showHistory = b.showHistory !== false; // D7 默认勾选可查看历史消息
      const now = Date.now();
      const added: string[] = [];
      this.ctx.storage.transactionSync(() => {
        const nextSeq = this.lastSeq() + 1;
        const visibleFrom = showHistory ? 0 : nextSeq;
        for (const item of toAdd) {
          if (this.getMember(item.actorId)) continue;
          this.sql.exec(
            `INSERT INTO room_members(actor_id, actor_type, owner_user_id, role, visible_from_seq, read_seq, pinned, muted, joined_at)
             VALUES(?, ?, ?, ?, ?, ?, 0, 0, ?)`,
            item.actorId,
            item.actorType,
            item.ownerUserId,
            item.role,
            item.actorType === "user" ? visibleFrom : 0,
            item.actorType === "user" ? (showHistory ? 0 : nextSeq - 1) : 0,
            now,
          );
          added.push(item.actorType === "user" ? (actorUserId(item.actorId) ?? item.actorId) : item.actorId);
        }
        if (added.length) {
          const names = toAdd.map((x) => x.label).join("、");
          const msgId = randomId("m-", 16);
          this.sql.exec(
            `INSERT INTO room_messages(id, sender_id, sender_type, kind, content, created_at)
             VALUES(?, ?, 'user', 'system', ?, ?)`,
            msgId, meActor, `${this.nameOf(meActor, access)} 邀请 ${names} 加入群聊`, now
          );
          this.enqueueHub({ kind: "members_updated", snapshot: this.hubSnapshot(), removedActors: [] });
        }
      });
      if (added.length) {
        this.audit(caller.userId, "im.member.add", this.channelId, `${added.length} 项`);
        await this.flushHub();
      }
      return json({ ok: true, added });
    }

    // DELETE /members/:actorId（退群、群主/管理员移出成员或助手、本人移出自己的助理）
    if (seg.length === 2 && seg[0] === "members" && m === "DELETE") {
      if (this.kind === "dm") return fail("私聊不支持移除成员", 400);
      const rawTarget = seg[1];
      const targetActor = rawTarget.startsWith("u:") || rawTarget.startsWith("bot:") || rawTarget.startsWith("ua:")
        ? rawTarget
        : userActor(rawTarget);
      const target = this.getMember(targetActor);
      if (!target) return fail("成员不在群中", 404);
      const targetIsBot = isBotActor(targetActor);
      if (this.kind === "dept" && !targetIsBot) return fail("部门群成员随部门自动同步", 400);

      const self = targetActor === meActor;
      const isOwnAssistant = target.actor_type === "user_assistant" && (target.owner_user_id === caller.userId || actorAssistantOwnerId(targetActor) === caller.userId);
      const isGroupAdmin = me.role === "owner" || me.role === "admin" || isAdmin(access.role as "owner" | "admin" | "member" | null);
      if (!self && !isOwnAssistant && !isGroupAdmin) return fail("需要群主或群管理员权限", 403);
      if (!self && target.role === "owner") return fail("不能移出群主", 403);

      if (targetIsBot) this.abortBotRuns(targetActor);

      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM room_members WHERE actor_id = ?", targetActor);
        if (target.role === "owner") {
          const nextOwner = this.allMembers().find(x => x.actor_type === "user");
          if (nextOwner) this.sql.exec("UPDATE room_members SET role = 'owner' WHERE actor_id = ?", nextOwner.actor_id);
        }
        const msgId = randomId("m-", 16);
        const text = self
          ? `${this.nameOf(targetActor, access)} 退出了群聊`
          : `${this.nameOf(targetActor, access)} 被移出了群聊`;
        this.sql.exec(
          `INSERT INTO room_messages(id, sender_id, sender_type, kind, content, created_at)
           VALUES(?, ?, 'user', 'system', ?, ?)`,
          msgId, meActor, text, now
        );
        this.enqueueHub({ kind: "members_updated", snapshot: this.hubSnapshot(), removedActors: [targetActor] });
      });
      this.audit(caller.userId, self ? "im.member.leave" : "im.member.remove", this.channelId, targetActor);
      await this.flushHub();
      if (!targetIsBot) {
        await this.evictActorFromActiveMeeting(targetActor, access.members, self ? undefined : caller.userId);
      }
      return json({ ok: true });
    }

    // POST /bot-runs/abort（D11 随时停止当前助手生成）
    if (seg.length === 2 && seg[0] === "bot-runs" && seg[1] === "abort" && m === "POST") {
      const aborted = this.abortBotRuns();
      return json({ ok: true, aborted });
    }

    // PATCH /settings（个人置顶/静音，或群主/群管改群名/公告/助手接力/归档）
    if (seg.length === 1 && seg[0] === "settings" && m === "PATCH") {
      const b = await req.json<any>().catch(() => ({}));
      const isGroupAdmin = this.kind !== "dm" && (me.role === "owner" || me.role === "admin");
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        if (typeof b.pinned === "boolean") {
          this.sql.exec("UPDATE room_members SET pinned = ? WHERE actor_id = ?", b.pinned ? 1 : 0, meActor);
        }
        if (typeof b.muted === "boolean") {
          this.sql.exec("UPDATE room_members SET muted = ? WHERE actor_id = ?", b.muted ? 1 : 0, meActor);
        }
        if (typeof b.name === "string") {
          if (!isGroupAdmin || this.kind === "dept") throw Object.assign(new Error("没有修改群名称的权限"), { status: 403 });
          const nextName = b.name.trim().slice(0, IM_MAX_GROUP_NAME);
          if (!nextName) throw Object.assign(new Error("群名称不能为空"), { status: 400 });
          this.setMeta("name", nextName);
        }
        if (typeof b.announcement === "string") {
          if (!isGroupAdmin) throw Object.assign(new Error("需要群主或管理员权限"), { status: 403 });
          this.setMeta("announcement", b.announcement.trim().slice(0, IM_MAX_ANNOUNCEMENT));
        }
        if (typeof b.allowBotRelay === "boolean") {
          if (!isGroupAdmin) throw Object.assign(new Error("需要群主或管理员权限"), { status: 403 });
          this.setMeta("allow_bot_relay", b.allowBotRelay ? "1" : "0");
        }
        if (b.archived === true) {
          if (!isGroupAdmin) throw Object.assign(new Error("需要群主或管理员权限"), { status: 403 });
          if (!this.meta("archived_at")) {
            this.setMeta("archived_at", String(now));
            const msgId = randomId("m-", 16);
            this.sql.exec(
              `INSERT INTO room_messages(id, sender_id, sender_type, kind, content, created_at)
               VALUES(?, ?, 'user', 'system', '该群组已归档', ?)`,
              msgId, meActor, now
            );
          }
        }
        this.enqueueHub({ kind: "sync_channel", snapshot: this.hubSnapshot() });
      });
      if (b.archived === true) {
        this.abortBotRuns();
        this.audit(caller.userId, "im.group.archive", this.channelId);
        const active = this.activeMeetingRow();
        if (active) await this.finishMeeting(active, "ended", meActor, "群组已归档，通话结束", access.members);
      }
      await this.flushHub();
      const refreshedMe = this.getMember(meActor)!;
      return json({ channel: this.buildSummary(refreshedMe, access) });
    }

    // MARK: Huddle / WebRTC 会议接口

    // GET /meetings/active
    if (seg.length === 2 && seg[0] === "meetings" && seg[1] === "active" && m === "GET") {
      const active = this.activeMeetingRow();
      return json({ meeting: active ? this.serializeMeeting(active, access.members) : null });
    }

    // POST /meetings（发起 1:1 通话或群组 Huddle；若已有进行中会议则直接加入）
    if (seg.length === 1 && seg[0] === "meetings" && m === "POST") {
      if (this.meta("archived_at")) return fail("该群已归档，无法发起通话", 403);
      if (this.kind === "dm") {
        const peer = this.allMembers().find((x) => x.actor_id !== meActor);
        if (peer && isBotActor(peer.actor_id)) return fail("不支持与助手发起音视频通话", 400);
      }
      const b = await req.json<any>().catch(() => ({}));
      const platform: ImClientPlatform = b.platform === "mobile" ? "mobile" : "desktop";
      const cfg = await this.rtcConfig();
      if (!cfg) return fail("管理员尚未配置音视频服务", 503);

      const now = Date.now();
      let meeting = this.activeMeetingRow();
      const adapter = createRtcAdapter(cfg);

      if (meeting) {
        // 已有会议：幂等加入（若 1:1 正在响铃且被叫方点击发起/加入，自动转为接听）
        const wasRinging = meeting.status === "ringing";
        const isCalleeAccepting = wasRinging && meeting.started_by !== meActor;
        this.ctx.storage.transactionSync(() => {
          if (isCalleeAccepting) {
            this.sql.exec("UPDATE room_meetings SET status = 'active', started_at = ? WHERE id = ?", now, meeting!.id);
          }
          this.sql.exec(
            `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen)
             VALUES(?, ?, 'joined', ?, NULL, ?)
             ON CONFLICT(meeting_id, actor_id) DO UPDATE SET state='joined', joined_at=COALESCE(joined_at, excluded.joined_at), left_at=NULL, last_seen=excluded.last_seen`,
            meeting!.id, meActor, now, now,
          );
          const refreshed = this.meetingById(meeting!.id)!;
          const snap = this.hubSnapshot();
          if (isCalleeAccepting) {
            this.enqueueHub({
              kind: "call_handled",
              meetingId: refreshed.id,
              calleeUserId: caller.userId,
              reason: "accepted",
              snapshot: snap,
            });
          }
          this.enqueueHub({
            kind: "meeting_updated",
            meeting: this.serializeMeeting(refreshed, access.members),
            snapshot: snap,
          });
        });
        await this.flushHub();
        await this.scheduleNextAlarm();
        const refreshed = this.meetingById(meeting.id)!;
        const rtc = await adapter.issueToken({
          roomName: this.roomNameFor(refreshed.id),
          identity: meActor,
          name: this.nameOf(meActor, access.members),
          platform: platform as RtcClientPlatform,
          metadata: JSON.stringify({ channelId: this.channelId, meetingId: refreshed.id, platform }),
        });
        return json({ meeting: this.serializeMeeting(refreshed, access.members), rtc });
      }

      const meetingId = randomId("mt-", 14);
      const isDm = this.kind === "dm";
      const requestedKind = String(b.kind ?? "");
      const kind: ImMeetingKind = isDm
        ? (requestedKind === "direct_video" ? "direct_video" : "direct_audio")
        : "group_meeting";
      const peer = isDm ? this.allMembers().find((x) => x.actor_id !== meActor) : null;
      const peerUid = peer ? actorUserId(peer.actor_id) : null;
      if (isDm && !peerUid) return fail("找不到对方成员", 404);
      if (isDm && peerUid && access.members[peerUid]?.status !== "active") return fail("对方已不在组织中", 403);

      const status: ImMeetingStatus = isDm ? "ringing" : "active";
      let invite: ImIncomingCall | null = null;
      const ringExpiresAt = now + this.ringTimeoutMs();

      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT INTO room_meetings(id, kind, provider_kind, started_by, status, created_at, started_at)
           VALUES(?, ?, 'livekit', ?, ?, ?, ?)`,
          meetingId, kind, meActor, status, now, isDm ? null : now,
        );
        this.sql.exec(
          `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, last_seen)
           VALUES(?, ?, 'joined', ?, ?)`,
          meetingId, meActor, now, now,
        );
        if (isDm && peer) {
          this.sql.exec(
            `INSERT INTO room_meeting_participants(meeting_id, actor_id, state)
             VALUES(?, ?, 'ringing')`,
            meetingId, peer.actor_id,
          );
          invite = {
            meetingId,
            orgId: this.orgId,
            channelId: this.channelId,
            channelName: this.nameOf(meActor, access.members),
            callerActorId: meActor,
            callerUserId: caller.userId,
            callerName: this.nameOf(meActor, access.members),
            kind: kind as "direct_audio" | "direct_video",
            expiresAt: ringExpiresAt,
          };
        }
        const created = this.meetingById(meetingId)!;
        const summary = this.serializeMeeting(created, access.members);
        const snap = this.hubSnapshot();
        if (invite && peerUid) {
          this.enqueueHub({
            kind: "call_invite",
            calleeUserId: peerUid,
            call: invite,
            snapshot: snap,
          });
        } else {
          const card = this.insertCallCardMessage(meActor, `${this.nameOf(meActor, access.members)} 发起了群组语音/视频通话`, now, access.members);
          const snapWithCard = this.hubSnapshot();
          this.enqueueHub({
            kind: "message_new",
            message: card,
            senderUserId: caller.userId,
            mentions: [],
            snapshot: snapWithCard,
          });
        }
        this.enqueueHub({
          kind: "meeting_updated",
          meeting: summary,
          snapshot: this.hubSnapshot(),
        });
      });

      this.audit(caller.userId, "im.meeting.start", this.channelId, `${meetingId}:${kind}`);
      await this.flushHub();
      await this.scheduleNextAlarm();

      const created = this.meetingById(meetingId)!;
      const rtc = await adapter.issueToken({
        roomName: this.roomNameFor(meetingId),
        identity: meActor,
        name: this.nameOf(meActor, access.members),
        platform: platform as RtcClientPlatform,
        metadata: JSON.stringify({ channelId: this.channelId, meetingId, platform }),
      });
      return json({ meeting: this.serializeMeeting(created, access.members), rtc }, 201);
    }

    // POST /meetings/:meetingId/join（接听 1:1 来电或加入群组 Huddle）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "join" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return fail("通话已结束", 404);
      const b = await req.json<any>().catch(() => ({}));
      const platform: ImClientPlatform = b.platform === "mobile" ? "mobile" : "desktop";
      const cfg = await this.rtcConfig();
      if (!cfg) return fail("管理员尚未配置音视频服务", 503);

      const now = Date.now();
      const wasRinging = meeting.status === "ringing" && meeting.started_by !== meActor;
      this.ctx.storage.transactionSync(() => {
        if (wasRinging) {
          this.sql.exec("UPDATE room_meetings SET status = 'active', started_at = ? WHERE id = ?", now, meeting.id);
        }
        this.sql.exec(
          `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen)
           VALUES(?, ?, 'joined', ?, NULL, ?)
           ON CONFLICT(meeting_id, actor_id) DO UPDATE SET state='joined', joined_at=COALESCE(joined_at, excluded.joined_at), left_at=NULL, last_seen=excluded.last_seen`,
          meeting.id, meActor, now, now,
        );
        const refreshed = this.meetingById(meeting.id)!;
        const snap = this.hubSnapshot();
        if (wasRinging) {
          this.enqueueHub({
            kind: "call_handled",
            meetingId: meeting.id,
            calleeUserId: caller.userId,
            reason: "accepted",
            snapshot: snap,
          });
        }
        this.enqueueHub({
          kind: "meeting_updated",
          meeting: this.serializeMeeting(refreshed, access.members),
          snapshot: snap,
        });
      });

      await this.flushHub();
      await this.scheduleNextAlarm();

      const refreshed = this.meetingById(meeting.id)!;
      const rtc = await createRtcAdapter(cfg).issueToken({
        roomName: this.roomNameFor(meeting.id),
        identity: meActor,
        name: this.nameOf(meActor, access.members),
        platform: platform as RtcClientPlatform,
        metadata: JSON.stringify({ channelId: this.channelId, meetingId: meeting.id, platform }),
      });
      return json({ meeting: this.serializeMeeting(refreshed, access.members), rtc });
    }

    // POST /meetings/:meetingId/decline（被叫拒接 1:1 来电，全端同步停铃）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "decline" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || meeting.status !== "ringing") return json({ ok: true });
      await this.finishMeeting(meeting, "declined", meActor, `${this.nameOf(meActor, access.members)} 拒绝了通话`, access.members);
      return json({ ok: true });
    }

    // POST /meetings/:meetingId/leave（离开通话；若无人留守或主叫取消响铃则结束）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "leave" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return json({ ok: true });
      const now = Date.now();
      if (meeting.status === "ringing" && meeting.started_by === meActor) {
        await this.finishMeeting(meeting, "missed", meActor, `${this.nameOf(meActor, access.members)} 取消了通话`, access.members);
        return json({ ok: true, ended: true });
      }
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          "UPDATE room_meeting_participants SET state = 'left', left_at = ? WHERE meeting_id = ? AND actor_id = ?",
          now, meeting.id, meActor,
        );
        if (meeting.screen_sharer_id === meActor) {
          this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", meeting.id);
        }
      });
      const refreshed = this.meetingById(meeting.id)!;
      const stillJoined = this.meetingParticipants(meeting.id).filter((p) => p.state === "joined");
      if (stillJoined.length === 0 || (this.kind === "dm" && stillJoined.length < 2)) {
        const dur = refreshed.started_at ? ` · 时长 ${formatDurationText(now - refreshed.started_at)}` : "";
        await this.finishMeeting(refreshed, "ended", meActor, `通话已结束${dur}`, access.members);
        return json({ ok: true, ended: true });
      }
      this.enqueueHub({
        kind: "meeting_updated",
        meeting: this.serializeMeeting(refreshed, access.members),
        snapshot: this.hubSnapshot(),
      });
      await this.flushHub();
      await this.scheduleNextAlarm();
      return json({ ok: true, ended: false, meeting: this.serializeMeeting(refreshed, access.members) });
    }

    // POST /meetings/:meetingId/end（发起人/群主/群管/组织管理员结束全员会议）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "end" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return json({ ok: true });
      const allowed = meeting.started_by === meActor
        || me.role === "owner"
        || me.role === "admin"
        || isAdmin(access.role as "owner" | "admin" | "member" | null);
      if (!allowed) return fail("只有发起人或管理员可结束全员通话", 403);
      const now = Date.now();
      const dur = meeting.started_at ? ` · 时长 ${formatDurationText(now - meeting.started_at)}` : "";
      await this.finishMeeting(meeting, "ended", meActor, `${this.nameOf(meActor, access.members)} 结束了通话${dur}`, access.members);
      return json({ ok: true });
    }

    // POST /meetings/:meetingId/kick（发起人/管理员移出参与者并通知 LiveKit）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "kick" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || meeting.status !== "active") return fail("通话已结束", 404);
      const allowed = meeting.started_by === meActor
        || me.role === "owner"
        || me.role === "admin"
        || isAdmin(access.role as "owner" | "admin" | "member" | null);
      if (!allowed) return fail("没有移出参与者的权限", 403);
      const b = await req.json<any>().catch(() => ({}));
      const rawTarget = String(b.actorId ?? b.userId ?? "").trim();
      if (!rawTarget) return fail("请指定参与者");
      const targetActor = rawTarget.startsWith("u:") ? rawTarget : userActor(rawTarget);
      if (targetActor === meActor) return fail("不能移出自己");
      await this.evictActorFromActiveMeeting(targetActor, access.members, caller.userId);
      const refreshed = this.meetingById(meeting.id);
      return json({ ok: true, meeting: refreshed ? this.serializeMeeting(refreshed, access.members) : null });
    }

    // POST /meetings/:meetingId/heartbeat（客户端每 30 秒续租，无 Webhook 时的兜底）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "heartbeat" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return fail("通话已结束", 404);
      const now = Date.now();
      this.sql.exec(
        "UPDATE room_meeting_participants SET last_seen = ? WHERE meeting_id = ? AND actor_id = ? AND state = 'joined'",
        now, meeting.id, meActor,
      );
      await this.scheduleNextAlarm();
      return json({ ok: true, at: now });
    }

    // POST /meetings/:meetingId/screen-share/claim（单人屏幕/窗口共享锁，仅桌面端）
    if (seg.length === 4 && seg[0] === "meetings" && seg[2] === "screen-share" && seg[3] === "claim" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || meeting.status !== "active") return fail("通话未进行中", 404);
      const b = await req.json<any>().catch(() => ({}));
      if (b.platform === "mobile") return fail("移动端不支持发起屏幕共享，仅支持观看", 403);
      const part = this.meetingParticipants(meeting.id).find((p) => p.actor_id === meActor);
      if (!part || part.state !== "joined") return fail("请先加入通话", 403);

      const force = b.force === true;
      const currentSharer = meeting.screen_sharer_id;
      if (currentSharer && currentSharer !== meActor && !force) {
        return json({
          conflict: true,
          currentSharerId: currentSharer,
          currentSharerName: this.nameOf(currentSharer, access.members),
        }, 409);
      }

      const displaced = currentSharer && currentSharer !== meActor ? currentSharer : null;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE room_meetings SET screen_sharer_id = ? WHERE id = ?", meActor, meeting.id);
        const refreshed = this.meetingById(meeting.id)!;
        const snap = this.hubSnapshot();
        if (displaced) {
          this.enqueueHub({
            kind: "screen_share_revoked",
            meetingId: meeting.id,
            targetUserId: actorUserId(displaced),
            takenByActorId: meActor,
            takenByName: this.nameOf(meActor, access.members),
            snapshot: snap,
          });
        }
        this.enqueueHub({
          kind: "meeting_updated",
          meeting: this.serializeMeeting(refreshed, access.members),
          snapshot: snap,
        });
      });
      await this.flushHub();
      const refreshed = this.meetingById(meeting.id)!;
      return json({ ok: true, meeting: this.serializeMeeting(refreshed, access.members) });
    }

    // POST /meetings/:meetingId/screen-share/release
    if (seg.length === 4 && seg[0] === "meetings" && seg[2] === "screen-share" && seg[3] === "release" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting) return json({ ok: true });
      if (meeting.screen_sharer_id === meActor) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", meeting.id);
          const refreshed = this.meetingById(meeting.id)!;
          this.enqueueHub({
            kind: "meeting_updated",
            meeting: this.serializeMeeting(refreshed, access.members),
            snapshot: this.hubSnapshot(),
          });
        });
        await this.flushHub();
      }
      return json({ ok: true });
    }

    // POST /meetings/:meetingId/summary（将会议纪要卡片发回当前会话并关联笔记链接）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "summary" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting) return fail("通话记录不存在", 404);
      const b = await req.json<any>().catch(() => ({}));
      const title = String(b.title ?? "会议纪要").trim().slice(0, 120) || "会议纪要";
      const noteRef = typeof b.noteRef === "string" && /^\/[a-zA-Z0-9/_-]+$/.test(b.noteRef.trim()) ? b.noteRef.trim() : null;
      const excerpt = typeof b.excerpt === "string" ? b.excerpt.trim().slice(0, 2000) : "";
      const now = Date.now();
      const lines = [`**${title}**`];
      if (excerpt) lines.push("", excerpt);
      if (noteRef) lines.push("", `[查看完整纪要](${noteRef})`);
      const cardText = lines.join("\n");
      let message!: ImMessage;
      this.ctx.storage.transactionSync(() => {
        if (noteRef) {
          this.sql.exec("UPDATE room_meetings SET summary_note_ref = ? WHERE id = ?", noteRef, meeting.id);
        }
        message = this.insertCallCardMessage(meActor, cardText, now, access.members);
        this.enqueueHub({
          kind: "message_new",
          message,
          senderUserId: caller.userId,
          mentions: [],
          snapshot: this.hubSnapshot(),
        });
      });
      await this.flushHub();
      return json({ ok: true, message });
    }

    return fail("接口不存在", 404);
  }
}
