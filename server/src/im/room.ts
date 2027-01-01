// 单个 IM 会话（1:1 私聊 / 群聊 / 部门群）的 Durable Object：消息、成员可见水位、附件与单会话检索的唯一权威来源（SSOT）。
// 严格遵循隐私铁律：任何读取消息、搜索、下载附件的接口均校验调用方在 room_members 中，组织管理员无隐含旁路读权。
import { mayContact, type Communication } from "./communication";
import { DurableObject } from "../platform/objects";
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
  IM_MAX_ATTACHMENTS,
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
  member_epoch?: number;
};

type MessageRow = {
  seq: number;
  id: string;
  client_msg_id: string | null;
  client_payload_hash: string | null;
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
  mutated_at: number | null;
  mutation_seq?: number | null;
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
  screen_sharer_rtc_identity: string | null;
  screen_share_revoking_id: string | null;
  screen_share_revoking_identity: string | null;
  screen_share_state?: "idle" | "granting" | "active" | "revoking" | null;
  screen_share_version: number;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  summary_note_ref: string | null;
};

/** 通话纪要：每个人在一通电话里最多一份。recording 记录中；stopping 已停、还没通知录制人的账号整理；processing 正在整理；done 卡片已发 */
type CallNotesRow = {
  meeting_id: string;
  actor_id: string;
  rtc_identity: string;
  note_meeting_id: string | null;
  state: "recording" | "stopping" | "processing" | "done";
  started_at: number;
  ended_at: number | null;
  attempts: number;
  next_try: number;
};

type MeetingParticipantRow = {
  meeting_id: string;
  actor_id: string;
  state: ImMeetingParticipantState;
  joined_at: number | null;
  left_at: number | null;
  last_seen: number | null;
  connection_sid: string | null;
  last_event_ts: number | null;
  seen_left_sids: string | null;
  session_id: string | null;
  join_platform: ImClientPlatform | null;
  rtc_identity: string | null;
  join_gen: number | null;
  revoked_join_gen?: number | null;
  member_epoch?: number | null;
};

/** R4-P0-03：从连接代次绑定的 LiveKit identity（u:<uid>#g<gen>-<rand>）还原逻辑 actorId（u:<uid>） */
function actorIdFromRtcIdentity(identity: string): string {
  const idx = identity.indexOf("#");
  return idx >= 0 ? identity.slice(0, idx) : identity;
}

/** R4-P0-03：每次入会生成绑定连接代次的 LiveKit identity，避免同账号多端共享同一 LiveKit 权限主体 */
function makeRtcIdentity(actorId: string, joinGen: number): string {
  return `${actorId}#g${joinGen}-${randomId("", 6)}`;
}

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
  member_epoch?: number | null;
  trigger_member_epoch?: number | null;
  bot_owner_member_epoch?: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
};

type RtcCleanupRow = {
  id: string;
  action: "delete_room" | "remove_participant" | "revoke_screen_share";
  room_name: string;
  identity: string | null;
  meeting_id: string | null;
  share_version: number | null;
  attempts: number;
  dead_letter?: number;
  next_retry_at: number;
  created_at: number;
};

const BOT_LEASE_MS = 90_000;
const BOT_MAX_QUEUED = 12;
const BOT_MAX_ROOT_FANOUT = 4;
const BOT_MAX_RUNS_PER_MINUTE = 20;
const MOBILE_UA_RE = /iPhone|iPad|iPod|Android|Mobile|HarmonyOS/i;

/**
 * P0-06 / R4-P0-03：以服务端会话可信平台（x-ardelva-session-platform）为第一依据：
 * - iOS / Android / web_mobile 会话（及其 WebView 子会话）强制为 mobile，任何 UA 或 body 字段都无法提升为 desktop；
 * - Mac / Windows 原生桌面会话为 desktop（除非客户端主动声明 mobile）；
 * - 纯浏览器会话须无移动 UA / Sec-CH-UA-Mobile 且显式声明 desktop；
 * - 缺省或未知来源一律 fail-closed 为 mobile。
 */
function detectClientPlatform(req: Request, requestedPlatform: unknown): ImClientPlatform {
  const trusted = (req.headers.get("x-ardelva-session-platform") ?? "").trim().toLowerCase();
  if (trusted === "mobile") return "mobile";
  if (trusted === "desktop") return requestedPlatform === "mobile" ? "mobile" : "desktop";
  if (trusted !== "web") return "mobile";
  const ua = req.headers.get("user-agent") ?? "";
  const chMobile = (req.headers.get("sec-ch-ua-mobile") ?? "").trim();
  if (chMobile === "?1" || MOBILE_UA_RE.test(ua)) return "mobile";
  return requestedPlatform === "desktop" ? "desktop" : "mobile";
}

export interface OrgAccessResult {
  communication?: Communication;
  active: boolean;
  role: string | null;
  memberEpoch?: number;
  rosterVersion: string;
  policyVersion?: string;
  members: Record<string, { name: string; email: string | null; status: string; memberEpoch?: number }>;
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
  // 一行预览不排版：加粗记号和链接地址不显示出来，只留文字
  const text = content.replace(/\*\*(.+?)\*\*/g, "$1").replace(/\[([^\[\]]+)\]\([^()\s]+\)/g, "$1").replace(/\s+/g, " ").trim();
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
  private screenShareLock: Promise<void> = Promise.resolve();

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
        client_payload_hash TEXT,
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
        status TEXT NOT NULL DEFAULT 'completed',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS room_rtc_cleanup (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        room_name TEXT NOT NULL,
        identity TEXT,
        meeting_id TEXT,
        share_version INTEGER,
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
        screen_share_version INTEGER NOT NULL DEFAULT 0,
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
        connection_sid TEXT,
        last_event_ts INTEGER,
        PRIMARY KEY (meeting_id, actor_id)
      );
      CREATE TABLE IF NOT EXISTS room_call_notes (
        meeting_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        rtc_identity TEXT NOT NULL,
        note_meeting_id TEXT,
        state TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_try INTEGER NOT NULL DEFAULT 0,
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
      CREATE TABLE IF NOT EXISTS room_call_tickets (
        ticket_hash TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        session_family_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_call_tickets_expires ON room_call_tickets(expires_at);
    `);
    // 兼容已有 SQLite 表结构：安全补齐新增列
    for (const col of [
      "ALTER TABLE room_messages ADD COLUMN client_payload_hash TEXT",
      "ALTER TABLE room_messages ADD COLUMN mutated_at INTEGER",
      "ALTER TABLE room_messages ADD COLUMN mutation_seq INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_bot_runs ADD COLUMN root_msg_id TEXT",
      "ALTER TABLE room_bot_runs ADD COLUMN lease_until INTEGER",
      "ALTER TABLE room_bot_runs ADD COLUMN auth_epoch TEXT",
      "ALTER TABLE room_meetings ADD COLUMN screen_share_version INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_meetings ADD COLUMN screen_share_revoking_id TEXT",
      "ALTER TABLE room_meetings ADD COLUMN screen_sharer_rtc_identity TEXT",
      "ALTER TABLE room_meetings ADD COLUMN screen_share_revoking_identity TEXT",
      "ALTER TABLE room_meeting_participants ADD COLUMN connection_sid TEXT",
      "ALTER TABLE room_meeting_participants ADD COLUMN last_event_ts INTEGER",
      "ALTER TABLE room_meeting_participants ADD COLUMN seen_left_sids TEXT",
      "ALTER TABLE room_meeting_participants ADD COLUMN session_id TEXT",
      "ALTER TABLE room_meeting_participants ADD COLUMN join_platform TEXT",
      "ALTER TABLE room_meeting_participants ADD COLUMN rtc_identity TEXT",
      "ALTER TABLE room_meeting_participants ADD COLUMN join_gen INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_webhook_events ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'",
      "ALTER TABLE room_webhook_events ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_rtc_cleanup ADD COLUMN meeting_id TEXT",
      "ALTER TABLE room_rtc_cleanup ADD COLUMN share_version INTEGER",
      "ALTER TABLE room_members ADD COLUMN member_epoch INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_meeting_participants ADD COLUMN member_epoch INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_bot_runs ADD COLUMN member_epoch INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_meetings ADD COLUMN screen_share_state TEXT NOT NULL DEFAULT 'idle'",
      "ALTER TABLE room_call_tickets ADD COLUMN consumed_at INTEGER",
      "ALTER TABLE room_call_tickets ADD COLUMN consumed_rtc_identity TEXT",
      "ALTER TABLE room_call_tickets ADD COLUMN consumed_join_gen INTEGER",
      "ALTER TABLE room_meeting_participants ADD COLUMN revoked_join_gen INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_bot_runs ADD COLUMN trigger_member_epoch INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_bot_runs ADD COLUMN bot_owner_member_epoch INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE room_rtc_cleanup ADD COLUMN dead_letter INTEGER NOT NULL DEFAULT 0",
    ]) {
      try { this.sql.exec(col); } catch {}
    }
    try {
      this.sql.exec("CREATE INDEX IF NOT EXISTS room_messages_mutation_seq ON room_messages(mutation_seq) WHERE mutation_seq > 0");
    } catch {}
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
    // P1-05：DO 冷启动自动恢复未刷出的 outbox、RTC 清理、未完成 bot 任务与活跃会议超时调度
    ctx.blockConcurrencyWhile(async () => {
      if (!this.initialized) return;
      await this.scheduleNextAlarm().catch(() => {});
      const pendingOutbox = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM room_hub_outbox").one().n;
      const pendingBots = this.sql.exec<{ n: number }>(
        "SELECT COUNT(*) n FROM room_bot_runs WHERE status IN ('queued', 'running')",
      ).one().n;
      if (pendingOutbox > 0) {
        this.ctx.waitUntil(this.flushHub().catch(() => {}));
      }
      if (pendingBots > 0) {
        this.recoverExpiredBotRuns(true);
      }
    });
  }

  private withScreenShareLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.screenShareLock;
    let release!: () => void;
    this.screenShareLock = new Promise<void>((resolve) => { release = resolve; });
    return prev.then(fn).finally(() => release());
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

  /** P0-04：严禁在组织级审计日志暴露 DM 或私密群组 ID（仅部门群为组织级公共结构） */
  private auditTargetChannel(): string {
    if (this.kind === "dm") return "dm";
    if (this.kind === "group") return "private-group";
    return this.channelId;
  }

  private lastSeq(): number {
    return this.sql.exec<{ s: number }>("SELECT COALESCE(MAX(seq), 0) s FROM room_messages").one().s;
  }

  private enqueueHub(payload: Record<string, unknown>) {
    this.sql.exec("INSERT INTO room_hub_outbox(payload) VALUES(?)", JSON.stringify(payload));
  }

  // MARK: 通话纪要

  /** 正在记录的那一份。记录的人离开、换了设备重新加入、通话结束，都算已经停止 */
  private activeCallNotes(m: MeetingRow): CallNotesRow | null {
    if (m.status !== "active") return null;
    const rows = this.sql.exec<CallNotesRow>("SELECT * FROM room_call_notes WHERE meeting_id = ? AND state = 'recording'", m.id).toArray();
    if (!rows.length) return null;
    const joined = new Map(this.meetingParticipants(m.id).filter((p) => p.state === "joined").map((p) => [p.actor_id, p.rtc_identity || p.actor_id]));
    return rows.find((r) => joined.get(r.actor_id) === r.rtc_identity) ?? null;
  }

  /** 通话状态变了以后：已经停止的纪要交给录制人的账号去整理。客户端直接退出、断线也不会漏 */
  private settleCallNotes() {
    const now = Date.now();
    for (const row of this.sql.exec<CallNotesRow>("SELECT * FROM room_call_notes WHERE state = 'recording'").toArray()) {
      const m = this.meetingById(row.meeting_id);
      if (m && this.activeCallNotes(m)?.actor_id === row.actor_id) continue;
      this.sql.exec(
        "UPDATE room_call_notes SET state = ?, ended_at = ?, attempts = 0, next_try = 0 WHERE meeting_id = ? AND actor_id = ?",
        row.note_meeting_id ? "stopping" : "done", now, row.meeting_id, row.actor_id,
      );
    }
    const due = this.sql.exec<CallNotesRow>("SELECT * FROM room_call_notes WHERE state = 'stopping' AND next_try <= ?", now).toArray();
    for (const row of due) {
      // 先记下下次重试的时间，通知途中重启了由 alarm 接着做
      this.sql.exec("UPDATE room_call_notes SET attempts = attempts + 1, next_try = ? WHERE meeting_id = ? AND actor_id = ?",
        now + Math.min(3600_000, 5_000 * 2 ** row.attempts), row.meeting_id, row.actor_id);
    }
    if (due.length) this.ctx.waitUntil(this.handOffCallNotes(due).catch((e) => console.error("[im-room] call notes", e)));
  }

  private async handOffCallNotes(rows: CallNotesRow[]) {
    await this.scheduleNextAlarm();
    const access = await this.verifyOrgMember(this.orgId, "");
    for (const row of rows) {
      const uid = actorUserId(row.actor_id);
      const m = this.meetingById(row.meeting_id);
      let ok = !uid || !m || row.attempts >= 20;
      if (!ok) {
        try {
          await call(userAgentStub(this.env, uid!), "/internal/call-notes-finish", {
            orgId: this.orgId, channelId: this.channelId, callId: row.meeting_id, noteMeetingId: row.note_meeting_id, stopped: row.ended_at,
            attendees: this.meetingParticipants(row.meeting_id).filter((p) => p.joined_at).map((p) => this.nameOf(p.actor_id, access)),
          });
          ok = true;
        } catch (e) {
          console.error("[im-room] call notes hand-off", e);
        }
      }
      // 期间又开始记录的，不动新的状态
      if (ok) this.sql.exec("UPDATE room_call_notes SET state = 'processing' WHERE meeting_id = ? AND actor_id = ? AND state = 'stopping'", row.meeting_id, row.actor_id);
    }
    await this.scheduleNextAlarm();
  }

  private async flushHub() {
    this.settleCallNotes();
    if (!this.orgId || !this.env.ORG_HUB) return;
    // P1-05：发往 Hub 前先落盘兜底 alarm，避免事务提交后、网络 await 期间 DO 重启留下无调度的 outbox
    const hasOutbox = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM room_hub_outbox").one().n > 0;
    if (!hasOutbox) return;
    const existingAlarm = await this.ctx.storage.getAlarm().catch(() => null);
    const now0 = Date.now();
    if (!existingAlarm || existingAlarm > now0 + 10_000) {
      await this.ctx.storage.setAlarm(now0 + 5_000).catch(() => {});
    }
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
        const cur = await this.ctx.storage.getAlarm().catch(() => null);
        if (!cur || cur > Date.now() + 10_000) await this.ctx.storage.setAlarm(Date.now() + 5_000).catch(() => {});
        return;
      }
      if (batch.length < 50) return;
    }
  }

  /** P1-11 / NEW-P0-01 / R5-P0-02：将远端 LiveKit 清理/撤权操作持久化到 room_rtc_cleanup，返回任务 ID 以支持按代次精准清理 */
  private queueRtcCleanup(
    action: RtcCleanupRow["action"],
    roomName: string,
    identity: string | null = null,
    meetingId: string | null = null,
    shareVersion: number | null = null,
    delayMs = 3_000,
  ): string {
    const now = Date.now();
    const id = randomId("rc-", 12);
    this.sql.exec(
      `INSERT INTO room_rtc_cleanup(id, action, room_name, identity, meeting_id, share_version, attempts, next_retry_at, created_at)
       VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      id, action, roomName, identity, meetingId, shareVersion, now + Math.max(0, delayMs), now,
    );
    return id;
  }

  private async flushRtcCleanup() {
    const now = Date.now();
    const due = this.sql.exec<RtcCleanupRow>(
      "SELECT * FROM room_rtc_cleanup WHERE COALESCE(dead_letter, 0) = 0 AND next_retry_at <= ? ORDER BY created_at ASC LIMIT 20",
      now,
    ).toArray();
    if (!due.length) return;
    let cfg: ResolvedRtcConfig | null = null;
    try {
      cfg = await this.rtcConfig();
    } catch (e) {
      console.error("[im-room] flushRtcCleanup rtcConfig failed", e);
      return;
    }
    if (!cfg) {
      // P1-11 / R6-P2-08：RTC 配置暂时为空时绝不视作远端删除/撤权已成功；超过 24 小时后移入 dead_letter 并记录结构化告警保留人工恢复依据
      console.warn("[im-room] flushRtcCleanup skipped: RTC config unavailable, keeping cleanup items queued", due.length);
      for (const row of due) {
        if (now - row.created_at > 86_400_000) {
          console.error(
            "[im-room] ALERT rtc cleanup moved to dead_letter after 24h without RTC config",
            JSON.stringify({ id: row.id, action: row.action, roomName: row.room_name, identity: row.identity, meetingId: row.meeting_id, createdAt: row.created_at }),
          );
          this.sql.exec("UPDATE room_rtc_cleanup SET dead_letter = 1 WHERE id = ?", row.id);
        } else {
          this.sql.exec("UPDATE room_rtc_cleanup SET next_retry_at = ? WHERE id = ?", now + 60_000, row.id);
        }
      }
      return;
    }
    const adapter = createRtcAdapter(cfg);
    for (const candidate of due) {
      if (candidate.action === "revoke_screen_share" && candidate.identity) {
        // R5-P0-02：所有屏幕共享撤权补偿与前台 claim/release/leave 统一走 withScreenShareLock 串行协调，
        // 并在持锁后重新读取清理记录与会议版本，杜绝 alarm 与在途授权 RPC 交错撤掉新授权或提前删记录
        await this.withScreenShareLock(async () => {
          const row = this.sql.exec<RtcCleanupRow>("SELECT * FROM room_rtc_cleanup WHERE id = ?", candidate.id).toArray()[0];
          if (!row || !row.identity) return;
          if (row.next_retry_at > Date.now()) return;
          try {
            if (row.meeting_id && row.share_version !== null) {
              const cur = this.meetingById(row.meeting_id);
              const curIdentity = cur?.screen_sharer_rtc_identity || cur?.screen_sharer_id;
              if (
                cur
                && cur.status === "active"
                && cur.screen_share_state === "active"
                && curIdentity === row.identity
                && cur.screen_share_version >= row.share_version
              ) {
                this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", row.id);
                return;
              }
            }
            await adapter.updateParticipantPermissions(row.room_name, row.identity, ["camera", "microphone"], { allowNotFound: true });
            if (row.meeting_id) {
              let clearedMeeting: MeetingRow | null = null;
              this.ctx.storage.transactionSync(() => {
                const cur = this.meetingById(row.meeting_id!);
                if (!cur) return;
                const actorId = actorIdFromRtcIdentity(row.identity!);
                const rowVer = row.share_version ?? 0;
                const curVer = cur.screen_share_version ?? 0;
                // R5-P0-02：严格按连接代次 rtc_identity 匹配（仅兼容历史 NULL 行才回退 actorId），绝不跨代次误清
                const matchesRevoking = cur.screen_share_revoking_identity
                  ? cur.screen_share_revoking_identity === row.identity
                  : cur.screen_share_revoking_id === actorId;
                const matchesSharer = (cur.screen_sharer_rtc_identity
                  ? cur.screen_sharer_rtc_identity === row.identity
                  : cur.screen_sharer_id === actorId)
                  && curVer <= rowVer;
                if (matchesRevoking || matchesSharer) {
                  const nextVer = matchesSharer ? curVer + 1 : curVer;
                  const nextState = matchesSharer
                    ? "idle"
                    : (cur.screen_sharer_id ? (cur.screen_share_state || "active") : "idle");
                  this.sql.exec(
                    `UPDATE room_meetings
                     SET screen_sharer_id = CASE WHEN ? THEN NULL ELSE screen_sharer_id END,
                         screen_sharer_rtc_identity = CASE WHEN ? THEN NULL ELSE screen_sharer_rtc_identity END,
                         screen_share_revoking_id = CASE WHEN ? THEN NULL ELSE screen_share_revoking_id END,
                         screen_share_revoking_identity = CASE WHEN ? THEN NULL ELSE screen_share_revoking_identity END,
                         screen_share_state = ?,
                         screen_share_version = ?
                     WHERE id = ? AND screen_share_version = ?`,
                    matchesSharer ? 1 : 0,
                    matchesSharer ? 1 : 0,
                    matchesRevoking ? 1 : 0,
                    matchesRevoking ? 1 : 0,
                    nextState,
                    nextVer,
                    cur.id,
                    curVer,
                  );
                  if (matchesSharer) clearedMeeting = this.meetingById(cur.id);
                }
              });
              if (clearedMeeting) {
                const access = await this.verifyOrgMember(this.orgId, "").catch(() => null);
                this.enqueueHub({
                  kind: "meeting_updated",
                  meeting: this.serializeMeeting(clearedMeeting, access?.members ?? {}),
                  snapshot: this.hubSnapshot(),
                });
                await this.flushHub().catch(() => {});
              }
            }
            this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", row.id);
          } catch (e) {
            console.error("[im-room] rtc cleanup retry failed", row.action, e);
            const attempts = row.attempts + 1;
            const activeRevoke = !!row.meeting_id && this.meetingById(row.meeting_id)?.status === "active";
            if (attempts >= 8 && !activeRevoke) {
              console.error("[im-room] rtc cleanup exhausted retries", row.action, row.room_name, row.identity);
              this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", row.id);
            } else {
              const delay = Math.min(60_000, 3_000 * Math.pow(2, Math.min(attempts, 6)));
              this.sql.exec(
                "UPDATE room_rtc_cleanup SET attempts = ?, next_retry_at = ? WHERE id = ?",
                attempts, Date.now() + delay, row.id,
              );
            }
          }
        });
        continue;
      }
      try {
        if (candidate.action === "delete_room") {
          await adapter.deleteRoom(candidate.room_name);
        } else if (candidate.action === "remove_participant" && candidate.identity) {
          await adapter.removeParticipant(candidate.room_name, candidate.identity);
        }
        this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", candidate.id);
      } catch (e) {
        console.error("[im-room] rtc cleanup retry failed", candidate.action, e);
        const attempts = candidate.attempts + 1;
        if (attempts >= 8) {
          console.error("[im-room] rtc cleanup exhausted retries", candidate.action, candidate.room_name, candidate.identity);
          this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", candidate.id);
        } else {
          const delay = Math.min(60_000, 3_000 * Math.pow(2, Math.min(attempts, 6)));
          this.sql.exec(
            "UPDATE room_rtc_cleanup SET attempts = ?, next_retry_at = ? WHERE id = ?",
            attempts, Date.now() + delay, candidate.id,
          );
        }
      }
    }
  }

