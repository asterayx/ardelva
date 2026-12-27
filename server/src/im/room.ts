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
  root_msg_id: string | null;
  trigger_user_id: string;
  bot_actor_id: string;
  bot_hop: number;
  status: ImBotRunStatus;
  reply_msg_id: string | null;
  error: string | null;
  lease_until: number | null;
  auth_epoch: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
};

type RtcCleanupRow = {
  id: string;
  action: "delete_room" | "remove_participant" | "revoke_screen_share";
  room_name: string;
  identity: string | null;
  attempts: number;
  next_retry_at: number;
  created_at: number;
};

const BOT_LEASE_MS = 90_000;
const BOT_MAX_QUEUED = 12;
const BOT_MAX_ROOT_FANOUT = 4;
const BOT_MAX_RUNS_PER_MINUTE = 20;
const MOBILE_UA_RE = /iPhone|iPad|iPod|Android|Mobile|HarmonyOS/i;

/** P0-06：未知/缺省平台默认按受限移动端处理；若 User-Agent 为移动设备则强制降级为 mobile，杜绝客户端伪造桌面平台 */
function detectClientPlatform(req: Request, requestedPlatform: unknown): ImClientPlatform {
  const ua = req.headers.get("user-agent") ?? "";
  if (MOBILE_UA_RE.test(ua)) return "mobile";
  return requestedPlatform === "desktop" ? "desktop" : "mobile";
}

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
      CREATE TABLE IF NOT EXISTS room_message_attachments (
        file_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        msg_seq INTEGER NOT NULL,
        PRIMARY KEY (file_id, msg_id)
      );
      CREATE INDEX IF NOT EXISTS room_msg_att_file ON room_message_attachments(file_id, msg_seq);
      CREATE TABLE IF NOT EXISTS room_webhook_events (
        event_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_rtc_cleanup (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        room_name TEXT NOT NULL,
        identity TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL,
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
        root_msg_id TEXT,
        trigger_user_id TEXT NOT NULL,
        bot_actor_id TEXT NOT NULL,
        bot_hop INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        reply_msg_id TEXT,
        error TEXT,
        lease_until INTEGER,
        auth_epoch TEXT,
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
    // 兼容已有 SQLite 表结构：安全补齐新增列
    for (const col of [
      "ALTER TABLE room_bot_runs ADD COLUMN root_msg_id TEXT",
      "ALTER TABLE room_bot_runs ADD COLUMN lease_until INTEGER",
      "ALTER TABLE room_bot_runs ADD COLUMN auth_epoch TEXT",
    ]) {
      try { this.sql.exec(col); } catch {}
    }
    // P0-02：历史数据回填 room_message_attachments
    try {
      const hasFiles = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM room_files").one().n;
      const hasLinks = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM room_message_attachments").one().n;
      if (hasFiles > 0 && hasLinks === 0) {
        const msgs = this.sql.exec<{ id: string; seq: number; attachments_json: string }>(
          "SELECT id, seq, attachments_json FROM room_messages WHERE attachments_json != '[]'",
        ).toArray();
        for (const msg of msgs) {
          try {
            const arr = JSON.parse(msg.attachments_json) as { id?: string }[];
            if (Array.isArray(arr)) {
              for (const att of arr) {
                if (att?.id) {
                  this.sql.exec(
                    "INSERT OR IGNORE INTO room_message_attachments(file_id, msg_id, msg_seq) VALUES(?, ?, ?)",
                    att.id, msg.id, msg.seq,
                  );
                }
              }
            }
          } catch {}
        }
      }
    } catch {}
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

  /** P0-04：严禁在组织级审计日志暴露 DM 频道 ID */
  private auditTargetChannel(): string {
    return this.kind === "dm" ? "dm" : this.channelId;
  }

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

  /** P1-11：将失败的远端 LiveKit 清理/撤权操作持久化到 room_rtc_cleanup，由 alarm 指数退避重试 */
  private queueRtcCleanup(
    action: RtcCleanupRow["action"],
    roomName: string,
    identity: string | null = null,
  ) {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO room_rtc_cleanup(id, action, room_name, identity, attempts, next_retry_at, created_at)
       VALUES(?, ?, ?, ?, 0, ?, ?)`,
      randomId("rc-", 12), action, roomName, identity, now + 3_000, now,
    );
  }

  private async flushRtcCleanup() {
    const now = Date.now();
    const due = this.sql.exec<RtcCleanupRow>(
      "SELECT * FROM room_rtc_cleanup WHERE next_retry_at <= ? ORDER BY created_at ASC LIMIT 20",
      now,
    ).toArray();
    if (!due.length) return;
    const cfg = await this.rtcConfig().catch(() => null);
    if (!cfg) return;
    const adapter = createRtcAdapter(cfg);
    for (const row of due) {
      try {
        if (row.action === "delete_room") {
          await adapter.deleteRoom(row.room_name);
        } else if (row.action === "remove_participant" && row.identity) {
          await adapter.removeParticipant(row.room_name, row.identity);
        } else if (row.action === "revoke_screen_share" && row.identity) {
          await adapter.updateParticipantPermissions(row.room_name, row.identity, ["camera", "microphone"]);
        }
        this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", row.id);
      } catch (e) {
        console.error("[im-room] rtc cleanup retry failed", row.action, e);
        const attempts = row.attempts + 1;
        if (attempts >= 8) {
          this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", row.id);
        } else {
          const delay = Math.min(300_000, 3_000 * Math.pow(2, attempts));
          this.sql.exec(
            "UPDATE room_rtc_cleanup SET attempts = ?, next_retry_at = ? WHERE id = ?",
            attempts, now + delay, row.id,
          );
        }
      }
    }
  }

  /** P1-05：DO 重启或租约超时后清理遗留 running 任务并唤醒 queued 队列 */
  private recoverExpiredBotRuns() {
    const now = Date.now();
    const expired = this.sql.exec<BotRunRow>(
      `SELECT * FROM room_bot_runs
       WHERE status = 'running' AND (
         (lease_until IS NOT NULL AND lease_until <= ?)
         OR (lease_until IS NULL AND COALESCE(started_at, created_at) <= ?)
       )`,
      now, now - BOT_LEASE_MS,
    ).toArray();
    for (const r of expired) {
      if (this.activeBotAbort?.runId === r.id) continue;
      this.sql.exec(
        "UPDATE room_bot_runs SET status = 'failed', error = '执行超时或节点重启', finished_at = ? WHERE id = ? AND status = 'running'",
        now, r.id,
      );
    }
    const hasQueued = this.sql.exec<{ n: number }>(
      "SELECT COUNT(*) n FROM room_bot_runs WHERE status = 'queued'",
    ).one().n;
    if (hasQueued > 0 && !this.botQueueRunning) {
      this.ctx.waitUntil(this.drainBotQueue());
    }
  }

  async alarm() {
    await this.flushHub();
    if (!this.initialized) return;
    await this.flushRtcCleanup();
    this.recoverExpiredBotRuns();
    // 清理超过 24 小时的 Webhook 去重记录
    this.sql.exec("DELETE FROM room_webhook_events WHERE created_at < ?", Date.now() - 86_400_000);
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
        let revokedSharer: string | null = null;
        this.ctx.storage.transactionSync(() => {
          const cur = this.meetingById(active.id);
          if (!cur || cur.status !== "active") return;
          const joined = this.meetingParticipants(cur.id).filter((p) => p.state === "joined");
          for (const p of joined) {
            const seen = p.last_seen ?? p.joined_at ?? cur.created_at;
            if (seen <= staleBefore) {
              this.sql.exec(
                "UPDATE room_meeting_participants SET state = 'left', left_at = ? WHERE meeting_id = ? AND actor_id = ? AND state = 'joined'",
                now, cur.id, p.actor_id,
              );
              if (cur.screen_sharer_id === p.actor_id) {
                this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", cur.id);
                revokedSharer = p.actor_id;
              }
              changed = true;
            }
          }
        });
        if (revokedSharer) {
          const roomName = this.roomNameFor(active.id);
          const cfg = await this.rtcConfig().catch(() => null);
          if (cfg) {
            await createRtcAdapter(cfg)
              .updateParticipantPermissions(roomName, revokedSharer, ["camera", "microphone"])
              .catch(() => this.queueRtcCleanup("revoke_screen_share", roomName, revokedSharer));
          }
        }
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
    const consider = (t: number) => {
      target = target === null ? t : Math.min(target, t);
    };
    const outboxCount = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM room_hub_outbox").one().n;
    if (outboxCount > 0) consider(now + 5_000);
    const nextCleanup = this.sql.exec<{ t: number | null }>("SELECT MIN(next_retry_at) t FROM room_rtc_cleanup").one().t;
    if (nextCleanup !== null) consider(nextCleanup);
    const nextBotLease = this.sql.exec<{ t: number | null }>(
      "SELECT MIN(COALESCE(lease_until, COALESCE(started_at, created_at) + ?)) t FROM room_bot_runs WHERE status = 'running'",
      BOT_LEASE_MS,
    ).one().t;
    if (nextBotLease !== null) consider(nextBotLease + 500);
    const queuedBots = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM room_bot_runs WHERE status = 'queued'").one().n;
    if (queuedBots > 0 && !this.botQueueRunning) consider(now + 2_000);

    const active = this.activeMeetingRow();
    if (active) {
      if (active.status === "ringing") {
        consider(active.created_at + this.ringTimeoutMs());
      } else if (active.status === "active") {
        const joined = this.meetingParticipants(active.id).filter((p) => p.state === "joined");
        const earliest = joined.reduce((acc, p) => Math.min(acc, p.last_seen ?? p.joined_at ?? active.created_at), now);
        consider(Math.max(now + 10_000, earliest + IM_MEETING_HEARTBEAT_TTL_MS + 1_000));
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
    let transitioned = false;
    this.ctx.storage.transactionSync(() => {
      const cur = this.meetingById(meeting.id);
      if (!cur) return;
      // P1-10：按当前状态防竞态迁移——missed/declined 只能在 ringing 态生效，绝不覆盖已接听的 active 通话
      if ((status === "missed" || status === "declined") && cur.status !== "ringing") return;
      if (cur.status !== "ringing" && cur.status !== "active") return;
      const wasRinging = cur.status === "ringing";
      const ringingCallee = wasRinging
        ? this.meetingParticipants(cur.id).find((p) => p.state === "ringing")?.actor_id ?? null
        : null;
      this.sql.exec(
        "UPDATE room_meetings SET status = ?, ended_at = ?, screen_sharer_id = NULL WHERE id = ?",
        status, now, cur.id,
      );
      this.sql.exec(
        `UPDATE room_meeting_participants
         SET state = CASE WHEN state = 'ringing' AND ? = 'declined' THEN 'declined' ELSE 'left' END,
             left_at = COALESCE(left_at, ?)
         WHERE meeting_id = ? AND state IN ('ringing', 'joined')`,
        status, now, cur.id,
      );
      const card = this.insertCallCardMessage(actorId, cardText, now, names);
      const snap = this.hubSnapshot();
      if (wasRinging) {
        this.enqueueHub({
          kind: "call_handled",
          meetingId: cur.id,
          calleeUserId: ringingCallee ? actorUserId(ringingCallee) : null,
          reason: status,
          snapshot: snap,
        });
      }
      this.enqueueHub({
        kind: "meeting_ended",
        meetingId: cur.id,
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
      transitioned = true;
    });
    if (!transitioned) return;
    const uid = actorUserId(actorId);
    if (uid) this.audit(uid, "im.meeting.end", this.auditTargetChannel(), `${meeting.id}:${status}`);
    await this.flushHub();
    if (deleteRemote) {
      const roomName = this.roomNameFor(meeting.id);
      const cfg = await this.rtcConfig().catch(() => null);
      if (cfg) {
        await createRtcAdapter(cfg).deleteRoom(roomName).catch((e) => {
          console.error("[im-room] deleteRoom", e);
          this.queueRtcCleanup("delete_room", roomName, null);
        });
      }
      await this.scheduleNextAlarm();
    }
  }

  private async evictActorFromActiveMeeting(actorId: string, names: OrgAccessResult["members"], auditActor?: string) {
    const active = this.activeMeetingRow();
    if (!active) return;
    const now = Date.now();
    let evicted = false;
    this.ctx.storage.transactionSync(() => {
      const cur = this.meetingById(active.id);
      if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
      const part = this.meetingParticipants(cur.id).find((p) => p.actor_id === actorId);
      if (!part || (part.state !== "joined" && part.state !== "ringing")) return;
      this.sql.exec(
        "UPDATE room_meeting_participants SET state = 'kicked', left_at = ? WHERE meeting_id = ? AND actor_id = ?",
        now, cur.id, actorId,
      );
      if (cur.screen_sharer_id === actorId) {
        this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", cur.id);
      }
      evicted = true;
    });
    if (!evicted) return;
    const roomName = this.roomNameFor(active.id);
    const cfg = await this.rtcConfig().catch(() => null);
    if (cfg) {
      await createRtcAdapter(cfg).removeParticipant(roomName, actorId).catch((e) => {
        console.error("[im-room] removeParticipant", e);
        this.queueRtcCleanup("remove_participant", roomName, actorId);
      });
    }
    if (auditActor) this.audit(auditActor, "im.meeting.kick", this.auditTargetChannel(), `${active.id}:${actorId}`);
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
      await this.scheduleNextAlarm();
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

  private mentionCountFor(me: MemberRow, lastSeq = this.lastSeq()): number {
    const effectiveRead = Math.max(me.read_seq, me.visible_from_seq > 0 ? me.visible_from_seq - 1 : 0);
    if (lastSeq <= effectiveRead) return 0;
    return this.sql.exec<{ n: number }>(
      `SELECT COUNT(*) n FROM room_messages
       WHERE seq > ? AND seq >= ? AND recalled_at IS NULL AND sender_id != ?
         AND (mentions_json LIKE ? OR mentions_json LIKE '%"@all"%')`,
      effectiveRead, me.visible_from_seq, me.actor_id, `%"${me.actor_id}"%`,
    ).one().n;
  }

  /** P0-02：附件下载与二次引用必须继承消息可见水位与撤回状态；未发送的草稿附件仅上传者可访问 */
  private canAccessFile(file: FileRow, callerUserId: string, visibleFromSeq: number): boolean {
    const totalRefs = this.sql.exec<{ n: number }>(
      "SELECT COUNT(*) n FROM room_message_attachments WHERE file_id = ?",
      file.id,
    ).one().n;
    if (totalRefs === 0) {
      return file.uploaded_by === callerUserId;
    }
    const visibleRef = this.sql.exec<{ n: number }>(
      `SELECT COUNT(*) n FROM room_message_attachments a
       JOIN room_messages m ON m.id = a.msg_id
       WHERE a.file_id = ? AND m.recalled_at IS NULL AND m.seq >= ?`,
      file.id, visibleFromSeq,
    ).one().n;
    return visibleRef > 0;
  }

  /** P2-03：流式读取请求体并强限字节数，避免超大请求撑爆 Worker 内存 */
  private async readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array | null> {
    const cl = Number(req.headers.get("content-length") ?? "");
    if (Number.isFinite(cl) && cl > maxBytes) return null;
    if (!req.body) return new Uint8Array(0);
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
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
        mentionCount: this.mentionCountFor(m, lastSeq),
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
    const mentionCount = this.mentionCountFor(me, lastSeq);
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

  // MARK: 助手串行执行队列（D10 / D11 / P0-05 / P1-05 / P1-07 / P1-09）

  /** P0-05：计算群内全体当前人类成员的共同可见起始水位 */
  private commonVisibleFromSeq(): number {
    let maxVisible = 0;
    for (const m of this.allMembers()) {
      if (m.actor_type === "user" && m.visible_from_seq > maxVisible) {
        maxVisible = m.visible_from_seq;
      }
    }
    return maxVisible;
  }

  private currentHumanUserIds(): string[] {
    return this.allMembers()
      .map((m) => actorUserId(m.actor_id))
      .filter((u): u is string => !!u)
      .sort();
  }

  private localAuthState(botActorId: string): { humans: string[]; commonVisible: number; key: string } | null {
    if (this.meta("archived_at") || !this.getMember(botActorId)) return null;
    const humans = this.currentHumanUserIds();
    if (!humans.length) return null;
    const commonVisible = this.commonVisibleFromSeq();
    return { humans, commonVisible, key: `${humans.join(",")}|v=${commonVisible}` };
  }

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
  }, targetHumanUserIds?: string[]) {
    if (!this.orgId || !this.env.ORG_HUB) return;
    const humanUserIds = targetHumanUserIds ?? this.currentHumanUserIds();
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

  /** P1-05 / P1-09：与消息落库在同一事务内持久化触发记录，并强限队长、根消息总扇出和每分钟速率 */
  private enqueueBotRunsInTx(msg: MessageRow, triggerUserId: string, mentions: string[], rootMsgId?: string): boolean {
    if (this.meta("archived_at")) return false;
    const roomBots = this.allMembers()
      .filter((m) => isBotActor(m.actor_id))
      .map((m) => m.actor_id);
    if (!roomBots.length) return false;
    const triggered = resolveTriggeredBots({
      channelKind: this.kind,
      senderId: msg.sender_id,
      senderType: msg.sender_type,
      senderBotHop: msg.bot_hop,
      mentions,
      roomBotActors: roomBots,
      allowBotRelay: this.allowBotRelay,
    });
    if (!triggered.length) return false;
    const now = Date.now();
    const rootId = rootMsgId || msg.id;
    let queuedCount = this.sql.exec<{ n: number }>(
      "SELECT COUNT(*) n FROM room_bot_runs WHERE status IN ('queued', 'running')",
    ).one().n;
    let rootCount = this.sql.exec<{ n: number }>(
      "SELECT COUNT(*) n FROM room_bot_runs WHERE root_msg_id = ?",
      rootId,
    ).one().n;
    let recentCount = this.sql.exec<{ n: number }>(
      "SELECT COUNT(*) n FROM room_bot_runs WHERE created_at >= ?",
      now - 60_000,
    ).one().n;

    let insertedAny = false;
    for (const t of triggered) {
      if (queuedCount >= BOT_MAX_QUEUED || rootCount >= BOT_MAX_ROOT_FANOUT || recentCount >= BOT_MAX_RUNS_PER_MINUTE) {
        break;
      }
      const runId = randomId("br-", 14);
      this.sql.exec(
        `INSERT INTO room_bot_runs(id, trigger_msg_id, root_msg_id, trigger_user_id, bot_actor_id, bot_hop, status, created_at)
         VALUES(?, ?, ?, ?, ?, ?, 'queued', ?)`,
        runId, msg.id, rootId, triggerUserId, t.botActorId, t.nextHop, now,
      );
      queuedCount++;
      rootCount++;
      recentCount++;
      insertedAny = true;
    }
    return insertedAny;
  }

  private async drainBotQueue() {
    if (this.botQueueRunning) return;
    this.botQueueRunning = true;
    try {
      this.recoverExpiredBotRuns();
      for (;;) {
        const run = this.sql
          .exec<BotRunRow>(
            "SELECT * FROM room_bot_runs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1",
          )
          .toArray()[0];
        if (!run) break;

        // 每次执行前复核成员资格与归档状态
        const preLocal = this.localAuthState(run.bot_actor_id);
        if (!preLocal) {
          this.sql.exec(
            "UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE id = ? AND status = 'queued'",
            Date.now(), run.id,
          );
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
          authFingerprint: string;
        };
        try {
          botCtx = await call(orgStub(this.env, this.orgId), "/internal/im-bot-context", {
            botActorId: run.bot_actor_id,
            humanUserIds: preLocal.humans,
          });
        } catch (e: any) {
          const msg = e instanceof Error ? e.message : "助手暂不可用";
          this.sql.exec(
            "UPDATE room_bot_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status = 'queued'",
            msg.slice(0, 200), Date.now(), run.id,
          );
          continue;
        }

        const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
          active: false, role: null, rosterVersion: "0", members: {}, bots: {}, memberAssistants: {},
        } as OrgAccessResult));

        // P1-07 / P0-05：await 准备完毕后，在原子事务内条件认领 queued -> running 并再次核验成员与共同水位
        const postLocal = this.localAuthState(run.bot_actor_id);
        const startedAt = Date.now();
        const leaseUntil = startedAt + BOT_LEASE_MS;
        const authEpoch = postLocal ? `${postLocal.key}#${botCtx.authFingerprint}` : "";
        let claimed = false;
        this.ctx.storage.transactionSync(() => {
          if (!postLocal || postLocal.key !== preLocal.key) {
            this.sql.exec(
              "UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE id = ? AND status = 'queued'",
              startedAt, run.id,
            );
            return;
          }
          this.sql.exec(
            "UPDATE room_bot_runs SET status = 'running', started_at = ?, lease_until = ?, auth_epoch = ? WHERE id = ? AND status = 'queued'",
            startedAt, leaseUntil, authEpoch, run.id,
          );
          const changed = this.sql.exec<{ n: number }>("SELECT changes() n").one().n;
          claimed = changed === 1;
        });
        if (!claimed || !postLocal) continue;

        await this.scheduleNextAlarm();
        const controller = new AbortController();
        this.activeBotAbort = { runId: run.id, botActorId: run.bot_actor_id, controller };

        const verifyRunAuth = async (): Promise<boolean> => {
          if (controller.signal.aborted) return false;
          const curRun = this.sql.exec<{ status: string }>("SELECT status FROM room_bot_runs WHERE id = ?", run.id).toArray()[0];
          if (!curRun || curRun.status !== "running") return false;
          const curLocal = this.localAuthState(run.bot_actor_id);
          if (!curLocal || curLocal.key !== postLocal.key) return false;
          try {
            const check = await call<{ ok: boolean; match: boolean }>(
              orgStub(this.env, this.orgId),
              "/internal/im-bot-auth-check",
              {
                botActorId: run.bot_actor_id,
                humanUserIds: curLocal.humans,
                expectedFingerprint: botCtx.authFingerprint,
              },
            );
            if (!check.ok || !check.match) return false;
          } catch {
            return false;
          }
          // 复核通过时续期租约
          this.sql.exec(
            "UPDATE room_bot_runs SET lease_until = ? WHERE id = ? AND status = 'running'",
            Date.now() + BOT_LEASE_MS, run.id,
          );
          return true;
        };

        this.emitBotStream({
          runId: run.id,
          botActorId: run.bot_actor_id,
          botName: botCtx.bot.name,
          botType: botCtx.bot.actorType,
          text: "",
          status: "running",
        }, postLocal.humans);

        // P0-05：仅向助手提供全体当前人类成员共同可见（seq >= commonVisibleFromSeq）的历史消息
        const recentRows = this.sql
          .exec<MessageRow>(
            "SELECT * FROM room_messages WHERE recalled_at IS NULL AND seq >= ? AND kind IN ('text', 'ai_card') ORDER BY seq DESC LIMIT 20",
            postLocal.commonVisible,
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
        let authDirty = false;
        const streamThrottle = (text: string) => {
          if (controller.signal.aborted || authDirty) return;
          const curLocal = this.localAuthState(run.bot_actor_id);
          if (!curLocal || curLocal.key !== postLocal.key) {
            authDirty = true;
            try { controller.abort(); } catch {}
            return;
          }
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
          }, postLocal.humans);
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
            execTool: async (name, args, toolCallId) => {
              // P0-05 / P1-07：每次工具执行前必须完整复核成员、水位与组织授权指纹
              if (!(await verifyRunAuth())) {
                authDirty = true;
                try { controller.abort(); } catch {}
                return JSON.stringify({ error: "成员或权限已变更，本次助手任务已中止" });
              }
              if (name === "search_company_knowledge") {
                const query = typeof args.query === "string" ? args.query.trim().slice(0, 500) : "";
                if (!query) return JSON.stringify({ sources: [], note: "检索词为空" });
                const rag = await call<{
                  sources: { id: string; space: string; spaceName: string; title: string; excerpt: string }[];
                  allowedSpaceCount: number;
                  partial: boolean;
                }>(orgStub(this.env, this.orgId), "/internal/im-bot-rag", {
                  botActorId: run.bot_actor_id,
                  humanUserIds: postLocal.humans,
                  query,
                  triggerUserId: run.trigger_user_id,
                });
                // 检索返回后立刻复核一次权限，防止检索耗时窗口内拉人或收紧权限后将结果送入生成
                if (!(await verifyRunAuth())) {
                  authDirty = true;
                  try { controller.abort(); } catch {}
                  return JSON.stringify({ error: "成员或权限已变更，本次助手任务已中止" });
                }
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
                    dedupKey: `${run.id}:${toolCallId}`,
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
          // P0-05：最终落库前强制再复核一次权限快照（防生成期间加人/收紧权限/禁用助手）
          const authStillValid = !authDirty && !result.aborted && !controller.signal.aborted && (await verifyRunAuth());

          if (!authStillValid) {
            this.sql.exec(
              "UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE id = ? AND status = 'running'",
              Date.now(), run.id,
            );
            this.emitBotStream({
              runId: run.id,
              botActorId: run.bot_actor_id,
              botName: botCtx.bot.name,
              botType: botCtx.bot.actorType,
              text: "",
              status: "aborted",
            }, postLocal.humans);
            continue;
          }

          const replyText = (result.text || "（暂无回复）").slice(0, IM_MAX_MESSAGE_CHARS);
          const replyMentions = result.mentions.filter((m) => !!this.getMember(m));
          const replyId = randomId("m-", 16);
          const finishedAt = Date.now();
          let inserted: MessageRow | null = null;
          let enqueuedNext = false;

          this.ctx.storage.transactionSync(() => {
            const curLocal = this.localAuthState(run.bot_actor_id);
            const curRun = this.sql.exec<{ status: string }>("SELECT status FROM room_bot_runs WHERE id = ?", run.id).toArray()[0];
            if (!curLocal || curLocal.key !== postLocal.key || curRun?.status !== "running") {
              this.sql.exec(
                "UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE id = ? AND status = 'running'",
                finishedAt, run.id,
              );
              return;
            }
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
              "UPDATE room_bot_runs SET status = 'done', reply_msg_id = ?, finished_at = ? WHERE id = ? AND status = 'running'",
              replyId, finishedAt, run.id,
            );
            const hydrated = this.hydrateMessages([inserted], 0, access)[0];
            const replyTargetSeq = this.sql.exec<{ seq: number }>(
              "SELECT seq FROM room_messages WHERE id = ?",
              run.trigger_msg_id,
            ).toArray()[0]?.seq;
            this.enqueueHub({
              kind: "message_new",
              snapshot: this.hubSnapshot(),
              message: hydrated,
              replyToSeq: replyTargetSeq,
              mentions: replyMentions,
              senderUserId: "",
            });
            // D11 / P1-05：同事务内入队下一跳助手，受 root_msg_id 总扇出与 bot_hop <= 2 约束
            if (replyMentions.length > 0) {
              enqueuedNext = this.enqueueBotRunsInTx(
                inserted,
                run.trigger_user_id,
                replyMentions,
                run.root_msg_id ?? run.trigger_msg_id,
              );
            }
          });

          if (!inserted) {
            this.emitBotStream({
              runId: run.id,
              botActorId: run.bot_actor_id,
              botName: botCtx.bot.name,
              botType: botCtx.bot.actorType,
              text: "",
              status: "aborted",
            }, postLocal.humans);
            continue;
          }

          await this.flushHub();
          this.emitBotStream({
            runId: run.id,
            botActorId: run.bot_actor_id,
            botName: botCtx.bot.name,
            botType: botCtx.bot.actorType,
            text: replyText,
            status: "done",
          }, postLocal.humans);

          this.ctx.waitUntil(
            call(orgStub(this.env, this.orgId), "/internal/im-bot-usage", {
              logId: run.id,
              userId: run.trigger_user_id,
              botActorId: run.bot_actor_id,
              channelId: this.channelId,
              channelScope: this.kind,
              inputTokens: result.inputTokens,
              outputTokens: result.outputTokens,
              status: "done",
            }).catch(() => undefined),
          );
          if (enqueuedNext) await this.scheduleNextAlarm();
        } catch (e: any) {
          this.activeBotAbort = null;
          const aborted = authDirty || controller.signal.aborted;
          const errMsg = e instanceof Error ? e.message : "生成失败";
          this.sql.exec(
            "UPDATE room_bot_runs SET status = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'",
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
          }, postLocal.humans);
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
      if (this.initialized) return json({ ok: true, snapshot: this.hubSnapshot(), existed: true });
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
          const creatorActor = userActor(createdBy);
          this.sql.exec(
            `INSERT INTO room_messages(id, sender_id, sender_type, kind, content, created_at)
             VALUES(?, ?, 'user', 'system', ?, ?)`,
            msgId, creatorActor, content, now
          );
          const seq = this.lastSeq();
          this.sql.exec(
            "UPDATE room_members SET read_seq = CASE WHEN read_seq < ? THEN ? ELSE read_seq END WHERE actor_id = ?",
            seq, seq, creatorActor,
          );
        }
      });
      return json({ ok: true, snapshot: this.hubSnapshot(), existed: false });
    }

    if (path === "/internal/sync-dept") {
      if (!this.initialized || this.kind !== "dept") return json({ ok: true });
      const deptDeleted = b.deptDeleted === true;
      const userIds: string[] = deptDeleted ? [] : (Array.isArray(b.memberIds) ? b.memberIds.map(String) : []);
      const deptName = typeof b.deptName === "string" ? b.deptName.trim().slice(0, IM_MAX_GROUP_NAME) : "";
      const desired = new Set(userIds.map(userActor));
      const existing = new Map(this.allMembers().filter(m => m.actor_type === "user").map(m => [m.actor_id, m]));
      const removedActors: string[] = [];
      let changed = false;

      this.ctx.storage.transactionSync(() => {
        if (deptDeleted && !this.meta("archived_at")) {
          this.setMeta("archived_at", String(now));
          changed = true;
        }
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

    if (path === "/internal/evict-meeting-user") {
      if (!this.initialized) return json({ ok: true });
      const rawUid = String(b.userId ?? "");
      if (!rawUid || !this.activeMeetingRow()) return json({ ok: true });
      const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
        active: false, role: null, rosterVersion: "0", members: {},
      }));
      await this.evictActorFromActiveMeeting(userActor(rawUid), access.members);
      return json({ ok: true });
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
      const eventId = typeof b.eventId === "string" && b.eventId.trim() ? b.eventId.trim().slice(0, 160) : null;
      const event = String(b.event ?? "");
      const meetingId = String(b.meetingId ?? "");
      const identity = typeof b.participantIdentity === "string" ? b.participantIdentity : "";
      const eventTs = typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : now;
      if (eventId) {
        let duplicate = false;
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("INSERT OR IGNORE INTO room_webhook_events(event_id, created_at) VALUES(?, ?)", eventId, now);
          duplicate = this.sql.exec<{ n: number }>("SELECT changes() n").one().n === 0;
        });
        if (duplicate) return json({ ok: true, deduplicated: true });
      }
      const meeting = meetingId ? this.meetingById(meetingId) : this.activeMeetingRow();
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return json({ ok: true });
      const access: OrgAccessResult = await this.verifyOrgMember(this.orgId, "").catch(() => ({
        active: false, role: null, rosterVersion: "0", members: {},
      } as OrgAccessResult));
      if (event === "room_finished") {
        const dur = meeting.started_at ? ` · 时长 ${formatDurationText(now - meeting.started_at)}` : "";
        await this.finishMeeting(meeting, "ended", meeting.started_by, `通话已结束${dur}`, access.members, false);
        return json({ ok: true });
      }
      if (event === "participant_joined" && identity) {
        // P1-10：已被踢出或已不在房间/组织的参与者若持残留 Token 重连，立即通知 LiveKit 移出，绝不覆盖 kicked 状态
        const existingPart = this.meetingParticipants(meeting.id).find((p) => p.actor_id === identity);
        const uid = actorUserId(identity);
        const orgActive = uid ? access.members[uid]?.status === "active" : false;
        if (existingPart?.state === "kicked" || !this.getMember(identity) || !orgActive) {
          const roomName = this.roomNameFor(meeting.id);
          const cfg = await this.rtcConfig().catch(() => null);
          if (cfg) {
            await createRtcAdapter(cfg).removeParticipant(roomName, identity).catch(() => {
              this.queueRtcCleanup("remove_participant", roomName, identity);
            });
          }
          await this.scheduleNextAlarm();
          return json({ ok: true, evicted: true });
        }
        // P1-11：丢弃乱序迟到的旧 joined 事件（若参与者已有更新的离开或心跳时间）
        if (existingPart && Math.max(existingPart.left_at ?? 0, existingPart.last_seen ?? 0) > eventTs + 2_000) {
          return json({ ok: true, stale: true });
        }
        let updated = false;
        this.ctx.storage.transactionSync(() => {
          const cur = this.meetingById(meeting.id);
          if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
          const curPart = this.meetingParticipants(cur.id).find((p) => p.actor_id === identity);
          if (curPart?.state === "kicked") return;
          this.sql.exec(
            `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen)
             VALUES(?, ?, 'joined', ?, NULL, ?)
             ON CONFLICT(meeting_id, actor_id) DO UPDATE SET
               state = CASE WHEN state = 'kicked' THEN 'kicked' ELSE 'joined' END,
               joined_at = COALESCE(joined_at, excluded.joined_at),
               left_at = CASE WHEN state = 'kicked' THEN left_at ELSE NULL END,
               last_seen = MAX(COALESCE(last_seen, 0), excluded.last_seen)`,
            cur.id, identity, now, Math.max(now, eventTs),
          );
          updated = true;
        });
        if (updated) {
          const refreshed = this.meetingById(meeting.id);
          if (refreshed) {
            this.enqueueHub({ kind: "meeting_updated", meeting: this.serializeMeeting(refreshed, access.members), snapshot: this.hubSnapshot() });
            await this.flushHub();
          }
        }
        return json({ ok: true });
      }
      if (event === "participant_left" && identity) {
        const existingPart = this.meetingParticipants(meeting.id).find((p) => p.actor_id === identity);
        if (existingPart && existingPart.state === "joined" && (existingPart.joined_at ?? 0) > eventTs + 2_000) {
          return json({ ok: true, stale: true });
        }
        let clearedSharer = false;
        this.ctx.storage.transactionSync(() => {
          const cur = this.meetingById(meeting.id);
          if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
          this.sql.exec(
            "UPDATE room_meeting_participants SET state = 'left', left_at = ? WHERE meeting_id = ? AND actor_id = ? AND state = 'joined'",
            now, cur.id, identity,
          );
          if (cur.screen_sharer_id === identity) {
            this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", cur.id);
            clearedSharer = true;
          }
        });
        if (clearedSharer) {
          const roomName = this.roomNameFor(meeting.id);
          const cfg = await this.rtcConfig().catch(() => null);
          if (cfg) {
            await createRtcAdapter(cfg).updateParticipantPermissions(roomName, identity, ["camera", "microphone"]).catch(() => {
              this.queueRtcCleanup("revoke_screen_share", roomName, identity);
            });
          }
        }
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

      // P0-03：私聊对方已离职/移出组织时禁止继续发送，杜绝离职成员收到 DM 正文或推送
      if (this.kind === "dm") {
        const peer = this.allMembers().find(x => x.actor_id !== meActor);
        const peerUid = peer ? actorUserId(peer.actor_id) : null;
        if (peerUid && access.members[peerUid]?.status !== "active") {
          return fail("对方已离开该组织，无法继续发送消息", 403);
        }
      }

      const attIds: string[] = Array.isArray(b.attachmentIds)
        ? [...new Set<string>(b.attachmentIds.map((x: unknown) => String(x)))].slice(0, 10)
        : [];
      const attachments: ImAttachment[] = [];
      for (const fid of attIds) {
        const f = this.sql.exec<FileRow>("SELECT * FROM room_files WHERE id = ?", fid).toArray()[0];
        // P0-02：再次引用附件必须通过消息可见水位与未撤回鉴权（未发送文件仅上传者可引用）
        if (!f || !this.canAccessFile(f, caller.userId, me.visible_from_seq)) {
          return fail("引用的附件不存在或无权访问", 403);
        }
        attachments.push({ id: f.id, name: f.name, mime: f.mime, size: f.size });
      }
      if (!content && !attachments.length) return fail("消息内容不能为空");

      let replyToId: string | null = null;
      let replyToSeq: number | undefined;
      if (typeof b.replyToId === "string" && b.replyToId.trim()) {
        const target = this.sql.exec<{ id: string; seq: number }>(
          "SELECT id, seq FROM room_messages WHERE id = ?", b.replyToId.trim()
        ).toArray()[0];
        if (target && target.seq >= me.visible_from_seq) {
          replyToId = target.id;
          replyToSeq = target.seq;
        }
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
      let enqueuedBot = false;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT INTO room_messages(id, client_msg_id, sender_id, sender_type, reply_to_id, kind, content, mentions_json, attachments_json, bot_hop, created_at)
           VALUES(?, ?, ?, 'user', ?, ?, ?, ?, ?, 0, ?)`,
          msgId, clientMsgId, meActor, replyToId, msgKind, content,
          JSON.stringify(mentions), JSON.stringify(attachments), now
        );
        inserted = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).one();
        for (const att of attachments) {
          this.sql.exec(
            "INSERT OR IGNORE INTO room_message_attachments(file_id, msg_id, msg_seq) VALUES(?, ?, ?)",
            att.id, msgId, inserted.seq,
          );
        }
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
          replyToSeq,
          mentions,
          senderUserId: caller.userId,
        });
        enqueuedBot = this.enqueueBotRunsInTx(inserted, caller.userId, mentions, inserted.id);
      });
      await this.flushHub();
      if (enqueuedBot) {
        await this.scheduleNextAlarm();
        this.ctx.waitUntil(this.drainBotQueue());
      }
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
      const replyTargetSeq = row.reply_to_id
        ? this.sql.exec<{ seq: number }>("SELECT seq FROM room_messages WHERE id = ?", row.reply_to_id).toArray()[0]?.seq
        : undefined;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE room_messages SET content = ?, edited_at = ? WHERE id = ?", content, now, msgId);
        if (this.ftsReady) {
          this.sql.exec("DELETE FROM room_messages_fts WHERE rowid = ?", row.seq);
          this.sql.exec("INSERT INTO room_messages_fts(rowid, content) VALUES(?, ?)", row.seq, content);
        }
        updated = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).one();
        const hydrated = this.hydrateMessages([updated], 0, access.members)[0];
        this.enqueueHub({
          kind: "message_edited",
          snapshot: this.hubSnapshot(),
          message: hydrated,
          targetSeq: updated.seq,
          replyToSeq: replyTargetSeq,
        });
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
        this.enqueueHub({ kind: "reaction_updated", msgId, targetSeq: row.seq, reactions, snapshot: this.hubSnapshot() });
      });
      await this.flushHub();
      return json({ reactions });
    }

    // POST /read（P1-04：事务内按数据库当前值单调推进已读水位，多端并发不会回退）
    if (seg.length === 1 && seg[0] === "read" && m === "POST") {
      const b = await req.json<any>().catch(() => ({}));
      let finalSeq = me.read_seq;
      let changed = false;
      this.ctx.storage.transactionSync(() => {
        const cur = this.getMember(meActor);
        if (!cur) return;
        const maxSeq = this.lastSeq();
        const reqSeq = b.seq === undefined || b.seq === null ? maxSeq : (Number(b.seq) || 0);
        finalSeq = Math.min(maxSeq, Math.max(cur.read_seq, reqSeq));
        if (finalSeq > cur.read_seq) {
          this.sql.exec(
            "UPDATE room_members SET read_seq = CASE WHEN read_seq < ? THEN ? ELSE read_seq END WHERE actor_id = ?",
            finalSeq, finalSeq, meActor,
          );
          changed = true;
          this.enqueueHub({
            kind: "read_updated",
            actorId: meActor,
            readSeq: finalSeq,
            snapshot: this.hubSnapshot(),
          });
        }
      });
      if (changed) await this.flushHub();
      return json({ ok: true, readSeq: finalSeq });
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

    // POST /files（P2-03：流式限字节上传到 R2，上限 20 MiB；SQLite 登记失败时回收 R2 对象）
    if (seg.length === 1 && seg[0] === "files" && m === "POST") {
      if (this.meta("archived_at")) return fail("该会话已归档", 403);
      let fileName = "file";
      let mime = "application/octet-stream";
      let bytes: ArrayBuffer | Uint8Array;
      const ct = (req.headers.get("content-type") ?? "").toLowerCase();
      if (ct.includes("multipart/form-data")) {
        const cl = Number(req.headers.get("content-length") ?? "");
        if (Number.isFinite(cl) && cl > IM_MAX_FILE_BYTES + 256 * 1024) return fail("文件不能超过 20 MB", 413);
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
        const limited = await this.readBoundedBytes(req, IM_MAX_FILE_BYTES);
        if (!limited) return fail("文件不能超过 20 MB", 413);
        bytes = limited;
      }
      if (!bytes.byteLength) return fail("文件为空");
      if (bytes.byteLength > IM_MAX_FILE_BYTES) return fail("文件不能超过 20 MB", 413);

      const fileId = randomId("f-", 16);
      const r2Key = `o/${orgId}/im/${this.channelId}/${fileId}`;
      await this.env.FILES.put(r2Key, bytes, { httpMetadata: { contentType: mime } });
      try {
        this.sql.exec(
          "INSERT INTO room_files(id, r2_key, name, mime, size, uploaded_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
          fileId, r2Key, fileName, mime, bytes.byteLength, caller.userId, Date.now()
        );
      } catch (e) {
        await this.env.FILES.delete(r2Key).catch(() => undefined);
        throw e;
      }
      return json({ file: { id: fileId, name: fileName, mime, size: bytes.byteLength } }, 201);
    }

    // GET /files/:fileId（P0-02：继承消息可见水位与未撤回鉴权，并收紧敏感响应缓存）
    if (seg.length === 2 && seg[0] === "files" && m === "GET") {
      const f = this.sql.exec<FileRow>("SELECT * FROM room_files WHERE id = ?", seg[1]).toArray()[0];
      if (!f || !this.canAccessFile(f, caller.userId, me.visible_from_seq)) return fail("文件不存在", 404);
      const obj = await this.env.FILES.get(f.r2_key);
      if (!obj) return fail("文件已不存在", 404);
      const inline = url.searchParams.get("inline") === "1" && SAFE_INLINE_IMAGES.has(f.mime.toLowerCase());
      const disp = `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`;
      return new Response(obj.body, {
        headers: {
          "content-type": inline ? f.mime : "application/octet-stream",
          "content-disposition": disp,
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-store",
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
      const platform = detectClientPlatform(req, b.platform);
      const cfg = await this.rtcConfig();
      if (!cfg) return fail("管理员尚未配置音视频服务", 503);

      const now = Date.now();
      let meeting = this.activeMeetingRow();
      const adapter = createRtcAdapter(cfg);

      if (meeting) {
        // 已有会议：在事务内按最新状态幂等加入（P1-10 防竞态与防 kicked 重入）
        let joinErr: { msg: string; status: number } | null = null;
        this.ctx.storage.transactionSync(() => {
          const cur = this.meetingById(meeting!.id);
          if (!cur || (cur.status !== "ringing" && cur.status !== "active")) {
            joinErr = { msg: "通话已结束", status: 404 };
            return;
          }
          const existingPart = this.meetingParticipants(cur.id).find((p) => p.actor_id === meActor);
          if (existingPart?.state === "kicked") {
            joinErr = { msg: "你已被移出该通话", status: 403 };
            return;
          }
          const isCalleeAccepting = cur.status === "ringing" && cur.started_by !== meActor;
          if (isCalleeAccepting) {
            this.sql.exec("UPDATE room_meetings SET status = 'active', started_at = ? WHERE id = ? AND status = 'ringing'", now, cur.id);
          }
          this.sql.exec(
            `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen)
             VALUES(?, ?, 'joined', ?, NULL, ?)
             ON CONFLICT(meeting_id, actor_id) DO UPDATE SET state='joined', joined_at=COALESCE(joined_at, excluded.joined_at), left_at=NULL, last_seen=excluded.last_seen`,
            cur.id, meActor, now, now,
          );
          const refreshed = this.meetingById(cur.id)!;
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
        if (joinErr) return fail((joinErr as { msg: string; status: number }).msg, (joinErr as { msg: string; status: number }).status);
        await this.flushHub();
        await this.scheduleNextAlarm();
        const refreshed = this.meetingById(meeting.id);
        const curPart = refreshed ? this.meetingParticipants(refreshed.id).find((p) => p.actor_id === meActor) : null;
        if (!refreshed || (refreshed.status !== "ringing" && refreshed.status !== "active") || curPart?.state !== "joined") {
          return fail("通话状态已变更，请重试", 409);
        }
        const rtc = await adapter.issueToken({
          roomName: this.roomNameFor(refreshed.id),
          identity: meActor,
          name: this.nameOf(meActor, access.members),
          platform: platform as RtcClientPlatform,
          grantScreenShare: false,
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

      this.audit(caller.userId, "im.meeting.start", this.auditTargetChannel(), `${meetingId}:${kind}`);
      await this.flushHub();
      await this.scheduleNextAlarm();

      const created = this.meetingById(meetingId)!;
      const rtc = await adapter.issueToken({
        roomName: this.roomNameFor(meetingId),
        identity: meActor,
        name: this.nameOf(meActor, access.members),
        platform: platform as RtcClientPlatform,
        grantScreenShare: false,
        metadata: JSON.stringify({ channelId: this.channelId, meetingId, platform }),
      });
      return json({ meeting: this.serializeMeeting(created, access.members), rtc }, 201);
    }

    // POST /meetings/:meetingId/join（接听 1:1 来电或加入群组 Huddle）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "join" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return fail("通话已结束", 404);
      const b = await req.json<any>().catch(() => ({}));
      const platform = detectClientPlatform(req, b.platform);
      const cfg = await this.rtcConfig();
      if (!cfg) return fail("管理员尚未配置音视频服务", 503);

      const now = Date.now();
      let joinErr: { msg: string; status: number } | null = null;
      this.ctx.storage.transactionSync(() => {
        const cur = this.meetingById(meeting.id);
        if (!cur || (cur.status !== "ringing" && cur.status !== "active")) {
          joinErr = { msg: "通话已结束", status: 404 };
          return;
        }
        const existingPart = this.meetingParticipants(cur.id).find((p) => p.actor_id === meActor);
        if (existingPart?.state === "kicked") {
          joinErr = { msg: "你已被移出该通话", status: 403 };
          return;
        }
        const wasRinging = cur.status === "ringing" && cur.started_by !== meActor;
        if (wasRinging) {
          this.sql.exec("UPDATE room_meetings SET status = 'active', started_at = ? WHERE id = ? AND status = 'ringing'", now, cur.id);
        }
        this.sql.exec(
          `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen)
           VALUES(?, ?, 'joined', ?, NULL, ?)
           ON CONFLICT(meeting_id, actor_id) DO UPDATE SET state='joined', joined_at=COALESCE(joined_at, excluded.joined_at), left_at=NULL, last_seen=excluded.last_seen`,
          cur.id, meActor, now, now,
        );
        const refreshed = this.meetingById(cur.id)!;
        const snap = this.hubSnapshot();
        if (wasRinging) {
          this.enqueueHub({
            kind: "call_handled",
            meetingId: cur.id,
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
      if (joinErr) return fail((joinErr as { msg: string; status: number }).msg, (joinErr as { msg: string; status: number }).status);

      await this.flushHub();
      await this.scheduleNextAlarm();

      // P1-10：签发 Token 前再次核验会议仍在进行且未被踢出
      const refreshed = this.meetingById(meeting.id);
      const curPart = refreshed ? this.meetingParticipants(refreshed.id).find((p) => p.actor_id === meActor) : null;
      if (!refreshed || (refreshed.status !== "ringing" && refreshed.status !== "active") || curPart?.state !== "joined") {
        return fail("通话已结束或权限已变更", 409);
      }
      const rtc = await createRtcAdapter(cfg).issueToken({
        roomName: this.roomNameFor(meeting.id),
        identity: meActor,
        name: this.nameOf(meActor, access.members),
        platform: platform as RtcClientPlatform,
        grantScreenShare: false,
        metadata: JSON.stringify({ channelId: this.channelId, meetingId: meeting.id, platform }),
      });
      return json({ meeting: this.serializeMeeting(refreshed, access.members), rtc });
    }

    // POST /meetings/:meetingId/decline（P1-10：仅限 1:1 响铃中的被叫方拒接，全端同步停铃）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "decline" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || meeting.status !== "ringing") return json({ ok: true });
      const part = this.meetingParticipants(meeting.id).find((p) => p.actor_id === meActor);
      if (meeting.started_by === meActor || part?.state !== "ringing") {
        return fail("仅被叫方可拒接来电", 403);
      }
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
      let releasedShare = false;
      this.ctx.storage.transactionSync(() => {
        const cur = this.meetingById(meeting.id);
        if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
        this.sql.exec(
          "UPDATE room_meeting_participants SET state = 'left', left_at = ? WHERE meeting_id = ? AND actor_id = ? AND state IN ('joined', 'ringing')",
          now, cur.id, meActor,
        );
        if (cur.screen_sharer_id === meActor) {
          this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", cur.id);
          releasedShare = true;
        }
      });
      if (releasedShare) {
        const roomName = this.roomNameFor(meeting.id);
        const cfg = await this.rtcConfig().catch(() => null);
        if (cfg) {
          await createRtcAdapter(cfg).updateParticipantPermissions(roomName, meActor, ["camera", "microphone"]).catch(() => {
            this.queueRtcCleanup("revoke_screen_share", roomName, meActor);
          });
        }
      }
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

    // POST /meetings/:meetingId/screen-share/claim（P0-06：服务端强校验桌面端，先撤旧共享者 LiveKit 推流权限再授新共享者）
    if (seg.length === 4 && seg[0] === "meetings" && seg[2] === "screen-share" && seg[3] === "claim" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || meeting.status !== "active") return fail("通话未进行中", 404);
      const b = await req.json<any>().catch(() => ({}));
      const platform = detectClientPlatform(req, b.platform);
      if (platform !== "desktop") return fail("移动端或受限客户端不支持发起屏幕共享，仅支持观看", 403);
      const force = b.force === true;

      let conflictSharer: string | null = null;
      let displaced: string | null = null;
      let claimErr: { msg: string; status: number } | null = null;
      this.ctx.storage.transactionSync(() => {
        const cur = this.meetingById(meeting.id);
        if (!cur || cur.status !== "active") {
          claimErr = { msg: "通话未进行中", status: 404 };
          return;
        }
        const part = this.meetingParticipants(cur.id).find((p) => p.actor_id === meActor);
        if (!part || part.state !== "joined") {
          claimErr = { msg: "请先加入通话", status: 403 };
          return;
        }
        const currentSharer = cur.screen_sharer_id;
        if (currentSharer && currentSharer !== meActor && !force) {
          conflictSharer = currentSharer;
          return;
        }
        displaced = currentSharer && currentSharer !== meActor ? currentSharer : null;
        this.sql.exec("UPDATE room_meetings SET screen_sharer_id = ? WHERE id = ?", meActor, cur.id);
        const refreshed = this.meetingById(cur.id)!;
        const snap = this.hubSnapshot();
        if (displaced) {
          this.enqueueHub({
            kind: "screen_share_revoked",
            meetingId: cur.id,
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

      if (claimErr) return fail((claimErr as { msg: string; status: number }).msg, (claimErr as { msg: string; status: number }).status);
      if (conflictSharer) {
        return json({
          conflict: true,
          currentSharerId: conflictSharer,
          currentSharerName: this.nameOf(conflictSharer, access.members),
        }, 409);
      }

      // P0-06：由服务端在 LiveKit 层落实权限——抢占时先撤旧共享者 screen_share，再授新共享者 screen_share（永不授予 screen_share_audio）
      const cfg = await this.rtcConfig().catch(() => null);
      if (cfg) {
        const adapter = createRtcAdapter(cfg);
        const roomName = this.roomNameFor(meeting.id);
        if (displaced) {
          await adapter.updateParticipantPermissions(roomName, displaced, ["camera", "microphone"]).catch((e) => {
            console.error("[im-room] revoke old sharer failed", e);
            this.queueRtcCleanup("revoke_screen_share", roomName, displaced);
          });
        }
        try {
          await adapter.updateParticipantPermissions(roomName, meActor, ["camera", "microphone", "screen_share"]);
        } catch (e) {
          console.error("[im-room] grant screen_share failed", e);
          this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ? AND screen_sharer_id = ?", meeting.id, meActor);
          return fail("更新屏幕共享推流权限失败，请重试", 503);
        }
      }

      await this.flushHub();
      await this.scheduleNextAlarm();
      const refreshed = this.meetingById(meeting.id)!;
      return json({ ok: true, meeting: this.serializeMeeting(refreshed, access.members) });
    }

    // POST /meetings/:meetingId/screen-share/release
    if (seg.length === 4 && seg[0] === "meetings" && seg[2] === "screen-share" && seg[3] === "release" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting) return json({ ok: true });
      let released = false;
      this.ctx.storage.transactionSync(() => {
        const cur = this.meetingById(meeting.id);
        if (cur && cur.screen_sharer_id === meActor) {
          this.sql.exec("UPDATE room_meetings SET screen_sharer_id = NULL WHERE id = ?", cur.id);
          const refreshed = this.meetingById(cur.id)!;
          this.enqueueHub({
            kind: "meeting_updated",
            meeting: this.serializeMeeting(refreshed, access.members),
            snapshot: this.hubSnapshot(),
          });
          released = true;
        }
      });
      if (released) {
        const roomName = this.roomNameFor(meeting.id);
        const cfg = await this.rtcConfig().catch(() => null);
        if (cfg) {
          await createRtcAdapter(cfg).updateParticipantPermissions(roomName, meActor, ["camera", "microphone"]).catch(() => {
            this.queueRtcCleanup("revoke_screen_share", roomName, meActor);
          });
        }
        await this.flushHub();
        await this.scheduleNextAlarm();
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