  /**
   * R3-P0-01 / R4-P0-04 / R5-P0-02 / P1-11：统一的屏幕共享远端撤权流程（供 leave/kick/超时/Webhook/设备切换共用）：
   * 经 withScreenShareLock 与前台 claim/release/alarm 补偿串行协调；只有 LiveKit 明确成功撤销目标连接实例的 SCREEN_SHARE 后才清除 screen_share_revoking。
   */
  private async revokeRemoteScreenShare(
    meetingId: string,
    actorId: string,
    shareVersion: number,
    rtcIdentity?: string | null,
  ): Promise<boolean> {
    return await this.withScreenShareLock(async () => {
      const roomName = this.roomNameFor(meetingId);
      const targetIdentity = rtcIdentity || actorId;
      try {
        const cfg = await this.rtcConfig();
        if (!cfg) {
          console.warn("[im-room] revokeRemoteScreenShare: RTC config unavailable", meetingId, targetIdentity);
          this.queueRtcCleanup("revoke_screen_share", roomName, targetIdentity, meetingId, shareVersion);
          return false;
        }
        await createRtcAdapter(cfg).updateParticipantPermissions(roomName, targetIdentity, ["camera", "microphone"], { allowNotFound: true });
        this.sql.exec(
          `UPDATE room_meetings
           SET screen_share_revoking_id = CASE WHEN screen_share_revoking_identity = ? OR (screen_share_revoking_identity IS NULL AND screen_share_revoking_id = ?) THEN NULL ELSE screen_share_revoking_id END,
               screen_share_revoking_identity = CASE WHEN screen_share_revoking_identity = ? OR (screen_share_revoking_identity IS NULL AND screen_share_revoking_id = ?) THEN NULL ELSE screen_share_revoking_identity END,
               screen_share_state = CASE WHEN screen_sharer_id IS NULL THEN 'idle' ELSE screen_share_state END
           WHERE id = ?`,
          targetIdentity, actorId, targetIdentity, actorId, meetingId,
        );
        this.sql.exec(
          "DELETE FROM room_rtc_cleanup WHERE action = 'revoke_screen_share' AND meeting_id = ? AND identity = ? AND COALESCE(share_version, 0) <= ?",
          meetingId, targetIdentity, shareVersion,
        );
        return true;
      } catch (e) {
        console.error("[im-room] revokeRemoteScreenShare failed", meetingId, targetIdentity, e);
        this.queueRtcCleanup("revoke_screen_share", roomName, targetIdentity, meetingId, shareVersion);
        return false;
      }
    });
  }

  /** P1-05：DO 重启（coldStart）或租约超时后清理遗留 running 任务并唤醒 queued 队列 */
  private recoverExpiredBotRuns(coldStart = false) {
    const now = Date.now();
    const expired = coldStart
      ? this.sql.exec<BotRunRow>("SELECT * FROM room_bot_runs WHERE status = 'running'").toArray()
      : this.sql.exec<BotRunRow>(
          `SELECT * FROM room_bot_runs
           WHERE status = 'running' AND (
             (lease_until IS NOT NULL AND lease_until <= ?)
             OR (lease_until IS NULL AND COALESCE(started_at, created_at) <= ?)
           )`,
          now, now - BOT_LEASE_MS,
        ).toArray();
    for (const r of expired) {
      if (!coldStart && this.activeBotAbort?.runId === r.id) continue;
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
    // 清理超过 24 小时的 Webhook 去重记录（以及卡死超时的 processing 记录）和已过期一次性接听票据
    this.sql.exec("DELETE FROM room_webhook_events WHERE created_at < ?", Date.now() - 86_400_000);
    this.sql.exec("DELETE FROM room_call_tickets WHERE expires_at <= ?", Date.now());
    const now = Date.now();
    const active = this.activeMeetingRow();
    if (active) {
      const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
        active: false, role: null, rosterVersion: "0", members: {},
      }));
      if (active.status === "ringing" && now >= active.created_at + this.ringTimeoutMs()) {
        await this.finishMeeting(active, "missed", active.started_by, "未接通话", access.members);
      } else if (active.status === "active") {
        const staleBefore = now - this.heartbeatTtlMs();
        let changed = false;
        let revokedSharer: string | null = null;
        let revokedSharerIdentity: string | null = null;
        let revokedShareVersion = 0;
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
                revokedShareVersion = (cur.screen_share_version ?? 0) + 1;
                revokedSharerIdentity = cur.screen_sharer_rtc_identity || p.rtc_identity || p.actor_id;
                this.sql.exec(
                  "UPDATE room_meetings SET screen_sharer_id = NULL, screen_sharer_rtc_identity = NULL, screen_share_revoking_id = ?, screen_share_revoking_identity = ?, screen_share_version = ? WHERE id = ?",
                  p.actor_id, revokedSharerIdentity, revokedShareVersion, cur.id,
                );
                revokedSharer = p.actor_id;
              }
              changed = true;
            }
          }
        });
        if (revokedSharer) {
          await this.revokeRemoteScreenShare(active.id, revokedSharer, revokedShareVersion, revokedSharerIdentity);
        }
        // 对方断线（webhook 已标成离开）后一直没回来：留出和心跳一样长的时间让他重试，再结束
        const aloneSince = this.aloneInDmSince(active.id);
        if (changed || (aloneSince !== null && aloneSince <= staleBefore)) {
          const refreshed = this.meetingById(active.id);
          const stillJoined = this.meetingParticipants(active.id).filter((p) => p.state === "joined");
          // 1:1 只剩一个人也结束：和对方点挂断（/leave）一样，不让他一个人留在通话里
          if (refreshed && (stillJoined.length === 0 || (this.kind === "dm" && stillJoined.length < 2))) {
            const dur = formatDurationText(now - (refreshed.started_at ?? refreshed.created_at));
            await this.finishMeeting(refreshed, "ended", refreshed.started_by, `通话已结束 · 时长 ${dur}`, access.members);
          } else if (refreshed) {
            this.enqueueHub({
              kind: "meeting_updated",
              meeting: this.serializeMeeting(refreshed, access.members),
              snapshot: this.hubSnapshot(),
            });
            await this.scheduleNextAlarm();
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

  private heartbeatTtlMs(): number {
    const raw = Number((this.env as unknown as Record<string, string | undefined>).IM_MEETING_TTL_MS);
    if (Number.isFinite(raw) && raw >= 500 && raw <= 600_000) return raw;
    return IM_MEETING_HEARTBEAT_TTL_MS;
  }

  /** 1:1 通话里只剩一个人时，返回对方离开的时间；两个人都在或都不在时返回 null */
  private aloneInDmSince(meetingId: string): number | null {
    if (this.kind !== "dm") return null;
    const parts = this.meetingParticipants(meetingId);
    if (parts.filter((p) => p.state === "joined").length !== 1) return null;
    const left = parts.filter((p) => p.state !== "joined" && p.left_at).map((p) => p.left_at as number);
    return left.length ? Math.max(...left) : null;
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
    const notesBy = this.activeCallNotes(m)?.actor_id ?? null;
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
      notesBy,
      notesByName: notesBy ? this.nameOf(notesBy, names) : null,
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
    const nextCleanup = this.sql.exec<{ t: number | null }>("SELECT MIN(next_retry_at) t FROM room_rtc_cleanup WHERE COALESCE(dead_letter, 0) = 0").one().t;
    if (nextCleanup !== null) consider(nextCleanup);
    const nextBotLease = this.sql.exec<{ t: number | null }>(
      "SELECT MIN(COALESCE(lease_until, COALESCE(started_at, created_at) + ?)) t FROM room_bot_runs WHERE status = 'running'",
      BOT_LEASE_MS,
    ).one().t;
    if (nextBotLease !== null) consider(nextBotLease + 500);
    const queuedBots = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM room_bot_runs WHERE status = 'queued'").one().n;
    if (queuedBots > 0 && !this.botQueueRunning) consider(now + 2_000);

    const nextNotes = this.sql.exec<{ t: number | null }>("SELECT MIN(next_try) t FROM room_call_notes WHERE state = 'stopping'").one().t;
    if (nextNotes !== null) consider(nextNotes);

    const active = this.activeMeetingRow();
    if (active) {
      if (active.status === "ringing") {
        consider(active.created_at + this.ringTimeoutMs());
      } else if (active.status === "active") {
        const joined = this.meetingParticipants(active.id).filter((p) => p.state === "joined");
        const earliest = joined.reduce((acc, p) => Math.min(acc, p.last_seen ?? p.joined_at ?? active.created_at), now);
        // 别人的每次心跳都会重新安排：到期的不能再往后推，不然人多时一直轮不到清理掉线的人
        consider(earliest + this.heartbeatTtlMs() + 1_000);
        const aloneSince = this.aloneInDmSince(active.id);
        if (aloneSince !== null) consider(aloneSince + this.heartbeatTtlMs() + 500);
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
        "UPDATE room_meetings SET status = ?, ended_at = ?, screen_sharer_id = NULL, screen_sharer_rtc_identity = NULL, screen_share_revoking_id = NULL, screen_share_revoking_identity = NULL, screen_share_version = screen_share_version + 1 WHERE id = ?",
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
    await this.scheduleNextAlarm();
    await this.flushHub();
    if (deleteRemote) {
      const roomName = this.roomNameFor(meeting.id);
      let deleted = false;
      try {
        const cfg = await this.rtcConfig();
        if (cfg) {
          await createRtcAdapter(cfg).deleteRoom(roomName);
          deleted = true;
        } else {
          console.warn("[im-room] finishMeeting: RTC config unavailable, deferring deleteRoom", meeting.id);
        }
      } catch (e) {
        console.error("[im-room] deleteRoom", e);
        deleted = false;
      }
      if (!deleted) {
        this.queueRtcCleanup("delete_room", roomName, null, meeting.id, null);
      }
      await this.scheduleNextAlarm();
    }
  }

  private async evictActorFromActiveMeeting(
    actorId: string,
    names: OrgAccessResult["members"],
    auditActor?: string,
    opts?: {
      meetingId?: string;
      expectedSessionId?: string;
      evictIfUnbound?: boolean;
      expectedRtcIdentity?: string;
      expectedJoinGen?: number;
      maxMemberEpoch?: number;
      markKicked?: boolean;
    },
  ): Promise<boolean> {
    const active = opts?.meetingId ? this.meetingById(opts.meetingId) : this.activeMeetingRow();
    if (!active || (active.status !== "ringing" && active.status !== "active")) return false;
    const now = Date.now();
    const markKicked = opts?.markKicked !== false;
    let evicted = false;
    let evictedWasSharer = false;
    let evictedShareVersion = 0;
    let evictedRtcIdentity: string = actorId;
    let evictedShareIdentity: string = actorId;
    this.ctx.storage.transactionSync(() => {
      const cur = this.meetingById(active.id);
      if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
      const part = this.meetingParticipants(cur.id).find((p) => p.actor_id === actorId);
      if (!part || (part.state !== "joined" && part.state !== "ringing")) return;
      // R5-P1-01：在原子事务内复核 Session、连接代次与任期，阻断旧设备/旧会话撤权踢掉新重入终端
      if (opts?.expectedSessionId) {
        if (part.session_id && part.session_id !== opts.expectedSessionId) return;
        if (!part.session_id && opts.evictIfUnbound === false) return;
      }
      if (opts?.expectedRtcIdentity && (part.rtc_identity || actorId) !== opts.expectedRtcIdentity) {
        return;
      }
      if (typeof opts?.expectedJoinGen === "number" && (part.join_gen ?? 0) !== opts.expectedJoinGen) {
        return;
      }
      if (typeof opts?.maxMemberEpoch === "number" && (part.member_epoch ?? 0) > opts.maxMemberEpoch) {
        return;
      }
      evictedRtcIdentity = part.rtc_identity || actorId;
      const shouldRecordRevokedGen = !markKicked && (typeof opts?.expectedJoinGen === "number" || !!opts?.expectedRtcIdentity);
      this.sql.exec(
        `UPDATE room_meeting_participants
         SET state = ?, left_at = ?, last_event_ts = MAX(COALESCE(last_event_ts, 0), ?),
             revoked_join_gen = CASE WHEN ? THEN MAX(COALESCE(revoked_join_gen, 0), COALESCE(join_gen, 0)) ELSE COALESCE(revoked_join_gen, 0) END
         WHERE meeting_id = ? AND actor_id = ? AND COALESCE(join_gen, 0) = ?`,
        markKicked ? "kicked" : "left",
        now,
        now,
        shouldRecordRevokedGen ? 1 : 0,
        cur.id,
        actorId,
        part.join_gen ?? 0,
      );
      const sharerMatches = cur.screen_sharer_id === actorId
        && (!cur.screen_sharer_rtc_identity || cur.screen_sharer_rtc_identity === evictedRtcIdentity);
      if (sharerMatches) {
        evictedShareVersion = (cur.screen_share_version ?? 0) + 1;
        evictedShareIdentity = cur.screen_sharer_rtc_identity || evictedRtcIdentity;
        this.sql.exec(
          `UPDATE room_meetings
           SET screen_sharer_id = NULL, screen_sharer_rtc_identity = NULL,
               screen_share_revoking_id = ?, screen_share_revoking_identity = ?,
               screen_share_state = 'revoking', screen_share_version = ?
           WHERE id = ?`,
          actorId, evictedShareIdentity, evictedShareVersion, cur.id,
        );
        evictedWasSharer = true;
      }
      evicted = true;
    });
    if (!evicted) return false;
    const roomName = this.roomNameFor(active.id);
    const generationScoped = !!(opts?.expectedSessionId || opts?.expectedRtcIdentity || typeof opts?.expectedJoinGen === "number" || typeof opts?.maxMemberEpoch === "number");
    const removeTargets = generationScoped
      ? Array.from(new Set([evictedRtcIdentity, ...(evictedWasSharer ? [evictedShareIdentity] : [])].filter(Boolean)))
      : Array.from(new Set([evictedRtcIdentity, ...(evictedWasSharer ? [evictedShareIdentity] : []), actorId].filter(Boolean)));
    let removedRemote = false;
    try {
      const cfg = await this.rtcConfig();
      if (cfg) {
        const adapter = createRtcAdapter(cfg);
        for (const t of removeTargets) {
          await adapter.removeParticipant(roomName, t);
        }
        removedRemote = true;
      } else {
        console.warn("[im-room] evictActor: RTC config unavailable, deferring removeParticipant", active.id, evictedRtcIdentity);
      }
    } catch (e) {
      console.error("[im-room] removeParticipant", e);
      removedRemote = false;
    }
    if (removedRemote) {
      if (evictedWasSharer) {
        this.sql.exec(
          `UPDATE room_meetings
           SET screen_share_revoking_id = CASE WHEN screen_share_revoking_identity = ? OR (screen_share_revoking_identity IS NULL AND screen_share_revoking_id = ?) THEN NULL ELSE screen_share_revoking_id END,
               screen_share_revoking_identity = CASE WHEN screen_share_revoking_identity = ? OR (screen_share_revoking_identity IS NULL AND screen_share_revoking_id = ?) THEN NULL ELSE screen_share_revoking_identity END,
               screen_share_state = CASE WHEN screen_sharer_id IS NULL THEN 'idle' ELSE screen_share_state END
           WHERE id = ?`,
          evictedShareIdentity, actorId, evictedShareIdentity, actorId, active.id,
        );
        this.sql.exec(
          "DELETE FROM room_rtc_cleanup WHERE action = 'revoke_screen_share' AND meeting_id = ? AND identity = ? AND COALESCE(share_version, 0) <= ?",
          active.id, evictedShareIdentity, evictedShareVersion,
        );
      }
    } else {
      this.queueRtcCleanup("remove_participant", roomName, evictedRtcIdentity, active.id, null);
      if (evictedWasSharer) {
        this.queueRtcCleanup("revoke_screen_share", roomName, evictedShareIdentity, active.id, evictedShareVersion);
      }
    }
    if (auditActor) this.audit(auditActor, "im.meeting.kick", this.auditTargetChannel(), `${active.id}:${actorId}`);
    const refreshed = this.meetingById(active.id);
    if (!refreshed) return true;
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
      await this.scheduleNextAlarm();
      await this.flushHub();
    }
    return true;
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
         AND (instr(mentions_json, ?) > 0 OR instr(mentions_json, '"@all"') > 0)`,
      effectiveRead, me.visible_from_seq, me.actor_id, JSON.stringify(me.actor_id),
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
        memberEpoch: m.member_epoch ?? 0,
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
    const peer = this.kind === "dm" ? (members.find(m => m.actor_id !== me.actor_id) ?? me) : null;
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

  private lastMutationSeq(): number {
    return Number(this.meta("mutation_seq") || "0") || 0;
  }

  private nextMutationSeq(): number {
    const next = this.lastMutationSeq() + 1;
    this.setMeta("mutation_seq", String(next));
    return next;
  }

  private hydrateMessages(rows: MessageRow[], visibleFromSeq: number, namesOrAccess: OrgAccessResult | OrgAccessResult["members"]): ImMessage[] {
    if (!rows.length) return [];
    // R3-P1-01：使用 json_each(?) 仅占 1 个绑定参数，彻底规避 Cloudflare DO SQLite 100 参数上限
    const idsJson = JSON.stringify(rows.map(r => r.id));
    const reactionMap = new Map<string, Map<string, string[]>>();
    for (const r of this.sql.exec<{ msg_id: string; emoji: string; actor_id: string }>(
      `SELECT msg_id, emoji, actor_id FROM room_reactions
       WHERE msg_id IN (SELECT value FROM json_each(?))
       ORDER BY created_at ASC`,
      idsJson,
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
      for (const t of this.sql.exec<MessageRow>(
        `SELECT * FROM room_messages WHERE id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(replyIds),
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
        mutationSeq: r.mutation_seq ?? 0,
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
    messageId?: string;
    triggerSeq?: number;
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

  private abortBotRuns(filterBotActorId?: string, opts?: { maxMemberEpoch?: number; triggerUserId?: string }): number {
    const now = Date.now();
    const conds = ["status IN ('queued', 'running')"];
    const params: unknown[] = [];
    const hasMaxEpoch = typeof opts?.maxMemberEpoch === "number";
    // R6-P2-03：分别比对触发人与助理所属成员的各自任期，避免两人恢复次数不同时因取 MAX 漏掉原任期任务
    if (filterBotActorId && opts?.triggerUserId) {
      if (hasMaxEpoch) {
        conds.push(
          "((bot_actor_id = ? AND COALESCE(NULLIF(bot_owner_member_epoch, 0), member_epoch, 0) <= ?) OR (trigger_user_id = ? AND COALESCE(NULLIF(trigger_member_epoch, 0), member_epoch, 0) <= ?))",
        );
        params.push(filterBotActorId, opts.maxMemberEpoch, opts.triggerUserId, opts.maxMemberEpoch);
      } else {
        conds.push("(bot_actor_id = ? OR trigger_user_id = ?)");
        params.push(filterBotActorId, opts.triggerUserId);
      }
    } else if (filterBotActorId) {
      conds.push("bot_actor_id = ?");
      params.push(filterBotActorId);
      if (hasMaxEpoch) {
        conds.push("COALESCE(NULLIF(bot_owner_member_epoch, 0), member_epoch, 0) <= ?");
        params.push(opts.maxMemberEpoch);
      }
    } else if (opts?.triggerUserId) {
      conds.push("trigger_user_id = ?");
      params.push(opts.triggerUserId);
      if (hasMaxEpoch) {
        conds.push("COALESCE(NULLIF(trigger_member_epoch, 0), member_epoch, 0) <= ?");
        params.push(opts.maxMemberEpoch);
      }
    } else if (hasMaxEpoch) {
      conds.push("COALESCE(member_epoch, 0) <= ?");
      params.push(opts.maxMemberEpoch);
    }
    const where = conds.join(" AND ");
    const active = this.sql
      .exec<BotRunRow>(`SELECT * FROM room_bot_runs WHERE ${where}`, ...params)
      .toArray();
    if (!active.length) return 0;
    this.sql.exec(
      `UPDATE room_bot_runs SET status = 'aborted', finished_at = ? WHERE ${where}`,
      now,
      ...params,
    );
    const abortedIds = new Set(active.map((r) => r.id));
    if (this.activeBotAbort && abortedIds.has(this.activeBotAbort.runId)) {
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

  /** P1-05 / P1-09 / R5-P0-03 / R6-P2-03：与消息落库在同一事务内持久化触发记录（分别保存触发人与助理主人任期），并强限队长、根消息总扇出和每分钟速率 */
  private enqueueBotRunsInTx(msg: MessageRow, triggerUserId: string, mentions: string[], rootMsgId?: string): boolean {
    if (this.meta("archived_at")) return false;
    const allM = this.allMembers();
    const roomBots = allM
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

    const memberByActor = new Map(allM.map((m) => [m.actor_id, m]));
    const triggerMemberEpoch = memberByActor.get(userActor(triggerUserId))?.member_epoch ?? 0;

    let insertedAny = false;
    for (const t of triggered) {
      if (queuedCount >= BOT_MAX_QUEUED || rootCount >= BOT_MAX_ROOT_FANOUT || recentCount >= BOT_MAX_RUNS_PER_MINUTE) {
        break;
      }
      const runId = randomId("br-", 14);
      const botMemberEpoch = memberByActor.get(t.botActorId)?.member_epoch ?? 0;
      const runEpoch = Math.max(botMemberEpoch, triggerMemberEpoch);
      this.sql.exec(
        `INSERT INTO room_bot_runs(id, trigger_msg_id, root_msg_id, trigger_user_id, bot_actor_id, bot_hop, status, member_epoch, trigger_member_epoch, bot_owner_member_epoch, created_at)
         VALUES(?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
        runId, msg.id, rootId, triggerUserId, t.botActorId, t.nextHop, runEpoch, triggerMemberEpoch, botMemberEpoch, now,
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

        let authDirty = false;
        const verifyRunAuth = async (): Promise<boolean> => {
          if (controller.signal.aborted || authDirty) return false;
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
          // P1-07：异步授权 RPC 返回后必须再次复核取消信号、本地权限版本及续租影响行数，防止并发中止窗口内继续写副作用
          if (controller.signal.aborted || authDirty) return false;
          const postCheckLocal = this.localAuthState(run.bot_actor_id);
          if (!postCheckLocal || postCheckLocal.key !== postLocal.key) return false;
          const leaseRes = this.sql.exec(
            "UPDATE room_bot_runs SET lease_until = ? WHERE id = ? AND status = 'running'",
            Date.now() + BOT_LEASE_MS, run.id,
          );
          return leaseRes.rowsWritten === 1;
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
        let pendingStreamText: string | null = null;
        let streamFlushPromise: Promise<void> | null = null;

        // P0-05：无论是否检索企业知识库，所有非空流式片段均须先缓冲并实时复核房间成员与组织授权（verifyRunAuth），
        // 成员撤权、助手停用或知识权限收紧时立即中止且绝不向已撤权成员外泄片段
        const flushVerifiedStream = () => {
          if (streamFlushPromise || authDirty || controller.signal.aborted) return;
          streamFlushPromise = (async () => {
            try {
              while (pendingStreamText !== null && !authDirty && !controller.signal.aborted) {
                const now = Date.now();
                if (now - lastStreamAt < 250) {
                  await new Promise((r) => setTimeout(r, 250 - (now - lastStreamAt)));
                  if (authDirty || controller.signal.aborted) break;
                }
                const snapshotText = pendingStreamText;
                pendingStreamText = null;
                const ok = await verifyRunAuth();
                if (!ok || authDirty || controller.signal.aborted) {
                  authDirty = true;
                  pendingStreamText = null;
                  try { controller.abort(); } catch {}
                  break;
                }
                const liveLocal = this.localAuthState(run.bot_actor_id);
                if (!liveLocal || liveLocal.key !== postLocal.key) {
                  authDirty = true;
                  pendingStreamText = null;
                  try { controller.abort(); } catch {}
                  break;
                }
                lastStreamAt = Date.now();
                this.emitBotStream({
                  runId: run.id,
                  botActorId: run.bot_actor_id,
                  botName: botCtx.bot.name,
                  botType: botCtx.bot.actorType,
                  text: snapshotText,
                  status: "running",
                  triggerSeq: triggerMsg?.seq ?? 0,
                }, liveLocal.humans);
              }
            } finally {
              streamFlushPromise = null;
            }
          })();
        };

        const streamThrottle = (text: string) => {
          if (controller.signal.aborted || authDirty) return;
          const curLocal = this.localAuthState(run.bot_actor_id);
          if (!curLocal || curLocal.key !== postLocal.key) {
            authDirty = true;
            pendingStreamText = null;
            try { controller.abort(); } catch {}
            return;
          }
          pendingStreamText = text.slice(0, IM_MAX_MESSAGE_CHARS);
          flushVerifiedStream();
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
            execTool: async (name, args, toolCallId, signal) => {
              // P0-05 / P1-07 / P1-09：每次工具执行前复核取消信号、运行态、本地水位与组织授权指纹
              if (signal.aborted || !(await verifyRunAuth()) || signal.aborted) {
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
                }, undefined, signal);
                // 检索返回后立刻复核一次权限，防止检索耗时窗口内拉人或收紧权限后将结果送入生成
                if (signal.aborted || !(await verifyRunAuth()) || signal.aborted) {
                  authDirty = true;
                  try { controller.abort(); } catch {}
                  return JSON.stringify({ error: "成员或权限已变更，本次助手任务已中止" });
                }
                return JSON.stringify(rag);
              }
              if (name === "check_owner_freebusy" && botCtx.bot.actorType === "user_assistant" && botCtx.bot.allowFreeBusy && botCtx.bot.ownerUserId) {
                const from = typeof args.fromIso === "string" ? Date.parse(args.fromIso) : Date.now();
                const to = typeof args.toIso === "string" ? Date.parse(args.toIso) : (Number.isFinite(from) ? from : Date.now()) + 7 * 86400_000;
                const fb = await call<{ slots: FreeBusySlot[] }>(
                  userAgentStub(this.env, botCtx.bot.ownerUserId),
                  "/internal/assistant-freebusy",
                  { from: Number.isFinite(from) ? from : Date.now(), to: Number.isFinite(to) ? to : Date.now() + 7 * 86400_000 },
                  { "x-user-id": botCtx.bot.ownerUserId },
                  signal,
                );
                return JSON.stringify(fb);
              }
              if (name === "submit_owner_inbox_item" && botCtx.bot.actorType === "user_assistant" && botCtx.bot.allowInboxCapture && botCtx.bot.ownerUserId) {
                const kind = args.kind === "message" ? "message" : "todo";
                const title = typeof args.title === "string" ? args.title.trim().slice(0, 160) : "";
                const detail = typeof args.detail === "string" ? args.detail.trim().slice(0, 1000) : "";
                const due = typeof args.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.due.trim()) ? args.due.trim() : null;
                if (!title) return JSON.stringify({ error: "标题不能为空" });
                // P1-07 / R5-P1-05：写入审批箱前核验未中止且任务仍在 running，并把 runId/leaseUntil 传给 UserAgent 做接收端复核
                const curRun = this.sql.exec<{ status: string; lease_until: number | null }>(
                  "SELECT status, lease_until FROM room_bot_runs WHERE id = ?",
                  run.id,
                ).toArray()[0];
                if (signal.aborted || controller.signal.aborted || authDirty || curRun?.status !== "running") {
                  authDirty = true;
                  return JSON.stringify({ error: "本次助手任务已中止，未写入收件箱" });
                }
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
                    sourceMsgId: run.trigger_msg_id,
                    sourceRunId: run.id,
                    sourceRunLeaseUntil: curRun.lease_until ?? (Date.now() + BOT_LEASE_MS),
                    botActorId: run.bot_actor_id,
                    audience: postLocal.humans,
                  },
                  { "x-user-id": botCtx.bot.ownerUserId },
                  signal,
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

          pendingStreamText = null;
          if (streamFlushPromise) await streamFlushPromise;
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

          await this.scheduleNextAlarm();
          await this.flushHub();
          // R4-P0-01：完成帧只通知任务结束与消息 ID，绝不携带正文（正文严格经已按 visible_from_seq 鉴权的 message_new 投递）
          this.emitBotStream({
            runId: run.id,
            botActorId: run.bot_actor_id,
            botName: botCtx.bot.name,
            botType: botCtx.bot.actorType,
            text: "",
            status: "done",
            messageId: (inserted as MessageRow).id,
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
          pendingStreamText = null;
          if (streamFlushPromise) await streamFlushPromise;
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
      const members = Array.isArray(b.members) ? b.members as { actorId: string; actorType?: ImActorType; role: ImMemberRole; memberEpoch?: number }[] : [];
      if (!orgId || !channelId || !members.length) return fail("初始化参数无效");

      let initEventSeq = 0;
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
        const initDeptVer = Number(b.deptRosterVersion ?? 0);
        if (Number.isFinite(initDeptVer) && initDeptVer > 0) {
          this.setMeta("dept_roster_version", String(initDeptVer));
        }
        for (const m of members) {
          const epoch = typeof m.memberEpoch === "number" && m.memberEpoch > 0 ? Math.floor(m.memberEpoch) : 0;
          this.sql.exec(
            `INSERT OR IGNORE INTO room_members(actor_id, actor_type, owner_user_id, role, visible_from_seq, read_seq, pinned, muted, joined_at, member_epoch)
             VALUES(?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`,
            m.actorId, m.actorType ?? actorTypeOf(m.actorId), actorAssistantOwnerId(m.actorId), m.role, now, epoch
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
        // NEW-P1-02：入队唯一带版本号的创建事件，保障在线受邀者收到 channel_upsert，且可被 Hub 用 initEventSeq 幂等去重
        this.enqueueHub({ kind: "sync_channel", created: true, snapshot: this.hubSnapshot() });
        initEventSeq = this.sql.exec<{ s: number }>("SELECT COALESCE(MAX(seq), 0) s FROM room_hub_outbox").one().s;
      });
      await this.scheduleNextAlarm();
      return json({ ok: true, snapshot: this.hubSnapshot(), existed: false, initEventSeq });
    }

    if (path === "/internal/check-member") {
      if (!this.initialized) return json({ member: false });
      const rawUid = String(b.userId ?? "");
      if (!rawUid) return json({ member: false });
      return json({ member: !!this.getMember(userActor(rawUid)) });
    }

    // 能不能看这通电话的纪要：真正接通过的人。名单以这里为准，不另存一份
    if (path === "/internal/call-notes-access") {
      if (!this.initialized) return json({ allowed: false });
      const actorId = userActor(String(b.userId ?? ""));
      const p = this.meetingParticipants(String(b.callId ?? "")).find((x) => x.actor_id === actorId);
      return json({ allowed: !!p?.joined_at });
    }

    // 录制人的账号整理好了：发纪要卡片。重复通知、补传后重新整理时不再发第二张
    if (path === "/internal/call-notes-ready") {
      if (!this.initialized) return fail("会话不存在", 404);
      const actorId = userActor(String(b.userId ?? ""));
      const row = this.sql.exec<CallNotesRow>(
        "SELECT * FROM room_call_notes WHERE meeting_id = ? AND actor_id = ? AND note_meeting_id = ?",
        String(b.callId ?? ""), actorId, String(b.noteMeetingId ?? ""),
      ).toArray()[0];
      if (!row) return fail("通话纪要不存在", 404);
      const link = typeof b.link === "string" && /^\/l\/#[0-9a-f]{64}\.[A-Za-z0-9_-]{43}$/.test(b.link) ? b.link : null;
      const card = String(b.card ?? "").slice(0, 2000);
      if (row.state !== "processing" && row.state !== "stopping") return json({ ok: true });
      const access = await this.verifyOrgMember(this.orgId, "");
      this.ctx.storage.transactionSync(() => {
        const done = this.sql.exec("UPDATE room_call_notes SET state = 'done' WHERE meeting_id = ? AND actor_id = ? AND state IN ('processing', 'stopping')", row.meeting_id, actorId);
        if (!done.rowsWritten || !card) return;
        if (link) this.sql.exec("UPDATE room_meetings SET summary_note_ref = ? WHERE id = ?", link, row.meeting_id);
        const message = this.insertCallCardMessage(actorId, card, now, access.members);
        this.enqueueHub({ kind: "message_new", message, senderUserId: actorUserId(actorId) ?? "", mentions: [], snapshot: this.hubSnapshot() });
      });
      await this.flushHub();
      return json({ ok: true });
    }

    // R5-P1-05：供 UserAgent /internal/assistant-inbox 在接收端复核发起方 bot run 是否仍处于有效 running 状态且未过租约
    if (path === "/internal/bot-run-verify") {
      if (!this.initialized) return json({ valid: false, reason: "uninitialized" });
      const runId = String(b.runId ?? "").trim();
      const botActorId = String(b.botActorId ?? "").trim();
      if (!runId || !botActorId) return json({ valid: false, reason: "missing_params" });
      const row = this.sql.exec<BotRunRow>("SELECT * FROM room_bot_runs WHERE id = ?", runId).toArray()[0];
      if (!row || row.bot_actor_id !== botActorId) return json({ valid: false, reason: "not_found" });
      if (row.status !== "running") return json({ valid: false, status: row.status, reason: "not_running" });
      if (row.lease_until !== null && row.lease_until <= now) {
        return json({ valid: false, status: row.status, reason: "lease_expired" });
      }
      return json({ valid: true, status: row.status, leaseUntil: row.lease_until });
    }

    if (path === "/internal/sync-dept") {
      if (!this.initialized || this.kind !== "dept") return json({ ok: true });
      const deptDeleted = b.deptDeleted === true;
      const incomingVersion = Number(b.deptRosterVersion ?? 0);
      const userIds: string[] = deptDeleted ? [] : (Array.isArray(b.memberIds) ? b.memberIds.map(String) : []);
      const deptName = typeof b.deptName === "string" ? b.deptName.trim().slice(0, IM_MAX_GROUP_NAME) : "";
      const desired = new Set(userIds.map(userActor));
      const accessForEpochs = userIds.length
        ? await this.verifyOrgMember(this.orgId, "").catch(() => null)
        : null;
      const existing = new Map(this.allMembers().filter(m => m.actor_type === "user").map(m => [m.actor_id, m]));
      const removedActors: string[] = [];
      let changed = false;
      let stale = false;

      this.ctx.storage.transactionSync(() => {
        // R4-P0-05 / R3-P0-02 / NEW-P0-03：统一使用 Org 权威 roster.version；一旦房间已有正版本号，拒绝版本号 <= currentVersion 或缺失的同步请求
        const currentVersion = Number(this.meta("dept_roster_version") || "0") || 0;
        const validIncoming = Number.isFinite(incomingVersion) && incomingVersion > 0;
        if (currentVersion > 0 && (!validIncoming || incomingVersion <= currentVersion)) {
          stale = true;
          return;
        }
        if (validIncoming && incomingVersion > currentVersion) {
          this.setMeta("dept_roster_version", String(incomingVersion));
        }
        if (deptDeleted && !this.meta("archived_at")) {
          this.setMeta("archived_at", String(now));
          changed = true;
        }
        if (deptName && deptName !== this.meta("name")) {
          this.setMeta("name", deptName);
          changed = true;
        }
        for (const actorId of desired) {
          const uid = actorUserId(actorId);
          const epoch = uid ? (accessForEpochs?.members[uid]?.memberEpoch ?? 1) : 1;
          const prev = existing.get(actorId);
          if (!prev) {
            this.sql.exec(
              `INSERT OR IGNORE INTO room_members(actor_id, actor_type, owner_user_id, role, visible_from_seq, read_seq, pinned, muted, joined_at, member_epoch)
               VALUES(?, 'user', NULL, 'member', 0, 0, 0, 0, ?, ?)`,
              actorId, now, epoch
            );
            changed = true;
          } else if ((prev.member_epoch ?? 0) < epoch) {
            this.sql.exec("UPDATE room_members SET member_epoch = ? WHERE actor_id = ?", epoch, actorId);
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
      if (stale) return json({ ok: true, stale: true, changed: false });
      if (changed) {
        await this.scheduleNextAlarm();
        await this.flushHub();
      }
      if (removedActors.length && this.activeMeetingRow()) {
        const access = accessForEpochs ?? await this.verifyOrgMember(this.orgId, "").catch(() => ({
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
      const sessionId = typeof b.sessionId === "string" && b.sessionId.trim() ? b.sessionId.trim() : "";
      const evictIfUnbound = b.evictIfUnbound !== false;
      const active = this.activeMeetingRow();
      if (!rawUid || !active) return json({ ok: true });
      const targetActor = userActor(rawUid);
      const access = await this.verifyOrgMember(this.orgId, "").catch(() => ({
        active: false, role: null, rosterVersion: "0", members: {},
      }));
      // R5-P1-01：把 expectedSessionId / evictIfUnbound 传入 evictActorFromActiveMeeting 的原子事务内复核，
      // 避免 await verifyOrgMember 期间新终端接管后被旧会话撤权误踢
      const evicted = await this.evictActorFromActiveMeeting(targetActor, access.members, undefined, {
        meetingId: active.id,
        ...(sessionId ? { expectedSessionId: sessionId, evictIfUnbound } : {}),
      });
      return json({ ok: true, ...(evicted ? {} : { skipped: true }) });
    }

    if (path === "/internal/revoke-member") {
      if (!this.initialized) return json({ ok: true });
      const rawUid = String(b.userId ?? "");
      if (!rawUid) return json({ ok: true });
      const rawRevokedEpoch = typeof b.revokedEpoch === "number" && Number.isFinite(b.revokedEpoch) && b.revokedEpoch > 0
        ? Math.floor(b.revokedEpoch)
        : null;
      const access = await this.verifyOrgMember(this.orgId, rawUid);
      const curEpoch = access.memberEpoch ?? access.members[rawUid]?.memberEpoch ?? (access.active ? 1 : 0);
      // R5-P0-03：按组织任期（revokedEpoch）精确清理旧任期权限；即使成员已被恢复为新任期（curEpoch > revokedEpoch），
      // 仍必须清理旧任期的私密群授权、旧助理任务与旧 RTC 连接，同时保留恢复后新任期重新授予的权限。
      const effectiveRevokedEpoch = rawRevokedEpoch !== null
        ? rawRevokedEpoch
        : (access.active ? Math.max(0, curEpoch - 1) : Number.MAX_SAFE_INTEGER);
      if (effectiveRevokedEpoch <= 0) {
        return json({ ok: true, skipped: true, restored: true });
      }
      const actorId = userActor(rawUid);
      const assistantId = userAssistantActor(rawUid);
      // 仅中止任期 <= effectiveRevokedEpoch 的个人对外助理及该成员触发的任务（D11 / R5-P0-03）
      this.abortBotRuns(assistantId, { maxMemberEpoch: effectiveRevokedEpoch, triggerUserId: rawUid });
      const removedActors: string[] = [];
      if (this.kind !== "dm") {
        this.ctx.storage.transactionSync(() => {
          const userRow = this.getMember(actorId);
          if (userRow && (userRow.member_epoch ?? 0) <= effectiveRevokedEpoch) {
            this.sql.exec("DELETE FROM room_members WHERE actor_id = ? AND COALESCE(member_epoch, 0) <= ?", actorId, effectiveRevokedEpoch);
            removedActors.push(actorId);
          }
          const uaRow = this.getMember(assistantId);
          if (uaRow && (uaRow.member_epoch ?? 0) <= effectiveRevokedEpoch) {
            this.sql.exec("DELETE FROM room_members WHERE actor_id = ? AND COALESCE(member_epoch, 0) <= ?", assistantId, effectiveRevokedEpoch);
            removedActors.push(assistantId);
          }
          if (removedActors.length) {
            this.enqueueHub({ kind: "members_updated", snapshot: this.hubSnapshot(), removedActors });
          }
        });
        if (removedActors.length) await this.flushHub();
      }
      // 无论私聊还是群聊，仅踢出任期 <= effectiveRevokedEpoch 的旧任期 RTC 参会连接
      if (this.activeMeetingRow()) {
        await this.evictActorFromActiveMeeting(actorId, access.members, undefined, {
          maxMemberEpoch: effectiveRevokedEpoch,
        });
      }
      return json({ ok: true, removedActors });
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
      if (!this.initialized) return json({ ok: true, skipped: true, reason: "uninitialized" });
      if (this.meta("archived_at")) return json({ ok: true, skipped: true, reason: "archived" });
      const ownerUserId = String(b.ownerUserId ?? "").trim();
      const ownerName = String(b.ownerName ?? ownerUserId).trim() || ownerUserId;
      const fromUserId = String(b.fromUserId ?? "").trim();
      const action = b.action === "approve" ? "approve" : "reject";
      const kind = b.kind === "message" ? "message" : "todo";
      const title = String(b.title ?? "").trim().slice(0, 160);
      const sourceMsgId = typeof b.sourceMsgId === "string" ? b.sourceMsgId.trim() : "";
      const sourceRunId = typeof b.sourceRunId === "string" ? b.sourceRunId.trim() : "";
      const expectedBotActorId = typeof b.botActorId === "string" ? b.botActorId.trim() : "";
      if (!ownerUserId || !title) return json({ ok: true, skipped: true, reason: "invalid_payload" });
      const senderId = userAssistantActor(ownerUserId);
      // R4-P0-02：强制要求完整来源身份（sourceMsgId / sourceRunId / botActorId / fromUserId / audience），
      // 任何历史旧记录缺失身份或受众一律 fail-closed 跳过发卡，仅保留个人审批结果
      if (!sourceMsgId || !sourceRunId || !expectedBotActorId || !fromUserId || !Array.isArray(b.audience) || b.audience.length === 0) {
        return json({ ok: true, skipped: true, reason: "missing_scope" });
      }
      if (expectedBotActorId !== senderId) {
        return json({ ok: true, skipped: true, reason: "assistant_mismatch" });
      }
      const allowedAudience = new Set(b.audience.map(String).filter(Boolean));
      if (allowedAudience.size === 0) {
        return json({ ok: true, skipped: true, reason: "missing_scope" });
      }
      const expectedTriggerSender = userActor(fromUserId);
      const checkLocalScope = (): { ok: true } | { ok: false; reason: string } => {
        if (this.meta("archived_at")) return { ok: false, reason: "archived" };
        if (!this.getMember(senderId)) return { ok: false, reason: "assistant_not_in_room" };
        // R4-P0-02：核实执行该请求的 bot run 确实由该助理针对该 trigger_msg_id 与 trigger_user_id 运行
        const runRow = this.sql.exec<{ id: string; trigger_msg_id: string; trigger_user_id: string; bot_actor_id: string }>(
          "SELECT id, trigger_msg_id, trigger_user_id, bot_actor_id FROM room_bot_runs WHERE id = ?",
          sourceRunId,
        ).toArray()[0];
        if (
          !runRow
          || runRow.bot_actor_id !== senderId
          || runRow.trigger_msg_id !== sourceMsgId
          || runRow.trigger_user_id !== fromUserId
        ) {
          return { ok: false, reason: "run_provenance_mismatch" };
        }
        // R4-P0-02：核实触发消息存在、未被撤回且确实由请求人发送
        const sourceMsg = this.sql.exec<{ id: string; seq: number; sender_id: string; recalled_at: number | null }>(
          "SELECT id, seq, sender_id, recalled_at FROM room_messages WHERE id = ?",
          sourceMsgId,
        ).toArray()[0];
        if (!sourceMsg || sourceMsg.recalled_at !== null || sourceMsg.sender_id !== expectedTriggerSender) {
          return { ok: false, reason: "source_missing_or_recalled" };
        }
        // R4-P0-02：不仅核验当前全体人类成员都在原受众集合中，且每人的 visible_from_seq 必须 <= sourceMsg.seq（防退出后以隐藏历史方式重入）
        for (const m of this.allMembers()) {
          if (m.actor_type !== "user") continue;
          const uid = actorUserId(m.actor_id);
          if (!uid || !allowedAudience.has(uid) || m.visible_from_seq > sourceMsg.seq) {
            return { ok: false, reason: "audience_or_visibility_changed" };
          }
        }
        return { ok: true };
      };
      const preScope = checkLocalScope();
      if (!preScope.ok) {
        return json({ ok: true, skipped: true, reason: preScope.reason });
      }
      let access: OrgAccessResult;
      try {
        access = await this.verifyOrgMember(this.orgId, ownerUserId);
      } catch (e) {
        console.error("[im-room] inbox-receipt org access lookup failed, skipping card", e);
        return json({ ok: true, skipped: true, reason: "org_unavailable" });
      }
      if (!access.active) {
        return json({ ok: true, skipped: true, reason: "owner_inactive" });
      }
      if (!access.memberAssistants?.[ownerUserId]?.enabled) {
        return json({ ok: true, skipped: true, reason: "assistant_disabled" });
      }
      const content = action === "approve"
        ? `✅ ${ownerName} 已确认${kind === "todo" ? "并将待办写入个人日程" : "收到转达留言"}：**${title}**`
        : `ℹ️ ${ownerName} 已婉拒${kind === "todo" ? "待办请求" : "转达请求"}：${title}`;
      const msgId = randomId("m-", 16);
      let skippedReason: string | null = null;
      this.ctx.storage.transactionSync(() => {
        const postScope = checkLocalScope();
        if (!postScope.ok) {
          skippedReason = postScope.reason;
          return;
        }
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
      if (skippedReason) return json({ ok: true, skipped: true, reason: skippedReason });
      await this.flushHub();
      return json({ ok: true });
    }

    if (path === "/internal/admin-archive") {
      if (!this.initialized) return fail("会话不存在", 404);
      if (this.kind === "dm") return fail("不可归档私聊会话", 403);
      const actor = String(b.actor ?? "").trim();
      if (!actor) return fail("缺少操作者信息", 403);
      // P0-04：Room 作为权威端复核操作者组织管理员权限；私密群组即使 Hub 投影滞后也必须校验操作者仍在 Room 成员表中
      const access = await this.verifyOrgMember(this.orgId, actor);
      if (!access.active || !isAdmin(access.role as "owner" | "admin" | "member" | null)) {
        return fail("需要组织管理员权限", 403);
      }
      if (this.kind === "group" && !this.getMember(userActor(actor))) {
        return fail("私密群组仅允许群内成员归档", 403);
      }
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
      await this.scheduleNextAlarm();
      await this.flushHub();
      const active = this.activeMeetingRow();
      if (active) {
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
      const participantSid = typeof b.participantSid === "string" && b.participantSid.trim() ? b.participantSid.trim().slice(0, 120) : null;
      const eventTs = typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : now;
      // NEW-P1-04：去重区分 processing / completed；仅业务迁移成功后标记 completed，临时错误释放占位返回 503 允许重投
      if (eventId) {
        const dedupState = this.ctx.storage.transactionSync<"acquired" | "completed" | "in_flight">(() => {
          const existing = this.sql.exec<{ status: string; updated_at: number; created_at: number }>(
            "SELECT status, updated_at, created_at FROM room_webhook_events WHERE event_id = ?",
            eventId,
          ).toArray()[0];
          if (!existing) {
            this.sql.exec(
              "INSERT INTO room_webhook_events(event_id, status, created_at, updated_at) VALUES(?, 'processing', ?, ?)",
              eventId, now, now,
            );
            return "acquired";
          }
          if (existing.status === "completed") return "completed";
          if (Math.max(existing.updated_at || 0, existing.created_at || 0) > now - 30_000) return "in_flight";
          // 超时未完成的旧 processing 占位，允许接管重试
          this.sql.exec(
            "UPDATE room_webhook_events SET status = 'processing', updated_at = ? WHERE event_id = ? AND status != 'completed'",
            now, eventId,
          );
          return "acquired";
        });
        if (dedupState === "completed") return json({ ok: true, deduplicated: true });
        if (dedupState === "in_flight") return fail("事件处理中，请稍后重试", 503);
      }
      const markCompleted = () => {
        if (!eventId) return;
        this.sql.exec(
          "UPDATE room_webhook_events SET status = 'completed', updated_at = ? WHERE event_id = ?",
          Date.now(), eventId,
        );
      };
      const releaseClaim = () => {
        if (!eventId) return;
        this.sql.exec("DELETE FROM room_webhook_events WHERE event_id = ? AND status = 'processing'", eventId);
      };

      try {
        const toSecFloorMs = (ms: number) => Math.floor(ms / 1000) * 1000;
        const parseSeenLeftSids = (raw?: string | null): string[] => {
          if (!raw) return [];
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
          } catch {
            return [];
          }
        };
        const appendSeenLeftSid = (raw: string | null | undefined, sid: string | null): string => {
          const list = parseSeenLeftSids(raw);
          if (sid && !list.includes(sid)) list.push(sid);
          return JSON.stringify(list.slice(-16));
        };

        const rawIdentity = identity;
        const actorId = rawIdentity ? actorIdFromRtcIdentity(rawIdentity) : "";
        const meeting = meetingId ? this.meetingById(meetingId) : this.activeMeetingRow();
        if (!meeting) {
          markCompleted();
          return json({ ok: true });
        }
        // P1-10：已结束/未接/拒接会议若收到延迟到达的 participant_joined（持残留 Token 重连），立即向 LiveKit 移出并关闭房间
        if (meeting.status !== "ringing" && meeting.status !== "active") {
          if (event === "participant_joined" && rawIdentity) {
            const roomName = this.roomNameFor(meeting.id);
            let evictedRemote = false;
            let deletedRemote = false;
            try {
              const cfg = await this.rtcConfig();
              if (cfg) {
                const adapter = createRtcAdapter(cfg);
                await adapter.removeParticipant(roomName, rawIdentity);
                evictedRemote = true;
                try {
                  await adapter.deleteRoom(roomName);
                  deletedRemote = true;
                } catch {
                  deletedRemote = false;
                }
              } else {
                console.warn("[im-room] rtc-webhook ended-meeting eviction: RTC config unavailable", meeting.id, rawIdentity);
              }
            } catch (e) {
              console.error("[im-room] rtc-webhook ended-meeting eviction failed", e);
            }
            if (!evictedRemote) {
              this.queueRtcCleanup("remove_participant", roomName, rawIdentity, meeting.id, null);
            }
            if (!deletedRemote) {
              this.queueRtcCleanup("delete_room", roomName, null, meeting.id, null);
            }
            await this.scheduleNextAlarm();
            markCompleted();
            return json({ ok: true, evicted: true, endedMeeting: true });
          }
          markCompleted();
          return json({ ok: true });
        }
        // NEW-P1-04：绝不把组织鉴权 RPC 失败吞成空名单导致误踢合法成员——直接抛错释放占位返回 503 等待重投
        const access: OrgAccessResult = await this.verifyOrgMember(this.orgId, "");
        if (event === "room_finished") {
          const dur = meeting.started_at ? ` · 时长 ${formatDurationText(now - meeting.started_at)}` : "";
          await this.finishMeeting(meeting, "ended", meeting.started_by, `通话已结束${dur}`, access.members, false);
          markCompleted();
          return json({ ok: true });
        }
        if (event === "participant_joined" && rawIdentity) {
          // P1-10 / R4-P0-03：已被踢出、不在房间/组织、或使用已被替换的旧连接代次 Token 重连，立即通知 LiveKit 移出
          const existingPart = this.meetingParticipants(meeting.id).find((p) => p.actor_id === actorId);
          const uid = actorUserId(actorId);
          const orgActive = uid ? access.members[uid]?.status === "active" : false;
          const staleGeneration = !!(existingPart?.rtc_identity && rawIdentity !== existingPart.rtc_identity);
          const revokedGen = !!(existingPart && (existingPart.revoked_join_gen ?? 0) > 0 && (existingPart.join_gen ?? 0) <= (existingPart.revoked_join_gen ?? 0));
          if (existingPart?.state === "kicked" || !this.getMember(actorId) || !orgActive || staleGeneration || revokedGen) {
            const roomName = this.roomNameFor(meeting.id);
            let evictedRemote = false;
            try {
              const cfg = await this.rtcConfig();
              if (cfg) {
                await createRtcAdapter(cfg).removeParticipant(roomName, rawIdentity);
                evictedRemote = true;
              } else {
                console.warn("[im-room] rtc-webhook kick eviction: RTC config unavailable", meeting.id, rawIdentity);
              }
            } catch {
              evictedRemote = false;
            }
            if (!evictedRemote) {
              this.queueRtcCleanup("remove_participant", roomName, rawIdentity, meeting.id, null);
            }
            await this.scheduleNextAlarm();
            markCompleted();
            return json({ ok: true, evicted: true, ...(staleGeneration ? { staleConnection: true } : {}) });
          }
          // R3-P1-04 / R5-P1-02：若旧连接的 participant_joined 晚于新连接或晚于该 SID 的 left 到达，严禁覆写较新的 connection_sid
          let supersededSidToArchive: string | null = null;
          const preArbSnap = existingPart ? {
            joinGen: existingPart.join_gen ?? 0,
            rtcIdentity: existingPart.rtc_identity ?? null,
            connectionSid: existingPart.connection_sid ?? null,
            lastEventTs: existingPart.last_event_ts ?? 0,
            state: existingPart.state,
          } : null;
          let performedRemoteArbitration = false;
          if (existingPart) {
            const seenLeft = parseSeenLeftSids(existingPart.seen_left_sids);
            if (participantSid && seenLeft.includes(participantSid)) {
              markCompleted();
              return json({ ok: true, stale: true });
            }
            const latestBoundary = toSecFloorMs(Math.max(
              existingPart.last_event_ts ?? 0,
              existingPart.joined_at ?? 0,
              existingPart.left_at ?? 0,
            ));
            if (eventTs < latestBoundary) {
              markCompleted();
              return json({ ok: true, stale: true });
            }
            // R3-P1-04：同秒内出现不同 SID 的 participant_joined 时，向 LiveKit 查询当前在线实例 SID 裁决谁是有效连接
            if (
              existingPart.state === "joined"
              && participantSid
              && existingPart.connection_sid
              && participantSid !== existingPart.connection_sid
              && eventTs === latestBoundary
            ) {
              performedRemoteArbitration = true;
              const cfg = await this.rtcConfig();
              if (!cfg) throw new Error("RTC config unavailable for same-second SID arbitration");
              const remote = await createRtcAdapter(cfg).getParticipant(this.roomNameFor(meeting.id), rawIdentity);
              if (!remote || remote.sid !== participantSid) {
                this.sql.exec(
                  `UPDATE room_meeting_participants
                   SET seen_left_sids = ?
                   WHERE meeting_id = ? AND actor_id = ? AND COALESCE(join_gen, 0) = ?`,
                  appendSeenLeftSid(existingPart.seen_left_sids, participantSid), meeting.id, actorId, existingPart.join_gen ?? 0,
                );
                markCompleted();
                return json({ ok: true, stale: true });
              }
              // LiveKit 确认新到达的 participantSid 为当前活跃实例，归档旧 connection_sid
              supersededSidToArchive = existingPart.connection_sid;
            }
          }
          let updated = false;
          this.ctx.storage.transactionSync(() => {
            const cur = this.meetingById(meeting.id);
            if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
            const curPart = this.meetingParticipants(cur.id).find((p) => p.actor_id === actorId);
            if (curPart?.state === "kicked") return;
            // R5-P1-02 / R6-P2-05：在事务内复核连接代次、已撤销代次、RTC identity、SID 与事件水位
            if (curPart) {
              if ((curPart.revoked_join_gen ?? 0) > 0 && (curPart.join_gen ?? 0) <= (curPart.revoked_join_gen ?? 0)) return;
              if (curPart.rtc_identity && rawIdentity !== curPart.rtc_identity) return;
              const curSeenLeft = parseSeenLeftSids(curPart.seen_left_sids);
              if (participantSid && curSeenLeft.includes(participantSid)) return;
              const curBoundary = toSecFloorMs(Math.max(
                curPart.last_event_ts ?? 0,
                curPart.joined_at ?? 0,
                curPart.left_at ?? 0,
              ));
              if (eventTs < curBoundary) return;
              if (performedRemoteArbitration && preArbSnap) {
                if (
                  (curPart.join_gen ?? 0) !== preArbSnap.joinGen
                  || (curPart.rtc_identity ?? null) !== preArbSnap.rtcIdentity
                  || (curPart.connection_sid ?? null) !== preArbSnap.connectionSid
                  || (curPart.last_event_ts ?? 0) !== preArbSnap.lastEventTs
                  || curPart.state !== "joined"
                ) {
                  return;
                }
              }
            }
            const effectiveJoinTs = Math.max(eventTs, curPart?.joined_at ?? 0);
            const nextSeenLeft = supersededSidToArchive
              ? appendSeenLeftSid(curPart?.seen_left_sids, supersededSidToArchive)
              : (curPart?.seen_left_sids ?? null);
            this.sql.exec(
              `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen, connection_sid, last_event_ts, seen_left_sids, rtc_identity)
               VALUES(?, ?, 'joined', ?, NULL, ?, ?, ?, ?, ?)
               ON CONFLICT(meeting_id, actor_id) DO UPDATE SET
                 state = CASE WHEN state = 'kicked' THEN 'kicked' ELSE 'joined' END,
                 joined_at = CASE WHEN state = 'kicked' THEN joined_at ELSE MAX(COALESCE(joined_at, 0), excluded.joined_at) END,
                 left_at = CASE WHEN state = 'kicked' THEN left_at ELSE NULL END,
                 last_seen = MAX(COALESCE(last_seen, 0), excluded.last_seen),
                 connection_sid = CASE WHEN state = 'kicked' THEN connection_sid ELSE COALESCE(excluded.connection_sid, connection_sid) END,
                 last_event_ts = MAX(COALESCE(last_event_ts, 0), excluded.last_event_ts),
                 seen_left_sids = COALESCE(excluded.seen_left_sids, seen_left_sids),
                 rtc_identity = COALESCE(rtc_identity, excluded.rtc_identity)`,
              cur.id, actorId, effectiveJoinTs, Math.max(now, eventTs), participantSid, eventTs, nextSeenLeft, rawIdentity,
            );
            updated = true;
          });
          if (updated) {
            const refreshed = this.meetingById(meeting.id);
            if (refreshed) {
              this.enqueueHub({ kind: "meeting_updated", meeting: this.serializeMeeting(refreshed, access.members), snapshot: this.hubSnapshot() });
              await this.scheduleNextAlarm();
              await this.flushHub();
            }
          }
          markCompleted();
          return json({ ok: true });
        }
        if (event === "participant_left" && rawIdentity) {
          const existingPart = this.meetingParticipants(meeting.id).find((p) => p.actor_id === actorId);
          // R4-P0-03：若已切换到更新的连接代次，忽略旧连接代次的离开事件，避免误把新连接标成已离会
          if (existingPart?.rtc_identity && rawIdentity !== existingPart.rtc_identity) {
            markCompleted();
            return json({ ok: true, stale: true, staleConnection: true });
          }
          // CI-02 / R3-P1-04：
          // 1) 若双方均有 SID 且不一致，说明已重连新实例，记录旧 SID 到 seen_left_sids 后丢弃旧 left
          // 2) LiveKit Webhook createdAt 为秒级精度，与本地毫秒级 joined_at 比较时按秒截断对齐，避免同秒合法离开被误判 stale
          if (existingPart && existingPart.state === "joined") {
            if (participantSid && existingPart.connection_sid && existingPart.connection_sid !== participantSid) {
              this.sql.exec(
                "UPDATE room_meeting_participants SET seen_left_sids = ? WHERE meeting_id = ? AND actor_id = ?",
                appendSeenLeftSid(existingPart.seen_left_sids, participantSid), meeting.id, actorId,
              );
              markCompleted();
              return json({ ok: true, stale: true });
            }
            const activeBoundary = participantSid && existingPart.connection_sid === participantSid
              ? toSecFloorMs(existingPart.last_event_ts ?? 0)
              : toSecFloorMs(Math.max(existingPart.joined_at ?? 0, existingPart.last_event_ts ?? 0));
            if (eventTs < activeBoundary) {
              if (participantSid) {
                this.sql.exec(
                  "UPDATE room_meeting_participants SET seen_left_sids = ? WHERE meeting_id = ? AND actor_id = ?",
                  appendSeenLeftSid(existingPart.seen_left_sids, participantSid), meeting.id, actorId,
                );
              }
              markCompleted();
              return json({ ok: true, stale: true });
            }
          }
          let clearedSharer = false;
          let clearedShareVersion = 0;
          let clearedShareIdentity: string = rawIdentity;
          this.ctx.storage.transactionSync(() => {
            const cur = this.meetingById(meeting.id);
            if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
            const curPart = this.meetingParticipants(cur.id).find((p) => p.actor_id === actorId);
            const nextSeenLeft = appendSeenLeftSid(curPart?.seen_left_sids, participantSid);
            this.sql.exec(
              `UPDATE room_meeting_participants
               SET state = 'left', left_at = ?, last_event_ts = MAX(COALESCE(last_event_ts, 0), ?), seen_left_sids = ?
               WHERE meeting_id = ? AND actor_id = ? AND state = 'joined'`,
              Math.max(now, eventTs), eventTs, nextSeenLeft, cur.id, actorId,
            );
            if (cur.screen_sharer_id === actorId) {
              clearedShareVersion = (cur.screen_share_version ?? 0) + 1;
              clearedShareIdentity = cur.screen_sharer_rtc_identity || curPart?.rtc_identity || rawIdentity;
              this.sql.exec(
                "UPDATE room_meetings SET screen_sharer_id = NULL, screen_sharer_rtc_identity = NULL, screen_share_revoking_id = ?, screen_share_revoking_identity = ?, screen_share_version = ? WHERE id = ?",
                actorId, clearedShareIdentity, clearedShareVersion, cur.id,
              );
              clearedSharer = true;
            }
          });
          if (clearedSharer) {
            await this.revokeRemoteScreenShare(meeting.id, actorId, clearedShareVersion, clearedShareIdentity);
            await this.scheduleNextAlarm();
          }
          const refreshed = this.meetingById(meeting.id);
          const stillJoined = this.meetingParticipants(meeting.id).filter((p) => p.state === "joined");
          if (refreshed && stillJoined.length === 0) {
            const dur = refreshed.started_at ? ` · 时长 ${formatDurationText(now - refreshed.started_at)}` : "";
            await this.finishMeeting(refreshed, "ended", refreshed.started_by, `通话已结束${dur}`, access.members, false);
          } else if (refreshed) {
            this.enqueueHub({ kind: "meeting_updated", meeting: this.serializeMeeting(refreshed, access.members), snapshot: this.hubSnapshot() });
            await this.scheduleNextAlarm();
            await this.flushHub();
          }
          markCompleted();
          return json({ ok: true });
        }
        markCompleted();
        return json({ ok: true });
      } catch (e) {
        releaseClaim();
        console.error("[im-room] rtc-webhook transient failure", e);
        return fail("会议状态同步暂不可用，请重试", 503);
      }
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
    // R5-P0-03：若成员曾被移出组织后恢复进入新任期（memberEpoch 递增），在未重新受邀加入前立即拒绝旧任期的私密群/部门群访问
    const callerOrgEpoch = access.memberEpoch ?? access.members[caller.userId]?.memberEpoch ?? 1;
    if (this.kind !== "dm" && (me.member_epoch ?? 0) > 0 && callerOrgEpoch > (me.member_epoch ?? 0)) {
      return fail("你在该群组的成员授权已失效，请联系管理员重新邀请", 403);
    }

    // 路径规范：/api/o/<orgId>/im/channels/<chId>/<rest...>
    const match = /^\/api\/o\/[^/]+\/im\/channels\/[^/]+(.*)$/.exec(url.pathname);
    const sub = match ? match[1] : "";
    const seg = sub.split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;

    // Recheck on writes, including rooms opened before a policy change or a revocation.
    // Reading history, recalling a message, declining and hanging up remain available.
    const rules=access.communication;
    const peers=()=>this.allMembers().filter(row=>row.actor_id!==meActor);
    if (this.kind==="dm" && m!=="GET" && (seg[0]==="files" ||
        (seg[0]==="messages" && seg[2]!=="recall")) &&
        peers().some(row=>!mayContact(rules,caller.userId,row.actor_id,"directMessages")))
      return fail("组织限制此联系，请在通讯录查看授权",403);
    const mayCall=(policy:Communication|undefined)=>!!policy && policy.policy.calls!=="off" &&
      (this.kind!=="dm" || peers().every(row=>isBotActor(row.actor_id) ||
          mayContact(policy,caller.userId,row.actor_id,"calls")));
    if (seg[0]==="meetings" && m==="POST" && (seg.length===1 ||
        (seg.length===3 && ["join","answer-ticket"].includes(seg[2])))) {
      if (!rules || rules.policy.calls==="off") return fail("组织已禁用音视频通话",403);
      // A group huddle is opt-in and never rings other members. Direct calls need a bilateral grant.
      if (!mayCall(rules))
        return fail("组织限制此联系，请在通讯录查看授权",403);
    }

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
        lastMutationSeq: this.lastMutationSeq(),
        visibleFromSeq: me.visible_from_seq,
        membershipJoinedAt: me.joined_at,
        memberEpoch: me.member_epoch ?? 0,
        activeMeeting: active ? this.serializeMeeting(active, access.members) : null,
        activeBotRun: this.activeBotRunSummary(access),
      });
    }

    // GET /messages?sinceSeq=&beforeSeq=&limit=&mutatedAfterSeq=&mutationLimit=&mutatedSince=
    if (seg.length === 1 && seg[0] === "messages" && m === "GET") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
      const sinceParam = url.searchParams.get("sinceSeq");
      const beforeParam = url.searchParams.get("beforeSeq");
      const mutatedAfterParam = url.searchParams.get("mutatedAfterSeq");
      const mutatedSinceParam = url.searchParams.get("mutatedSince");
      const mutLimit = Math.min(100, Math.max(1, Number(url.searchParams.get("mutationLimit") || 100)));
      const hasSince = sinceParam !== null && sinceParam !== "";
      const hasBefore = beforeParam !== null && beforeParam !== "";
      const hasMutAfter = mutatedAfterParam !== null && mutatedAfterParam !== "";
      const mutatedSince = mutatedSinceParam !== null && mutatedSinceParam !== ""
        ? Number(mutatedSinceParam) || 0
        : 0;
      let rows: MessageRow[] = [];
      let hasMore = false;
      let mutatedRows: MessageRow[] = [];
      let hasMoreMutations = false;

      if (hasSince) {
        const since = Math.max(Number(sinceParam) || 0, me.visible_from_seq - 1);
        rows = this.sql.exec<MessageRow>(
          "SELECT * FROM room_messages WHERE seq > ? AND seq >= ? ORDER BY seq ASC LIMIT ?",
          since, me.visible_from_seq, limit + 1
        ).toArray();
        hasMore = rows.length > limit;
        if (hasMore) rows = rows.slice(0, limit);
        // 兼容旧版 mutatedSince 参数（R4-P1-02 补充：保留原 200 条上限以兼容滚动升级期间旧页面）
        if (!hasMutAfter && mutatedSince > 0 && since > 0) {
          mutatedRows = this.sql.exec<MessageRow>(
            `SELECT * FROM room_messages
             WHERE seq <= ? AND seq >= ? AND COALESCE(mutated_at, edited_at, recalled_at, 0) > ?
             ORDER BY seq ASC LIMIT 200`,
            since, me.visible_from_seq, mutatedSince,
          ).toArray();
        }
      } else if (hasBefore) {
        const before = Number(beforeParam) || 0;
        rows = this.sql.exec<MessageRow>(
          "SELECT * FROM room_messages WHERE seq < ? AND seq >= ? ORDER BY seq DESC LIMIT ?",
          before, me.visible_from_seq, limit + 1
        ).toArray();
        hasMore = rows.length > limit;
        rows = (hasMore ? rows.slice(0, limit) : rows).reverse();
      } else if (!hasMutAfter) {
        rows = this.sql.exec<MessageRow>(
          "SELECT * FROM room_messages WHERE seq >= ? ORDER BY seq DESC LIMIT ?",
          me.visible_from_seq, limit + 1
        ).toArray();
        hasMore = rows.length > limit;
        rows = (hasMore ? rows.slice(0, limit) : rows).reverse();
      }

      // R3-P1-02：独立按服务端单调 mutation_seq 分页拉取编辑/撤回/表情回应变更，不依赖客户端时钟且支持任意条数完整翻页
      if (hasMutAfter) {
        const afterMut = Math.max(0, Number(mutatedAfterParam) || 0);
        const mRows = this.sql.exec<MessageRow>(
          `SELECT * FROM room_messages
           WHERE seq >= ? AND mutation_seq > ?
           ORDER BY mutation_seq ASC LIMIT ?`,
          me.visible_from_seq, afterMut, mutLimit + 1,
        ).toArray();
        hasMoreMutations = mRows.length > mutLimit;
        mutatedRows = hasMoreMutations ? mRows.slice(0, mutLimit) : mRows;
      }

      return json({
        messages: this.hydrateMessages(rows, me.visible_from_seq, access),
        ...(mutatedRows.length ? { mutatedMessages: this.hydrateMessages(mutatedRows, me.visible_from_seq, access) } : {}),
        hasMore,
        hasMoreMutations,
        lastSeq: this.lastSeq(),
        lastMutationSeq: this.lastMutationSeq(),
        serverNow: Date.now(),
      });
    }

    // POST /messages（P1-02 / R4-P1-03：按发送者 + clientMsgId + 带版本完整载荷哈希[含 mentions]幂等去重；兼容升级前 v1 哈希）
    if (seg.length === 1 && seg[0] === "messages" && m === "POST") {
      if (this.meta("archived_at")) return fail("该会话已归档，无法发送消息", 403);
      const b = await req.json<any>().catch(() => ({}));
      const clientMsgId = typeof b.clientMsgId === "string" && b.clientMsgId.trim()
        ? b.clientMsgId.trim().slice(0, 128)
        : null;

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

      const rawAttIds: string[] = Array.isArray(b.attachmentIds)
        ? [...new Set<string>(b.attachmentIds.map((x: unknown) => String(x)).filter(Boolean))]
        : [];
      if (rawAttIds.length > IM_MAX_ATTACHMENTS) {
        return fail(`单条消息最多附加 ${IM_MAX_ATTACHMENTS} 个文件`, 400);
      }
      const attIds: string[] = rawAttIds;
      const rawReplyToId = typeof b.replyToId === "string" && b.replyToId.trim() ? b.replyToId.trim() : null;

      // R5-P1-03：原始请求指纹独立于当前成员名单（防发送成功丢响应后成员变动导致合法重试误报 409），
      // 业务授权过滤 mentions 仍按当次最新成员名单执行；同时向后兼容历史 v2 / 裸 v2 / v1 指纹
      const rawMentionSet = new Set<string>(
        Array.isArray(b.mentions)
          ? b.mentions.map((x: unknown) => String(x)).filter(Boolean)
          : []
      );
      for (const hit of content.matchAll(/@\[(bot:[^\]\s]+|ua:[^\]\s]+)\]/g)) {
        rawMentionSet.add(hit[1]);
      }
      const rawMentions = [...rawMentionSet].sort();

      const memberIds = new Set(this.allMembers().map(x => x.actor_id));
      const mentions = rawMentions.filter((id: string) => id === "@all" || memberIds.has(id));
      const sortedAtts = [...attIds].sort();

      const shaHex = async (s: string) => {
        const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
        return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
      };
      const payloadHashV3Raw = await shaHex(JSON.stringify({ c: content, r: rawReplyToId ?? "", a: sortedAtts, m: rawMentions }));
      const payloadHash = `v3:${payloadHashV3Raw}`;
      const payloadHashV2Raw = await shaHex(JSON.stringify({ c: content, r: rawReplyToId ?? "", a: sortedAtts, m: mentions }));

      if (clientMsgId) {
        const dup = this.sql.exec<MessageRow>(
          "SELECT * FROM room_messages WHERE sender_id = ? AND client_msg_id = ?",
          meActor, clientMsgId
        ).toArray()[0];
        if (dup) {
          let payloadMatches = false;
          const storedHash = dup.client_payload_hash;
          const parseDupMentions = () => {
            try {
              return [...new Set<string>((JSON.parse(dup.mentions_json) as unknown[]).map(String).filter(Boolean))].sort();
            } catch {
              return [];
            }
          };
          if (storedHash && storedHash.startsWith("v3:")) {
            payloadMatches = storedHash === payloadHash;
          } else if (storedHash && storedHash.startsWith("v2:")) {
            // 兼容 v2（R6-P2-01）：双向核验，既允许被提及者离群后的原样重试，也拦截新增有效提及复用旧 ID
            if (storedHash === `v2:${payloadHashV2Raw}`) {
              payloadMatches = true;
            } else {
              const dupMentions = parseDupMentions();
              const dupHashAsV2 = `v2:${await shaHex(JSON.stringify({ c: content, r: rawReplyToId ?? "", a: sortedAtts, m: dupMentions }))}`;
              if (storedHash === dupHashAsV2 && dupMentions.every((m) => rawMentionSet.has(m)) && mentions.every((m) => dupMentions.includes(m))) {
                payloadMatches = true;
              }
            }
          } else if (storedHash) {
            // 兼容：可能是未带前缀的 v2 哈希，或是旧版不含 mentions 的 v1 哈希
            if (storedHash === payloadHashV2Raw || storedHash === payloadHashV3Raw) {
              payloadMatches = true;
            } else {
              const dupMentions = parseDupMentions();
              const dupHashAsV2Raw = await shaHex(JSON.stringify({ c: content, r: rawReplyToId ?? "", a: sortedAtts, m: dupMentions }));
              if (storedHash === dupHashAsV2Raw && dupMentions.every((m) => rawMentionSet.has(m)) && mentions.every((m) => dupMentions.includes(m))) {
                payloadMatches = true;
              } else {
                const payloadHashV1 = await shaHex(JSON.stringify({ c: content, r: rawReplyToId ?? "", a: sortedAtts }));
                if (storedHash === payloadHashV1) {
                  payloadMatches = dupMentions.every((m) => rawMentionSet.has(m)) && mentions.every((m) => dupMentions.includes(m));
                }
              }
            }
          } else {
            let dupAtts: string[] = [];
            try {
              dupAtts = (JSON.parse(dup.attachments_json) as { id?: string }[])
                .map((x) => String(x?.id ?? ""))
                .filter(Boolean)
                .sort();
            } catch {}
            const dupMentions = parseDupMentions();
            const legacyHash = await shaHex(JSON.stringify({
              c: dup.content,
              r: dup.reply_to_id ?? "",
              a: dupAtts,
              m: dupMentions,
            }));
            payloadMatches = legacyHash === payloadHashV2Raw || (
              dup.content === content
              && (dup.reply_to_id ?? "") === (rawReplyToId ?? "")
              && JSON.stringify(dupAtts) === JSON.stringify(sortedAtts)
              && dupMentions.every((m) => rawMentionSet.has(m))
            );
          }
          if (!payloadMatches) {
            return fail("clientMsgId 已被其他消息内容使用，请重新生成发送标识", 409);
          }
          return json({ message: this.hydrateMessages([dup], me.visible_from_seq, access)[0], deduplicated: true });
        }
      }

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
      if (rawReplyToId) {
        const target = this.sql.exec<{ id: string; seq: number }>(
          "SELECT id, seq FROM room_messages WHERE id = ?", rawReplyToId
        ).toArray()[0];
        if (target && target.seq >= me.visible_from_seq) {
          replyToId = target.id;
          replyToSeq = target.seq;
        }
      }

      const msgKind: ImMessageKind = !content && attachments.length ? "file" : "text";
      const msgId = randomId("m-", 16);
      const now = Date.now();
      const hasClientSyncGap = b.syncGap === true;
      const clientContig = typeof b.clientContiguousSeq === "number" && Number.isFinite(b.clientContiguousSeq) && b.clientContiguousSeq >= 0
        ? Math.floor(b.clientContiguousSeq)
        : null;

      let inserted!: MessageRow;
      let enqueuedBot = false;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT INTO room_messages(id, client_msg_id, client_payload_hash, sender_id, sender_type, reply_to_id, kind, content, mentions_json, attachments_json, bot_hop, created_at)
           VALUES(?, ?, ?, ?, 'user', ?, ?, ?, ?, ?, 0, ?)`,
          msgId, clientMsgId, payloadHash, meActor, replyToId, msgKind, content,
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
        // R11-P2-03：若客户端声明正处于补拉缺口（syncGap=true），或已确认连续水位与新消息之间仍存在未见可见消息，
        // 仅允许将发送人 read_seq 推进到已确认连续水位，严禁越过缺失/未见消息
        let readAdvanceSeq = inserted.seq;
        if (hasClientSyncGap) {
          readAdvanceSeq = clientContig !== null ? Math.min(clientContig, inserted.seq) : 0;
        } else if (clientContig !== null) {
          const unseenBefore = this.sql.exec<{ cnt: number }>(
            "SELECT COUNT(*) AS cnt FROM room_messages WHERE seq > ? AND seq < ? AND seq >= ?",
            clientContig, inserted.seq, me.visible_from_seq,
          ).one().cnt;
          if (unseenBefore > 0) {
            readAdvanceSeq = Math.min(clientContig, inserted.seq);
          }
        }
        if (readAdvanceSeq > 0) {
          this.sql.exec(
            "UPDATE room_members SET read_seq = CASE WHEN read_seq < ? THEN ? ELSE read_seq END WHERE actor_id = ?",
            readAdvanceSeq, readAdvanceSeq, meActor
          );
        }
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
      // P1-05：事务提交后立即落盘 alarm，再执行 flushHub 与 bot 排水，避免重启丢失调度
      await this.scheduleNextAlarm();
      await this.flushHub();
      if (enqueuedBot) {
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
        const mseq = this.nextMutationSeq();
        this.sql.exec(
          "UPDATE room_messages SET content = ?, edited_at = ?, mutated_at = ?, mutation_seq = ? WHERE id = ?",
          content, now, now, mseq, msgId,
        );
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
      await this.scheduleNextAlarm();
      await this.flushHub();
      return json({ message: this.hydrateMessages([updated], me.visible_from_seq, access.members)[0] });
    }

    // POST /messages/:msgId/recall（2 分钟内本人撤回，或群主/群管随时撤回）
    if (seg.length === 3 && seg[0] === "messages" && seg[2] === "recall" && m === "POST") {
      const msgId = seg[1];
      const row = this.sql.exec<MessageRow>("SELECT * FROM room_messages WHERE id = ?", msgId).toArray()[0];
      if (!row || row.seq < me.visible_from_seq) return fail("消息不存在", 404);
      if (row.recalled_at) return json({ ok: true, recalledAt: row.recalled_at, mutationSeq: row.mutation_seq ?? 0 });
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
      let mseq = 0;
      this.ctx.storage.transactionSync(() => {
        mseq = this.nextMutationSeq();
        this.sql.exec(
          "UPDATE room_messages SET recalled_at = ?, recalled_by = ?, mutated_at = ?, mutation_seq = ?, content = '', attachments_json = '[]' WHERE id = ?",
          now, meActor, now, mseq, msgId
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
          mutationSeq: mseq,
        });
      });
      await this.scheduleNextAlarm();
      await this.flushHub();
      return json({ ok: true, recalledAt: now, mutationSeq: mseq });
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
      const now = Date.now();
      let mseq = 0;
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
            msgId, meActor, emoji, now
          );
        }
        mseq = this.nextMutationSeq();
        this.sql.exec("UPDATE room_messages SET mutated_at = ?, mutation_seq = ? WHERE id = ?", now, mseq, msgId);
        const byEmoji = new Map<string, string[]>();
        for (const r of this.sql.exec<{ emoji: string; actor_id: string }>(
          "SELECT emoji, actor_id FROM room_reactions WHERE msg_id = ? ORDER BY created_at ASC", msgId
        ).toArray()) {
          const list = byEmoji.get(r.emoji) ?? [];
          list.push(r.actor_id);
          byEmoji.set(r.emoji, list);
        }
        for (const [e, actors] of byEmoji) reactions.push({ emoji: e, actors });
        this.enqueueHub({ kind: "reaction_updated", msgId, targetSeq: row.seq, reactions, mutationSeq: mseq, snapshot: this.hubSnapshot() });
      });
      await this.scheduleNextAlarm();
      await this.flushHub();
      return json({ reactions, mutationSeq: mseq });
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
      if (changed) {
        await this.scheduleNextAlarm();
        await this.flushHub();
      }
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
        rows = this.sql.exec<MessageRow>(
          `SELECT * FROM room_messages
           WHERE seq >= ? AND recalled_at IS NULL AND instr(lower(content), lower(?)) > 0
           ORDER BY seq DESC LIMIT 50`,
          me.visible_from_seq, q,
        ).toArray();
      }
      return json({ messages: this.hydrateMessages(rows, me.visible_from_seq, access.members) });
    }

    // POST /files（P2-03：multipart 与原始流均在解析前按字节流限额读取，上限 20 MiB；SQLite 登记失败时回收 R2 对象）
    if (seg.length === 1 && seg[0] === "files" && m === "POST") {
      if (this.meta("archived_at")) return fail("该会话已归档", 403);
      let fileName = "file";
      let mime = "application/octet-stream";
      let bytes: ArrayBuffer | Uint8Array;
      const rawCt = req.headers.get("content-type") ?? "";
      const ct = rawCt.toLowerCase();
      if (ct.includes("multipart/form-data")) {
        const maxMultipart = IM_MAX_FILE_BYTES + 256 * 1024;
        const cl = Number(req.headers.get("content-length") ?? "");
        if (Number.isFinite(cl) && cl > maxMultipart) return fail("文件不能超过 20 MB", 413);
        // P2-03：缺少 Content-Length（chunked 上传）时先按流式字节累计限制读取，绝不让 formData() 无界读入内存
        const boundedRaw = await this.readBoundedBytes(req, maxMultipart);
        if (!boundedRaw) return fail("文件不能超过 20 MB", 413);
        const boundedReq = new Request("https://do/upload", {
          method: "POST",
          headers: { "content-type": rawCt },
          body: boundedRaw,
        });
        const form = await boundedReq.formData();
        const f = form.get("file");
        if (!f || typeof f === "string") return fail("缺少上传文件");
        fileName = sanitizeFileName(f.name || "file");
        mime = (f.type || "application/octet-stream").slice(0, 120);
        if (f.size > IM_MAX_FILE_BYTES) return fail("文件不能超过 20 MB", 413);
        bytes = await f.arrayBuffer();
      } else {
        const rawName = req.headers.get("x-file-name");
        fileName = sanitizeFileName(rawName ? decodeURIComponent(rawName) : "file");
        mime = (rawCt || "application/octet-stream").split(";")[0].trim().slice(0, 120);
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
      if ([...userIds.map(userActor),...rawActorIds].some(id=>!mayContact(rules,caller.userId,id,"directMessages")))
        return fail("组织限制此联系，请在通讯录查看授权",403);
      if (this.kind === "dept" && userIds.length > 0) {
        return fail("部门群人类成员随部门自动同步，仅支持邀请助手加入", 400);
      }

      const toAdd: { actorId: string; actorType: ImActorType; ownerUserId: string | null; role: ImMemberRole; label: string; memberEpoch: number }[] = [];
      for (const uid of userIds) {
        if (access.members[uid]?.status !== "active") continue;
        const aid = userActor(uid);
        const curEpoch = access.members[uid]?.memberEpoch ?? 1;
        const existingRow = this.getMember(aid);
        if (existingRow && !((existingRow.member_epoch ?? 0) > 0 && curEpoch > (existingRow.member_epoch ?? 0))) continue;
        toAdd.push({
          actorId: aid,
          actorType: "user",
          ownerUserId: null,
          role: "member",
          label: access.members[uid]?.name || uid,
          memberEpoch: curEpoch,
        });
      }
      for (const aid of rawActorIds) {
        const bid = actorBotId(aid);
        if (bid) {
          if (this.getMember(aid)) continue;
          const bot = access.bots?.[bid];
          if (!bot || !bot.enabled) continue;
          toAdd.push({
            actorId: aid,
            actorType: "org_bot",
            ownerUserId: null,
            role: "bot",
            label: bot.name,
            memberEpoch: 0,
          });
          continue;
        }
        const ownerUid = actorAssistantOwnerId(aid);
        if (ownerUid) {
          const curEpoch = access.members[ownerUid]?.memberEpoch ?? 1;
          const existingRow = this.getMember(aid);
          if (existingRow && !((existingRow.member_epoch ?? 0) > 0 && curEpoch > (existingRow.member_epoch ?? 0))) continue;
          const ma = access.memberAssistants?.[ownerUid];
          if (access.members[ownerUid]?.status !== "active" || !ma || !ma.enabled) continue;
          toAdd.push({
            actorId: aid,
            actorType: "user_assistant",
            ownerUserId: ownerUid,
            role: "bot",
            label: ma.displayName,
            memberEpoch: curEpoch,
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
          const existingRow = this.getMember(item.actorId);
          const isStaleTenure = existingRow && (existingRow.member_epoch ?? 0) > 0 && item.memberEpoch > (existingRow.member_epoch ?? 0);
          if (existingRow && !isStaleTenure) continue;
          if (isStaleTenure) {
            // R6-P2-04：旧任期恢复成员重新受邀时明确重置角色与置顶/免打扰偏好，严禁继承历史管理权限
            this.sql.exec(
              `UPDATE room_members
               SET role = ?, visible_from_seq = ?, read_seq = ?, pinned = 0, muted = 0, joined_at = ?, member_epoch = ?
               WHERE actor_id = ?`,
              item.role,
              item.actorType === "user" ? visibleFrom : 0,
              item.actorType === "user" ? (showHistory ? 0 : nextSeq - 1) : 0,
              now,
              item.memberEpoch,
              item.actorId,
            );
          } else {
            this.sql.exec(
              `INSERT INTO room_members(actor_id, actor_type, owner_user_id, role, visible_from_seq, read_seq, pinned, muted, joined_at, member_epoch)
               VALUES(?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
              item.actorId,
              item.actorType,
              item.ownerUserId,
              item.role,
              item.actorType === "user" ? visibleFrom : 0,
              item.actorType === "user" ? (showHistory ? 0 : nextSeq - 1) : 0,
              now,
              item.memberEpoch,
            );
          }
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
        this.audit(caller.userId, "im.group.archive", this.auditTargetChannel());
        const active = this.activeMeetingRow();
        if (active) await this.finishMeeting(active, "ended", meActor, "群组已归档，通话结束", access.members);
      }
      await this.scheduleNextAlarm();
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

    /** R5-P0-01：统一三条 Token 签发入口的最终代次校验——跨 RPC 等待后必须同时核对 Session、join_gen、rtc_identity 与平台，任一不符返回 409，仅为本次请求生成的身份签发 */
    const issueBoundToken = async (
      adapter: ReturnType<typeof createRtcAdapter>,
      meetingId: string,
      expected: { sessionId: string | null; joinGen: number; rtcIdentity: string; platform: ImClientPlatform },
      status = 200,
    ): Promise<Response> => {
      const recheck = await this.verifyOrgMember(orgId, caller.userId).catch(() => null);
      const curMember = this.getMember(meActor);
      const recheckEpoch = recheck ? (recheck.memberEpoch ?? recheck.members[caller.userId]?.memberEpoch ?? 1) : 0;
      const staleTenure = this.kind !== "dm" && curMember && (curMember.member_epoch ?? 0) > 0 && recheckEpoch > (curMember.member_epoch ?? 0);
      if (!recheck?.active || !curMember || staleTenure || !mayCall(recheck.communication)) {
        return fail("成员资格已变更，无法加入通话", 403);
      }
      const refreshed = this.meetingById(meetingId);
      const curPart = refreshed ? this.meetingParticipants(refreshed.id).find((p) => p.actor_id === meActor) : null;
      if (
        !refreshed
        || (refreshed.status !== "ringing" && refreshed.status !== "active")
        || !curPart
        || curPart.state !== "joined"
        || curPart.session_id !== expected.sessionId
        || (curPart.join_gen ?? 0) !== expected.joinGen
        || curPart.rtc_identity !== expected.rtcIdentity
        || curPart.join_platform !== expected.platform
      ) {
        return fail("通话连接已被新设备接管或状态已变更，请重试", 409);
      }
      const rtc = await adapter.issueToken({
        roomName: this.roomNameFor(refreshed.id),
        identity: expected.rtcIdentity,
        name: this.nameOf(meActor, recheck.members),
        platform: expected.platform as RtcClientPlatform,
        grantScreenShare: false,
        metadata: JSON.stringify({
          channelId: this.channelId,
          meetingId: refreshed.id,
          platform: expected.platform,
          actorId: meActor,
          joinGen: expected.joinGen,
        }),
      });
      return json({ meeting: this.serializeMeeting(refreshed, recheck.members), rtc }, status);
    };

    // POST /meetings（发起 1:1 通话或群组 Huddle；若已有进行中会议则直接加入）
    if (seg.length === 1 && seg[0] === "meetings" && m === "POST") {
      if (this.meta("archived_at")) return fail("该群已归档，无法发起通话", 403);
      if (this.kind === "dm") {
        const peer = this.allMembers().find((x) => x.actor_id !== meActor);
        if (!peer) return fail("不能与自己发起音视频通话", 400);
        if (isBotActor(peer.actor_id)) return fail("不支持与助手发起音视频通话", 400);
      }
      const b = await req.json<any>().catch(() => ({}));
      const platform = detectClientPlatform(req, b.platform);
      const callerSessionId = (req.headers.get("x-session-id") ?? "").trim() || null;
      const cfg = await this.rtcConfig();
      if (!cfg) return fail("还没有设置通话服务，组织管理员可以在「管理 → 模型和服务 → 音视频通话」里设置", 503);

      const now = Date.now();
      let meeting = this.activeMeetingRow();
      const adapter = createRtcAdapter(cfg);

      if (meeting) {
        // 已有会议：在事务内按最新状态幂等加入（P1-10 / R4-P0-03 / R5-P0-01：绑定参会 session、平台和连接代次 rtc_identity）
        let joinErr: { msg: string; status: number } | null = null;
        let nextJoinGen = 1;
        let nextRtcIdentity = "";
        let prevRtcIdentityToEvict: string | null = null;
        let revokedShareIdentity: string | null = null;
        let revokedShareVersion = 0;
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
          nextJoinGen = (existingPart?.join_gen ?? 0) + 1;
          nextRtcIdentity = makeRtcIdentity(meActor, nextJoinGen);
          if (existingPart?.state === "joined" && existingPart.rtc_identity && existingPart.rtc_identity !== nextRtcIdentity) {
            prevRtcIdentityToEvict = existingPart.rtc_identity;
          }
          if (cur.screen_sharer_id === meActor) {
            revokedShareVersion = (cur.screen_share_version ?? 0) + 1;
            revokedShareIdentity = cur.screen_sharer_rtc_identity || existingPart?.rtc_identity || meActor;
            this.sql.exec(
              `UPDATE room_meetings
               SET screen_sharer_id = NULL, screen_sharer_rtc_identity = NULL,
                   screen_share_revoking_id = ?, screen_share_revoking_identity = ?,
                   screen_share_state = 'revoking', screen_share_version = ?
               WHERE id = ?`,
              meActor, revokedShareIdentity, revokedShareVersion, cur.id,
            );
          }
          const isCalleeAccepting = cur.status === "ringing" && cur.started_by !== meActor;
          if (isCalleeAccepting) {
            this.sql.exec("UPDATE room_meetings SET status = 'active', started_at = ? WHERE id = ? AND status = 'ringing'", now, cur.id);
          }
          // R5-P1-02 / R5-P0-03：新连接代次同步重置旧 connection_sid / seen_left_sids 并写入当前 member_epoch
          this.sql.exec(
            `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen, connection_sid, last_event_ts, seen_left_sids, session_id, join_platform, rtc_identity, join_gen, member_epoch)
             VALUES(?, ?, 'joined', ?, NULL, ?, NULL, ?, NULL, ?, ?, ?, ?, ?)
             ON CONFLICT(meeting_id, actor_id) DO UPDATE SET
               state='joined',
               joined_at=MAX(COALESCE(joined_at, 0), excluded.joined_at),
               left_at=NULL,
               last_seen=excluded.last_seen,
               connection_sid=NULL,
               last_event_ts=MAX(COALESCE(last_event_ts, 0), excluded.last_event_ts),
               seen_left_sids=NULL,
               session_id=excluded.session_id,
               join_platform=excluded.join_platform,
               rtc_identity=excluded.rtc_identity,
               join_gen=excluded.join_gen,
               member_epoch=excluded.member_epoch`,
            cur.id, meActor, now, now, now, callerSessionId, platform, nextRtcIdentity, nextJoinGen, callerOrgEpoch,
          );
          const refreshed = this.meetingById(cur.id)!;
          const snap = this.hubSnapshot();
          if (isCalleeAccepting) {
            this.enqueueHub({
              kind: "call_handled",
              meetingId: refreshed.id,
              calleeUserId: caller.userId,
              reason: "accepted",
              ...(callerSessionId ? { handledBySessionId: callerSessionId } : {}),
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
        if (revokedShareIdentity) {
          await this.revokeRemoteScreenShare(meeting.id, meActor, revokedShareVersion, revokedShareIdentity);
        }
        if (prevRtcIdentityToEvict) {
          const roomName = this.roomNameFor(meeting.id);
          await adapter.removeParticipant(roomName, prevRtcIdentityToEvict).catch(() => {
            this.queueRtcCleanup("remove_participant", roomName, prevRtcIdentityToEvict!, meeting!.id, null);
          });
        }
        await this.scheduleNextAlarm();
        await this.flushHub();
        return await issueBoundToken(adapter, meeting.id, {
          sessionId: callerSessionId,
          joinGen: nextJoinGen,
          rtcIdentity: nextRtcIdentity,
          platform,
        });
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
      const startRtcIdentity = makeRtcIdentity(meActor, 1);

      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT INTO room_meetings(id, kind, provider_kind, started_by, status, created_at, started_at)
           VALUES(?, ?, 'livekit', ?, ?, ?, ?)`,
          meetingId, kind, meActor, status, now, isDm ? null : now,
        );
        this.sql.exec(
          `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, last_seen, last_event_ts, session_id, join_platform, rtc_identity, join_gen, member_epoch)
           VALUES(?, ?, 'joined', ?, ?, ?, ?, ?, ?, 1, ?)`,
          meetingId, meActor, now, now, now, callerSessionId, platform, startRtcIdentity, callerOrgEpoch,
        );
        if (isDm && peer) {
          const peerEpoch = peerUid ? (access.members[peerUid]?.memberEpoch ?? 1) : 0;
          this.sql.exec(
            `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, member_epoch)
             VALUES(?, ?, 'ringing', ?)`,
            meetingId, peer.actor_id, peerEpoch,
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
      await this.scheduleNextAlarm();
      await this.flushHub();

      return await issueBoundToken(adapter, meetingId, {
        sessionId: callerSessionId,
        joinGen: 1,
        rtcIdentity: startRtcIdentity,
        platform,
      }, 201);
    }

    // POST /meetings/:meetingId/answer-ticket（NEW-P0-02：供原生 CallKit/通知接听签发一次性、短时效、绑定用户+会话族+meetingId 的接听凭证）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "answer-ticket" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return fail("通话已结束", 404);
      const existingPart = this.meetingParticipants(meeting.id).find((p) => p.actor_id === meActor);
      if (existingPart?.state === "kicked") return fail("你已被移出该通话", 403);
      const sessionFamilyId = (req.headers.get("x-ardelva-session-family") ?? req.headers.get("x-session-id") ?? "").trim();
      if (!sessionFamilyId) return fail("会话无效，无法签发接听凭证", 401);
      const rawBytes = new Uint8Array(32);
      crypto.getRandomValues(rawBytes);
      const ticket = Array.from(rawBytes, (x) => x.toString(16).padStart(2, "0")).join("");
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ticket)));
      const ticketHash = Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
      const now = Date.now();
      const expiresAt = now + 60_000;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM room_call_tickets WHERE expires_at <= ?", now);
        this.sql.exec(
          "INSERT INTO room_call_tickets(ticket_hash, meeting_id, user_id, session_family_id, expires_at) VALUES(?, ?, ?, ?, ?)",
          ticketHash, meeting.id, caller.userId, sessionFamilyId, expiresAt,
        );
      });
      return json({ ticket, expiresAt });
    }

    // POST /meetings/:meetingId/answer-ticket/revoke（R4-P1-05：CallKit 超时或取消时作废未消费凭证；若该票据刚被消费，则精准退出对应连接代次，不误伤后续新连接）
    if (seg.length === 4 && seg[0] === "meetings" && seg[2] === "answer-ticket" && seg[3] === "revoke" && m === "POST") {
      const meetingId = seg[1];
      const sessionFamilyId = (req.headers.get("x-ardelva-session-family") ?? req.headers.get("x-session-id") ?? "").trim();
      if (!sessionFamilyId) return fail("会话无效", 401);
      const b = await req.json<any>().catch(() => ({}));
      let ticketHash: string | null = null;
      if (typeof b.ticket === "string" && b.ticket.trim()) {
        const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b.ticket.trim())));
        ticketHash = Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
      }
      const consumedTargets: { rtcIdentity: string; joinGen: number }[] = [];
      this.ctx.storage.transactionSync(() => {
        const rows = ticketHash
          ? this.sql.exec<{ consumed_rtc_identity: string | null; consumed_join_gen: number | null }>(
              "SELECT consumed_rtc_identity, consumed_join_gen FROM room_call_tickets WHERE ticket_hash = ? AND meeting_id = ? AND user_id = ? AND session_family_id = ?",
              ticketHash, meetingId, caller.userId, sessionFamilyId,
            ).toArray()
          : this.sql.exec<{ consumed_rtc_identity: string | null; consumed_join_gen: number | null }>(
              "SELECT consumed_rtc_identity, consumed_join_gen FROM room_call_tickets WHERE meeting_id = ? AND user_id = ? AND session_family_id = ?",
              meetingId, caller.userId, sessionFamilyId,
            ).toArray();
        for (const r of rows) {
          if (r.consumed_rtc_identity && typeof r.consumed_join_gen === "number" && r.consumed_join_gen > 0) {
            consumedTargets.push({ rtcIdentity: r.consumed_rtc_identity, joinGen: r.consumed_join_gen });
          }
        }
        if (ticketHash) {
          this.sql.exec(
            "DELETE FROM room_call_tickets WHERE ticket_hash = ? AND meeting_id = ? AND user_id = ? AND session_family_id = ?",
            ticketHash, meetingId, caller.userId, sessionFamilyId,
          );
        } else {
          this.sql.exec(
            "DELETE FROM room_call_tickets WHERE meeting_id = ? AND user_id = ? AND session_family_id = ?",
            meetingId, caller.userId, sessionFamilyId,
          );
        }
      });
      let evictedConsumed = false;
      for (const target of consumedTargets) {
        const did = await this.evictActorFromActiveMeeting(meActor, access.members, undefined, {
          meetingId,
          expectedRtcIdentity: target.rtcIdentity,
          expectedJoinGen: target.joinGen,
          markKicked: false,
        });
        if (did) evictedConsumed = true;
      }
      return json({ ok: true, evictedConsumed });
    }

    // POST /meetings/:meetingId/join（接听 1:1 来电或加入群组 Huddle）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "join" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return fail("通话已结束", 404);
      const b = await req.json<any>().catch(() => ({}));
      const platform = detectClientPlatform(req, b.platform);
      const callerSessionId = (req.headers.get("x-session-id") ?? "").trim() || null;
      const sessionFamilyId = (req.headers.get("x-ardelva-session-family") ?? req.headers.get("x-session-id") ?? "").trim();
      let requiredTicketHash: string | null = null;
      if (b.answerTicket !== undefined && b.answerTicket !== null) {
        if (typeof b.answerTicket !== "string" || !b.answerTicket.trim()) {
          return fail("接听凭证无效或已过期", 403);
        }
        const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b.answerTicket.trim())));
        requiredTicketHash = Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
      }
      const cfg = await this.rtcConfig();
      if (!cfg) return fail("还没有设置通话服务，组织管理员可以在「管理 → 模型和服务 → 音视频通话」里设置", 503);
      const adapter = createRtcAdapter(cfg);

      const now = Date.now();
      let joinErr: { msg: string; status: number } | null = null;
      let nextJoinGen = 1;
      let nextRtcIdentity = "";
      let prevRtcIdentityToEvict: string | null = null;
      let revokedShareIdentity: string | null = null;
      let revokedShareVersion = 0;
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
        nextJoinGen = (existingPart?.join_gen ?? 0) + 1;
        nextRtcIdentity = makeRtcIdentity(meActor, nextJoinGen);
        if (requiredTicketHash) {
          // R4-P1-05：一次性消费票据并记录其绑定的 consumed_rtc_identity/consumed_join_gen（保留 120s 供超时 revoke 精准退出）
          this.sql.exec(
            `UPDATE room_call_tickets
             SET consumed_at = ?, consumed_rtc_identity = ?, consumed_join_gen = ?, expires_at = MAX(expires_at, ?)
             WHERE ticket_hash = ? AND meeting_id = ? AND user_id = ? AND session_family_id = ? AND consumed_at IS NULL AND expires_at > ?`,
            now, nextRtcIdentity, nextJoinGen, now + 120_000,
            requiredTicketHash, cur.id, caller.userId, sessionFamilyId, now,
          );
          const changed = this.sql.exec<{ n: number }>("SELECT changes() AS n").one().n;
          if (changed !== 1) {
            joinErr = { msg: "接听凭证无效或已过期", status: 403 };
            return;
          }
        }
        if (existingPart?.state === "joined" && existingPart.rtc_identity && existingPart.rtc_identity !== nextRtcIdentity) {
          prevRtcIdentityToEvict = existingPart.rtc_identity;
        }
        if (cur.screen_sharer_id === meActor) {
          revokedShareVersion = (cur.screen_share_version ?? 0) + 1;
          revokedShareIdentity = cur.screen_sharer_rtc_identity || existingPart?.rtc_identity || meActor;
          this.sql.exec(
            `UPDATE room_meetings
             SET screen_sharer_id = NULL, screen_sharer_rtc_identity = NULL,
                 screen_share_revoking_id = ?, screen_share_revoking_identity = ?,
                 screen_share_state = 'revoking', screen_share_version = ?
             WHERE id = ?`,
            meActor, revokedShareIdentity, revokedShareVersion, cur.id,
          );
        }
        const wasRinging = cur.status === "ringing" && cur.started_by !== meActor;
        if (wasRinging) {
          this.sql.exec("UPDATE room_meetings SET status = 'active', started_at = ? WHERE id = ? AND status = 'ringing'", now, cur.id);
        }
        // R5-P1-02 / R5-P0-03：新连接代次同步重置旧 connection_sid / seen_left_sids 并写入当前 member_epoch
        this.sql.exec(
          `INSERT INTO room_meeting_participants(meeting_id, actor_id, state, joined_at, left_at, last_seen, connection_sid, last_event_ts, seen_left_sids, session_id, join_platform, rtc_identity, join_gen, member_epoch)
           VALUES(?, ?, 'joined', ?, NULL, ?, NULL, ?, NULL, ?, ?, ?, ?, ?)
           ON CONFLICT(meeting_id, actor_id) DO UPDATE SET
             state='joined',
             joined_at=MAX(COALESCE(joined_at, 0), excluded.joined_at),
             left_at=NULL,
             last_seen=excluded.last_seen,
             connection_sid=NULL,
             last_event_ts=MAX(COALESCE(last_event_ts, 0), excluded.last_event_ts),
             seen_left_sids=NULL,
             session_id=excluded.session_id,
             join_platform=excluded.join_platform,
             rtc_identity=excluded.rtc_identity,
             join_gen=excluded.join_gen,
             member_epoch=excluded.member_epoch`,
          cur.id, meActor, now, now, now, callerSessionId, platform, nextRtcIdentity, nextJoinGen, callerOrgEpoch,
        );
        const refreshed = this.meetingById(cur.id)!;
        const snap = this.hubSnapshot();
        if (wasRinging) {
          this.enqueueHub({
            kind: "call_handled",
            meetingId: cur.id,
            calleeUserId: caller.userId,
            reason: "accepted",
            ...(callerSessionId ? { handledBySessionId: callerSessionId } : {}),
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

      if (revokedShareIdentity) {
        await this.revokeRemoteScreenShare(meeting.id, meActor, revokedShareVersion, revokedShareIdentity);
      }
      if (prevRtcIdentityToEvict) {
        const roomName = this.roomNameFor(meeting.id);
        await adapter.removeParticipant(roomName, prevRtcIdentityToEvict).catch(() => {
          this.queueRtcCleanup("remove_participant", roomName, prevRtcIdentityToEvict!, meeting.id, null);
        });
      }
      await this.scheduleNextAlarm();
      await this.flushHub();

      return await issueBoundToken(adapter, meeting.id, {
        sessionId: callerSessionId,
        joinGen: nextJoinGen,
        rtcIdentity: nextRtcIdentity,
        platform,
      });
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

    // POST /meetings/:meetingId/leave（离开通话；R5-P1-01：按参会 Session 与 rtcIdentity 校验，迟到旧端退出无副作用）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "leave" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return json({ ok: true });
      const b = await req.json<any>().catch(() => ({}));
      const callerSessionId = (req.headers.get("x-session-id") ?? "").trim() || null;
      const requestedRtcIdentity = typeof b.rtcIdentity === "string" && b.rtcIdentity.trim() ? b.rtcIdentity.trim() : null;
      const now = Date.now();
      const curPart0 = this.meetingParticipants(meeting.id).find((p) => p.actor_id === meActor);
      const isStaleCaller = (part: MeetingParticipantRow | undefined): boolean => {
        if (!part) return false;
        if (requestedRtcIdentity && part.rtc_identity && part.rtc_identity !== requestedRtcIdentity) return true;
        if (callerSessionId && part.session_id && part.session_id !== callerSessionId) return true;
        return false;
      };
      if (isStaleCaller(curPart0)) {
        return json({ ok: true, ended: false, stale: true });
      }
      if (meeting.status === "ringing" && meeting.started_by === meActor) {
        await this.finishMeeting(meeting, "missed", meActor, `${this.nameOf(meActor, access.members)} 取消了通话`, access.members);
        return json({ ok: true, ended: true });
      }
      let stale = false;
      let releasedShare = false;
      let releasedShareVersion = 0;
      let releasedShareIdentity: string | null = null;
      this.ctx.storage.transactionSync(() => {
        const cur = this.meetingById(meeting.id);
        if (!cur || (cur.status !== "ringing" && cur.status !== "active")) return;
        const part = this.meetingParticipants(cur.id).find((p) => p.actor_id === meActor);
        if (!part || (part.state !== "joined" && part.state !== "ringing") || isStaleCaller(part)) {
          stale = true;
          return;
        }
        this.sql.exec(
          `UPDATE room_meeting_participants
           SET state = 'left', left_at = ?, last_event_ts = MAX(COALESCE(last_event_ts, 0), ?)
           WHERE meeting_id = ? AND actor_id = ? AND COALESCE(join_gen, 0) = ? AND state IN ('joined', 'ringing')`,
          now, now, cur.id, meActor, part.join_gen ?? 0,
        );
        const myIdentity = part.rtc_identity || meActor;
        if (cur.screen_sharer_id === meActor && (!cur.screen_sharer_rtc_identity || cur.screen_sharer_rtc_identity === myIdentity)) {
          releasedShareVersion = (cur.screen_share_version ?? 0) + 1;
          releasedShareIdentity = cur.screen_sharer_rtc_identity || myIdentity;
          this.sql.exec(
            `UPDATE room_meetings
             SET screen_sharer_id = NULL, screen_sharer_rtc_identity = NULL,
                 screen_share_revoking_id = ?, screen_share_revoking_identity = ?,
                 screen_share_state = 'revoking', screen_share_version = ?
             WHERE id = ?`,
            meActor, releasedShareIdentity, releasedShareVersion, cur.id,
          );
          releasedShare = true;
        }
      });
      if (stale) return json({ ok: true, ended: false, stale: true });
      if (releasedShare) {
        await this.revokeRemoteScreenShare(meeting.id, meActor, releasedShareVersion, releasedShareIdentity);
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
      await this.scheduleNextAlarm();
      await this.flushHub();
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

    // POST /meetings/:meetingId/heartbeat（客户端每 30 秒续租；R5-P1-01：仅续租匹配当前 Session 与 rtcIdentity 的连接）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "heartbeat" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return fail("通话已结束", 404);
      const b = await req.json<any>().catch(() => ({}));
      const callerSessionId = (req.headers.get("x-session-id") ?? "").trim() || null;
      const requestedRtcIdentity = typeof b.rtcIdentity === "string" && b.rtcIdentity.trim() ? b.rtcIdentity.trim() : null;
      const part = this.meetingParticipants(meeting.id).find((p) => p.actor_id === meActor);
      if (
        !part
        || part.state !== "joined"
        || (callerSessionId && part.session_id && part.session_id !== callerSessionId)
        || (requestedRtcIdentity && part.rtc_identity && part.rtc_identity !== requestedRtcIdentity)
      ) {
        return json({ ok: true, stale: true });
      }
      const now = Date.now();
      this.sql.exec(
        "UPDATE room_meeting_participants SET last_seen = ? WHERE meeting_id = ? AND actor_id = ? AND COALESCE(join_gen, 0) = ? AND state = 'joined'",
        now, meeting.id, meActor, part.join_gen ?? 0,
      );
      await this.scheduleNextAlarm();
      return json({ ok: true, at: now });
    }

    // POST /meetings/:meetingId/screen-share/claim
    // R4-P0-03 / R4-P0-04 / R3-P0-01 / NEW-P0-01 / P0-06：
    // 严格校验可信桌面端 + 参会 Session 与连接实例绑定 + 串行锁 + 先确认所有旧共享者/待撤权在 LiveKit 收回 + 持久化未确认授权意图后再授新
    if (seg.length === 4 && seg[0] === "meetings" && seg[2] === "screen-share" && seg[3] === "claim" && m === "POST") {
      const b = await req.json<any>().catch(() => ({}));
      const platform = detectClientPlatform(req, b.platform);
      if (platform !== "desktop") return fail("移动端或受限客户端不支持发起屏幕共享，仅支持观看", 403);
      const callerSessionId = (req.headers.get("x-session-id") ?? "").trim() || null;
      const requestedRtcIdentity = typeof b.rtcIdentity === "string" && b.rtcIdentity.trim() ? b.rtcIdentity.trim() : null;
      const force = b.force === true;

      return await this.withScreenShareLock(async () => {
        const cur0 = this.meetingById(seg[1]);
        if (!cur0 || cur0.status !== "active") return fail("通话未进行中", 404);
        const part0 = this.meetingParticipants(cur0.id).find((p) => p.actor_id === meActor);
        if (!part0 || part0.state !== "joined") return fail("请先加入通话", 403);
        // R4-P0-03：共享权限必须绑定到当前已入会的桌面端 Session 与连接实例，阻断同账号移动端入会后由桌面会话代为 claim
        if (part0.join_platform !== "desktop") {
          return fail("当前参会终端为移动端或受限设备，无法发起屏幕共享", 403);
        }
        if (!callerSessionId || !part0.session_id || part0.session_id !== callerSessionId) {
          return fail("请使用当前正在参会的桌面端设备发起屏幕共享", 403);
        }
        const meRtcIdentity = part0.rtc_identity || meActor;
        if (requestedRtcIdentity && requestedRtcIdentity !== meRtcIdentity) {
          return fail("参会连接已切换，请重新加入后再发起屏幕共享", 409);
        }

        const currentSharer = cur0.screen_sharer_id;
        const currentSharerIdentity = cur0.screen_sharer_rtc_identity || currentSharer;
        if (currentSharer && currentSharer !== meActor && !force) {
          return json({
            conflict: true,
            currentSharerId: currentSharer,
            currentSharerName: this.nameOf(currentSharer, access.members),
          }, 409);
        }

        // NEW-P0-01：必须先读取到有效 RTC 配置，配置读取失败或未配置一律拒绝，绝不静默返回成功
        let cfg: ResolvedRtcConfig | null = null;
        try {
          cfg = await this.rtcConfig();
        } catch (e) {
          console.error("[im-room] screen-share claim rtcConfig failed", e);
          return fail("音视频服务配置暂不可用，请重试", 503);
        }
        if (!cfg) return fail("还没有设置通话服务，组织管理员可以在「管理 → 模型和服务 → 音视频通话」里设置", 503);

        const adapter = createRtcAdapter(cfg);
        const roomName = this.roomNameFor(cur0.id);
        const displaced = currentSharer && currentSharer !== meActor ? currentSharer : null;
        const displacedIdentity = displaced ? (currentSharerIdentity || displaced) : null;
        const expectedVersion = cur0.screen_share_version ?? 0;

        // R3-P0-01 / R4-P0-04：汇总所有必须先在 LiveKit 确认收回 SCREEN_SHARE 的旧实例（当前共享者 + 未确认授权/待撤权者 + 补偿队列）
        const pendingRevokes = new Set<string>();
        if (displacedIdentity && displacedIdentity !== meRtcIdentity) pendingRevokes.add(displacedIdentity);
        const revokingTarget = cur0.screen_share_revoking_identity || cur0.screen_share_revoking_id;
        if (revokingTarget && revokingTarget !== meRtcIdentity) {
          pendingRevokes.add(revokingTarget);
        }
        const queuedRevokes = this.sql.exec<{ identity: string | null }>(
          "SELECT DISTINCT identity FROM room_rtc_cleanup WHERE action = 'revoke_screen_share' AND meeting_id = ? AND identity IS NOT NULL",
          cur0.id,
        ).toArray();
        for (const r of queuedRevokes) {
          if (r.identity && r.identity !== meRtcIdentity) pendingRevokes.add(r.identity);
        }

        // 1. 必须先确认 LiveKit 层成功收回所有待撤权/被抢占共享者的 SCREEN_SHARE 权限；任意一位撤权失败立即返回 503，严禁继续授新
        for (const target of pendingRevokes) {
          try {
            await adapter.updateParticipantPermissions(roomName, target, ["camera", "microphone"], { allowNotFound: true });
          } catch (e) {
            console.error("[im-room] revoke old sharer failed, aborting claim", target, e);
            return fail("收回当前或上一位共享者推流权限失败，请重试", 503);
          }
          const targetActor = actorIdFromRtcIdentity(target);
          this.sql.exec(
            `UPDATE room_meetings
             SET screen_share_revoking_id = CASE WHEN screen_share_revoking_identity = ? OR (screen_share_revoking_identity IS NULL AND screen_share_revoking_id = ?) THEN NULL ELSE screen_share_revoking_id END,
                 screen_share_revoking_identity = CASE WHEN screen_share_revoking_identity = ? OR (screen_share_revoking_identity IS NULL AND screen_share_revoking_id = ?) THEN NULL ELSE screen_share_revoking_identity END
             WHERE id = ?`,
            target, targetActor, target, targetActor, cur0.id,
          );
          this.sql.exec(
            "DELETE FROM room_rtc_cleanup WHERE action = 'revoke_screen_share' AND meeting_id = ? AND identity = ?",
            cur0.id, target,
          );
        }

        // 2. R4-P0-04 / R5-P0-02：在调用 LiveKit 授新之前先持久化未确认的授权状态（screen_share_state='granting' + revoking + cleanup 队列，延迟 15s > 10s RPC 超时且 alarm 串行抢锁），
        // 即使 LiveKit 远端授权成功但响应超时/丢包或 DO 重启，后续抢占或 alarm 都必须先撤销该实例的 SCREEN_SHARE 才能再授新，且绝不会在授权 RPC 在途时提前误撤。
        const nextVersion = expectedVersion + 1;
        let preGrantCleanupId = "";
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(
            `UPDATE room_meetings
             SET screen_share_revoking_id = ?, screen_share_revoking_identity = ?, screen_share_state = 'granting'
             WHERE id = ?`,
            meActor, meRtcIdentity, cur0.id,
          );
          preGrantCleanupId = this.queueRtcCleanup("revoke_screen_share", roomName, meRtcIdentity, cur0.id, nextVersion, 15_000);
        });

        // 向 LiveKit 授予当前参会桌面实例 CAMERA/MICROPHONE/SCREEN_SHARE（永不含 SCREEN_SHARE_AUDIO）
        try {
          await adapter.updateParticipantPermissions(roomName, meRtcIdentity, ["camera", "microphone", "screen_share"], { allowNotFound: false });
        } catch (e) {
          console.error("[im-room] grant screen_share failed", e);
          // R5-P0-02：明确切为 revoking 状态并加速补偿重试，若此前已收回旧共享者权限则同步清空本地锁并推进版本
          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              "UPDATE room_meetings SET screen_share_state = 'revoking' WHERE id = ? AND screen_share_revoking_identity = ?",
              cur0.id, meRtcIdentity,
            );
            if (preGrantCleanupId) {
              this.sql.exec(
                "UPDATE room_rtc_cleanup SET next_retry_at = ? WHERE id = ?",
                Date.now() + 1_000, preGrantCleanupId,
              );
            }
            if (displaced) {
              const latest = this.meetingById(cur0.id);
              if (latest && latest.screen_sharer_id === displaced && (latest.screen_share_version ?? 0) === expectedVersion) {
                this.sql.exec(
                  "UPDATE room_meetings SET screen_sharer_id = NULL, screen_sharer_rtc_identity = NULL, screen_share_version = ? WHERE id = ? AND screen_share_version = ?",
                  expectedVersion + 1, cur0.id, expectedVersion,
                );
                const cleared = this.meetingById(cur0.id)!;
                const snap = this.hubSnapshot();
                this.enqueueHub({
                  kind: "screen_share_revoked",
                  meetingId: cur0.id,
                  targetUserId: actorUserId(displaced),
                  takenByActorId: meActor,
                  takenByName: this.nameOf(meActor, access.members),
                  snapshot: snap,
                });
                this.enqueueHub({
                  kind: "meeting_updated",
                  meeting: this.serializeMeeting(cleared, access.members),
                  snapshot: snap,
                });
              }
            }
          });
          if (displaced) await this.flushHub();
          await this.scheduleNextAlarm();
          return fail("更新屏幕共享推流权限失败，请重试", 503);
        }

        // 3. 按版本号与连接实例原子提交锁与广播；若期间通话已结束/被踢/连接切换/版本变化，则立即回滚撤回刚授予的 LiveKit 权限
        let committed = false;
        this.ctx.storage.transactionSync(() => {
          const cur = this.meetingById(cur0.id);
          if (!cur || cur.status !== "active") return;
          const part = this.meetingParticipants(cur.id).find((p) => p.actor_id === meActor);
          if (!part || part.state !== "joined" || part.join_platform !== "desktop") return;
          if (part.session_id !== callerSessionId || (part.rtc_identity || meActor) !== meRtcIdentity) return;
          if ((cur.screen_share_version ?? 0) !== expectedVersion) return;
          this.sql.exec(
            `UPDATE room_meetings
             SET screen_sharer_id = ?, screen_sharer_rtc_identity = ?,
                 screen_share_revoking_id = NULL, screen_share_revoking_identity = NULL,
                 screen_share_state = 'active', screen_share_version = ?
             WHERE id = ? AND screen_share_version = ?`,
            meActor, meRtcIdentity, nextVersion, cur.id, expectedVersion,
          );
          const updatedCount = this.sql.exec<{ n: number }>("SELECT changes() AS n").one().n;
          if (updatedCount !== 1) return;
          // 清除本次授权前预置的未确认撤权补偿任务
          if (preGrantCleanupId) {
            this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", preGrantCleanupId);
          }
          this.sql.exec(
            "DELETE FROM room_rtc_cleanup WHERE action = 'revoke_screen_share' AND meeting_id = ? AND identity = ? AND COALESCE(share_version, 0) <= ?",
            cur.id, meRtcIdentity, nextVersion,
          );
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
          committed = true;
        });

        if (!committed) {
          const latest = this.meetingById(cur0.id);
          const rollbackVersion = latest?.screen_share_version ?? nextVersion;
          await adapter.updateParticipantPermissions(roomName, meRtcIdentity, ["camera", "microphone"], { allowNotFound: true }).then(() => {
            this.sql.exec(
              `UPDATE room_meetings
               SET screen_share_revoking_id = NULL, screen_share_revoking_identity = NULL,
                   screen_share_state = CASE WHEN screen_sharer_id IS NULL THEN 'idle' ELSE screen_share_state END
               WHERE id = ? AND screen_share_revoking_identity = ?`,
              cur0.id, meRtcIdentity,
            );
            if (preGrantCleanupId) this.sql.exec("DELETE FROM room_rtc_cleanup WHERE id = ?", preGrantCleanupId);
            this.sql.exec(
              "DELETE FROM room_rtc_cleanup WHERE action = 'revoke_screen_share' AND meeting_id = ? AND identity = ? AND COALESCE(share_version, 0) <= ?",
              cur0.id, meRtcIdentity, rollbackVersion,
            );
          }).catch(() => {
            this.sql.exec(
              `UPDATE room_meetings
               SET screen_share_revoking_id = COALESCE(screen_share_revoking_id, ?),
                   screen_share_revoking_identity = COALESCE(screen_share_revoking_identity, ?),
                   screen_share_state = 'revoking'
               WHERE id = ?`,
              meActor, meRtcIdentity, cur0.id,
            );
            if (preGrantCleanupId) {
              this.sql.exec("UPDATE room_rtc_cleanup SET next_retry_at = ? WHERE id = ?", Date.now() + 1_000, preGrantCleanupId);
            } else {
              this.queueRtcCleanup("revoke_screen_share", roomName, meRtcIdentity, cur0.id, rollbackVersion, 1_000);
            }
          });
          await this.scheduleNextAlarm();
          return fail("通话或共享状态已变更，请重试", 409);
        }

        await this.scheduleNextAlarm();
        await this.flushHub();
        const refreshed = this.meetingById(cur0.id)!;
        return json({ ok: true, meeting: this.serializeMeeting(refreshed, access.members) });
      });
    }

    // POST /meetings/:meetingId/screen-share/release
    // R3-P0-01 / R4-P0-04 / R5-P0-02 / R5-P1-01：必须校验参会 Session/rtcIdentity，经 LiveKit 确认收回 SCREEN_SHARE 权限后按代次释放本地共享锁
    if (seg.length === 4 && seg[0] === "meetings" && seg[2] === "screen-share" && seg[3] === "release" && m === "POST") {
      const b = await req.json<any>().catch(() => ({}));
      const callerSessionId = (req.headers.get("x-session-id") ?? "").trim() || null;
      const requestedRtcIdentity = typeof b.rtcIdentity === "string" && b.rtcIdentity.trim() ? b.rtcIdentity.trim() : null;
      return await this.withScreenShareLock(async () => {
        const cur0 = this.meetingById(seg[1]);
        if (!cur0) return json({ ok: true });
        const ownsLock = cur0.screen_sharer_id === meActor || cur0.screen_share_revoking_id === meActor;
        if (!ownsLock) return json({ ok: true });

        const part0 = this.meetingParticipants(cur0.id).find((p) => p.actor_id === meActor);
        const lockIdentity = cur0.screen_sharer_rtc_identity || cur0.screen_share_revoking_identity || part0?.rtc_identity || meActor;
        // R5-P1-01：若旧终端或旧会话延迟发起 release，且当前锁属于新连接实例，直接无副作用返回 stale
        if (requestedRtcIdentity && lockIdentity && requestedRtcIdentity !== lockIdentity) {
          return json({ ok: true, stale: true });
        }
        if (
          callerSessionId
          && part0?.state === "joined"
          && part0.session_id
          && part0.session_id !== callerSessionId
          && (!part0.rtc_identity || part0.rtc_identity === lockIdentity)
        ) {
          return json({ ok: true, stale: true });
        }

        let cfg: ResolvedRtcConfig | null = null;
        try {
          cfg = await this.rtcConfig();
        } catch (e) {
          console.error("[im-room] screen-share release rtcConfig failed", e);
          return fail("音视频服务配置暂不可用，请重试", 503);
        }
        if (!cfg) return fail("还没有设置通话服务，组织管理员可以在「管理 → 模型和服务 → 音视频通话」里设置", 503);

        const roomName = this.roomNameFor(cur0.id);
        const curVersion = cur0.screen_share_version ?? 0;
        const targetIdentity = lockIdentity;
        try {
          await createRtcAdapter(cfg).updateParticipantPermissions(roomName, targetIdentity, ["camera", "microphone"], { allowNotFound: true });
        } catch (e) {
          console.error("[im-room] screen-share release remote revoke failed", e);
          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              `UPDATE room_meetings
               SET screen_share_revoking_id = ?, screen_share_revoking_identity = ?, screen_share_state = 'revoking'
               WHERE id = ?`,
              meActor, targetIdentity, cur0.id,
            );
            this.queueRtcCleanup("revoke_screen_share", roomName, targetIdentity, cur0.id, curVersion);
          });
          await this.scheduleNextAlarm();
          return fail("收回屏幕共享推流权限失败，请重试", 503);
        }

        let released = false;
        this.ctx.storage.transactionSync(() => {
          const cur = this.meetingById(cur0.id);
          if (!cur) return;
          const sharerMatches = cur.screen_sharer_id === meActor
            && (!cur.screen_sharer_rtc_identity || cur.screen_sharer_rtc_identity === targetIdentity);
          const revokingMatches = cur.screen_share_revoking_id === meActor
            && (!cur.screen_share_revoking_identity || cur.screen_share_revoking_identity === targetIdentity);
          if (sharerMatches || revokingMatches) {
            const releasedVersion = (cur.screen_share_version ?? 0) + 1;
            const nextState = sharerMatches ? "idle" : (cur.screen_sharer_id ? (cur.screen_share_state || "active") : "idle");
            this.sql.exec(
              `UPDATE room_meetings
               SET screen_sharer_id = CASE WHEN ? THEN NULL ELSE screen_sharer_id END,
                   screen_sharer_rtc_identity = CASE WHEN ? THEN NULL ELSE screen_sharer_rtc_identity END,
                   screen_share_revoking_id = CASE WHEN ? THEN NULL ELSE screen_share_revoking_id END,
                   screen_share_revoking_identity = CASE WHEN ? THEN NULL ELSE screen_share_revoking_identity END,
                   screen_share_state = ?,
                   screen_share_version = ?
               WHERE id = ?`,
              sharerMatches ? 1 : 0,
              sharerMatches ? 1 : 0,
              revokingMatches ? 1 : 0,
              revokingMatches ? 1 : 0,
              nextState,
              releasedVersion,
              cur.id,
            );
            this.sql.exec(
              "DELETE FROM room_rtc_cleanup WHERE action = 'revoke_screen_share' AND meeting_id = ? AND identity = ? AND COALESCE(share_version, 0) <= ?",
              cur.id, targetIdentity, releasedVersion,
            );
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
          await this.scheduleNextAlarm();
          await this.flushHub();
        }
        return json({ ok: true });
      });
    }

    // POST /meetings/:meetingId/notes（开始记录纪要：一通电话同时只有一个人记录，其他人等着看分享）
    if (seg.length === 3 && seg[0] === "meetings" && seg[2] === "notes" && m === "POST") {
      const b = await req.json<any>().catch(() => ({}));
      const meeting = this.meetingById(seg[1]);
      if (!meeting || (meeting.status !== "ringing" && meeting.status !== "active")) return fail("通话已结束", 404);
      if (meeting.status === "ringing") return fail("接通后才能记录纪要", 409);
      const part = this.meetingParticipants(meeting.id).find((p) => p.actor_id === meActor);
      if (part?.state !== "joined") return fail("请先加入通话", 403);
      const identity = part.rtc_identity || meActor;
      if (typeof b.rtcIdentity === "string" && b.rtcIdentity && b.rtcIdentity !== identity) return fail("参会连接已切换，请重新加入后再记录纪要", 409);
      const cur = this.activeCallNotes(meeting);
      if (cur && cur.actor_id !== meActor) return fail(`${this.nameOf(cur.actor_id, access.members)} 正在记录纪要，结束后自动分享给参会人`, 409);
      const now = Date.now();
      // 先占住再建笔记：两个人同时点，只有一个人开始
      this.sql.exec(
        `INSERT INTO room_call_notes(meeting_id, actor_id, rtc_identity, state, started_at) VALUES(?, ?, ?, 'recording', ?)
         ON CONFLICT(meeting_id, actor_id) DO UPDATE SET rtc_identity = excluded.rtc_identity, state = 'recording', started_at = excluded.started_at, ended_at = NULL`,
        meeting.id, meActor, identity, now,
      );
      const people = this.meetingParticipants(meeting.id).filter((p) => p.joined_at);
      const others = people.filter((p) => p.actor_id !== meActor).map((p) => this.nameOf(p.actor_id, access.members));
      const myName = this.nameOf(meActor, access.members);
      let note: { id: string };
      try {
        note = (await call<{ meeting: { id: string } }>(userAgentStub(this.env, caller.userId), "/internal/call-notes-open", {
          callId: meeting.id, start: meeting.started_at ?? meeting.created_at, attendees: [myName, ...others], me: myName,
          // 1:1 时对方就是那一个人；群里其他人的声音混在一起，分不出是谁
          other: this.kind === "dm" ? others[0] ?? null : null, channel: this.kind === "dm" ? null : this.meta("name"),
        })).meeting;
      } catch (e) {
        this.sql.exec("DELETE FROM room_call_notes WHERE meeting_id = ? AND actor_id = ? AND note_meeting_id IS NULL", meeting.id, meActor);
        this.sql.exec("UPDATE room_call_notes SET state = 'done' WHERE meeting_id = ? AND actor_id = ? AND state = 'recording'", meeting.id, meActor);
        throw e;
      }
      this.sql.exec("UPDATE room_call_notes SET note_meeting_id = ? WHERE meeting_id = ? AND actor_id = ?", note.id, meeting.id, meActor);
      const refreshed = this.meetingById(meeting.id)!;
      if (this.activeCallNotes(refreshed)?.actor_id !== meActor) {
        this.settleCallNotes();
        return fail("通话已结束", 404);
      }
      const summary = this.serializeMeeting(refreshed, access.members);
      this.enqueueHub({ kind: "meeting_updated", meeting: summary, snapshot: this.hubSnapshot() });
      await this.flushHub();
      return json({ meeting: summary, note });
    }

    // POST /meetings/:meetingId/notes/stop（停止记录；整理、分享由服务器接着做）
    if (seg.length === 4 && seg[0] === "meetings" && seg[2] === "notes" && seg[3] === "stop" && m === "POST") {
      const meeting = this.meetingById(seg[1]);
      if (!meeting) return fail("通话记录不存在", 404);
      const row = this.activeCallNotes(meeting);
      if (row?.actor_id === meActor) {
        this.sql.exec("UPDATE room_call_notes SET state = ?, ended_at = ?, attempts = 0, next_try = 0 WHERE meeting_id = ? AND actor_id = ?",
          row.note_meeting_id ? "stopping" : "done", Date.now(), meeting.id, meActor);
        this.enqueueHub({ kind: "meeting_updated", meeting: this.serializeMeeting(meeting, access.members), snapshot: this.hubSnapshot() });
        await this.flushHub();
      }
      return json({ ok: true });
    }

    return fail("接口不存在", 404);
  }
}
