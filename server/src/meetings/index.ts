// 会议笔记：一场会议 = 一篇会议笔记（用户自己记）+ 一篇转写稿（录音逐段转写，或导入会议软件导出的转写），两篇互相链接。
// 录音由客户端在停顿处切段（15～30 秒，见 src/speech-cutter.ts）上传（/meetings/:id/chunks），服务器存进 R2、按顺序转写，转好一段就按时间插进转写稿；
// 失败的段由 alarm 退避重试。录音按用户设置保留（转写完就删 / 7 天 / 30 天 / 永久）。
// 「整理笔记」把用户的笔记和转写稿交给模型，生成纪要（不直接保存，客户端预览差异后再保存）。

import { linkAttendees, parseAddress } from "../notes/entities";
import type { NotesService } from "../notes";
import { NoteError } from "../notes";
import type { NoteSettings } from "../notes/template";
import { nowParts } from "../notes/template";
import { safeFileName, sha256Hex } from "../notes/paths";
import type { StreamEvent } from "../assist";
import {
  applySpeechFixes, enhancePrompt, stripCitations, enhanceUserMessage, type SpeechFixRef, insertLines, linkCitations, meetingNoteContent, originalCallout, parseEntries, parseImport, removeEcho,
  TRANSCRIPT_INTRO, dropFailedLines, failedLineText, speakerNames, splitMeetingNote, stripTitle, transcriptForPrompt, transcriptNoteContent, type MeetingInfo, type TranscriptLine,
} from "./transcript";
import { isSpeechNoise } from "../speech-noise";

export interface MeetingDeps {
  sql: SqlStorage;
  bucket: R2Bucket;
  /// R2 里本用户会议录音的前缀，例如 u/<uid>/meetings/
  blobPrefix: () => string;
  notes: NotesService;
  settings: () => NoteSettings;
  timeZone: () => string;
  /// 语音识别（hints 是这场会议的标题、参会人，追加在用户的识别提示词前面；context 是同轨上一段末尾，用于跨段续接）
  transcribe: (audio: Uint8Array, contentType: string, hints: string[], signal: AbortSignal, context?: string) => Promise<string>;
  /// 语音识别纠错（记忆里的纠错表）：confirmed 的转写时直接替换，全部交给整理纪要的模型参考
  speechFixes?: () => SpeechFixRef[];
  /// 文字生成（流式）
  /// onReasoning：模型的思考过程（只用来报进度）
  complete: (system: string, user: string, emit: (e: StreamEvent) => void, signal: AbortSignal, onReasoning?: (text: string) => void) => Promise<string>;
  /// docx 等文件转成文字
  fileText: (data: Uint8Array, name: string, type: string) => Promise<string>;
  /// 整理笔记在后台做完了、发起的客户端已经断开（App 锁屏、切走）：推送通知，点开打开会议笔记
  notify?: (title: string, body: string, notePath: string) => void;
  /// 导入的音频文件切成 30 秒一段（沙盒里的 ffmpeg），各段存进 R2（outPrefix + 序号），返回各段的 key 和在原文件里的起止。
  /// 没有沙盒时为 null：不大于 25 MB 的文件整个交给识别服务
  splitAudio: ((src: { key: string; name: string; size: number }, outPrefix: string, signal: AbortSignal) => Promise<AudioSegment[]>) | null;
  /// 导入音频的大小上限（MB）
  maxAudioMB?: () => number;
  /// 不等它做完（整理要几分钟，不能占着定时维护）
  defer?: (p: Promise<unknown>) => void;
  /// 团队通话的纪要整理完了：只读分享给参会人，并在会话里发卡片。抛错时稍后重试
  callReady?: (job: CallNotesJob, result: CallNotesResult) => Promise<void>;
  /// 有失败的段要在 at 时重试：让 alarm 不晚于这个时间
  wakeAt: (at: number) => void;
  /// 转写状态变了（客户端刷新进度）
  changed: (meetingId: string) => void;
  /// 客户端本机知识库模式（personalStorage: "local"）：笔记存在客户端，不读写服务器 notes 表
  localLibrary?: () => boolean;
}

export interface AudioSegment { key: string; ms: number; duration: number; type: string }

/// 团队通话的纪要：停止记录后在服务器上等转写、整理、分享（客户端已经挂断、退出也照样做完）
export type CallNotesJob = { meeting: string; note_id: string; org: string; channel: string; call: string; state: string; stopped: number; next_try: number; attempts: number; result: string | null };
/// ready：整理好了；failed：没整理成（录制人之后可以自己整理）；empty：没有录到说话内容
export type CallNotesResult = "ready" | "failed" | "empty";

type ImportRow = {
  id: string; meeting: string; name: string; key: string; type: string; size: number; status: string; error: string | null;
  attempts: number; next_try: number; created: number;
};

type MeetingRow = {
  id: string; note_id: string; transcript_id: string; event_key: string | null; title: string; start: number | null;
  info: string; rec_start: number | null; created: number;
};
type ChunkRow = {
  meeting: string; session: string; track: string; seq: number; at: number; duration: number; r2_key: string | null;
  type: string; status: string; text: string | null; error: string | null; attempts: number; next_try: number; done_at: number | null;
};

type StoredMeetingInfo = MeetingInfo & {
  local?: boolean;
  notePath?: string | null;
  transcriptPath?: string | null;
};

export interface Meeting {
  id: string;
  eventKey: string | null;
  title: string;
  start: number | null;
  noteId: string;
  notePath: string | null;
  transcriptId: string;
  transcriptPath: string | null;
  /// 是否为客户端本机知识库模式（笔记存在客户端）
  local?: boolean;
  /// 录音（转写）进度
  chunks: { pending: number; done: number; failed: number; recordedMs: number; retryable: number };
  /// 这个会议录音时显示不显示实时字幕（灰字）：null 跟着设置（默认显示）
  captions: boolean | null;
  /// 最后一段录音结束的时间（毫秒，没录过为 null）：客户端用它判断是不是刚录过、还要不要突出「接着录」
  lastAt: number | null;
  /// 导入的音频：还在切分的个数，切分失败的文件
  imports: { pending: number; failed: { name: string; error: string }[] };
}

export interface MeetingInput {
  expectedRev?: number;
  eventKey?: string | null;
  /// 给已有的笔记开会议记录（不新建会议笔记）：按 id 或路径
  noteId?: string | null;
  notePath?: string | null;
  /// 客户端本机知识库模式（personalStorage: "local"）
  local?: boolean;
  localNoteId?: string | null;
  replaceLocalNoteId?: string;
  localNotePath?: string | null;
  transcriptNoteId?: string | null;
  transcriptPath?: string | null;
  title?: string | null;
  start?: number | null;
  end?: number | null;
  allDay?: boolean;
  calendar?: string | null;
  location?: string | null;
  attendees?: string[] | null;
  /// 团队通话：两轨各是谁
  speakers?: { me: string; others: string } | null;
  /// 参会人的名字和邮箱（日历里有邮箱时客户端一起带上，用来认出知识库里的人页、组织页）；没有时按 attendees 的文字认
  people?: { name?: string | null; email?: string | null }[] | null;
}

const TRACKS: Record<string, string | null> = { me: "我", others: "对方", room: null };
const MAX_CHUNK = 25 * 1024 * 1024;
/// 导入音频的大小上限（MB）默认值；私有化部署可以用 MAX_AUDIO_IMPORT_MB 调大（Cloudflare 免费版请求体最多 100 MB）
export const DEFAULT_AUDIO_IMPORT_MB = 100;
const AUDIO_EXT: Record<string, string> = {
  mp3: "audio/mpeg", m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", wav: "audio/wav", webm: "audio/webm", ogg: "audio/ogg",
  oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", amr: "audio/amr", mov: "video/quicktime", "3gp": "audio/3gpp", wma: "audio/x-ms-wma", caf: "audio/x-caf",
};
/// 不经过 ffmpeg 时识别服务能直接收的格式
const DIRECT_TYPES = /^audio\/(mpeg|mp4|m4a|x-m4a|wav|x-wav|webm|ogg|flac)$/;
const MAX_ATTEMPTS = 5;
/// 找同一时间「对方」的话时前后多看几秒（两路各自切段，边界对不齐）
const ECHO_PAD = 3000;
/// 「我」这一段结束后最多等「对方」同一时间的那一段多久
const ECHO_WAIT = 60_000;
const DAY = 86400_000;
/// 通话停止记录后等这么久再整理：客户端最后几段还在上传
const CALL_SETTLE = 8_000;
/// 转写一直没做完（识别服务出错在重试）时，最多等这么久
const CALL_WAIT = 15 * 60_000;
/// 整理一次占用的时间（比整理的最长用时长）：服务中途重启时，过了这个时间重新做
const CALL_LEASE = 6 * 60_000;
const CALL_ATTEMPTS = 3;
const NOTHING_TO_ENHANCE = "笔记和转写稿都是空的，先记一点或者录一段";
/// 进度和时长只数一轨（两轨同时录，不重复计）。通话里全程静音时只有「对方」一轨，就数它，不然看不到进度，也没法重新转写
const COUNTED = "(track != 'others' OR NOT EXISTS (SELECT 1 FROM meeting_chunks o WHERE o.meeting = c.meeting AND o.track != 'others'))";
/// 没转写成的段的录音至少留这么久（保留期设成「转写完就删」也留着），好在改好识别设置后重新转写
const FAILED_KEEP_DAYS = 7;

/// 一会儿可能就好的错：网络、超时、限流、服务器或网关 5xx（和听写一样，见 web/lib/dictationSession.ts）；4xx 是设置或录音本身的问题
function transient(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status >= 500 || status === 408 || status === 429;
}

export class MeetingError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/// 整理的进度（NDJSON 里的 {meta}）：读了多少转写稿、模型思考了多少字；正文照旧是 {delta}
export type EnhanceProgress =
  | { step: "reading"; transcriptChars: number; lines: number; noteChars: number }
  | { step: "thinking"; chars: number };

interface EnhanceJob {
  listeners: Set<(e: StreamEvent) => void>;
  promise: Promise<string>;
  discarded?: boolean;
  abort: () => void;
  /// 中途接上的客户端（锁屏回来、另一台设备）先补上已有的进度和已经写出的字
  replay: (emit: (e: StreamEvent) => void) => void;
}

export type EnhanceState =
  | { status: "none" }
  | { status: "running"; started: number }
  | { status: "done"; result: { content: string; noteId: string; path: string; baseRev: number; sourceHash?: string }; finished: number }
  | { status: "failed"; error: string; finished: number };

export class MeetingService {
  private busy = false;
  private splitting = false;
  private lastCleanup = 0;
  /// 正在整理的会议：手机锁屏、切走断开了也接着做完，结果存起来；重新连上的客户端接着收进度
  private jobs = new Map<string, EnhanceJob>();
  /// 整理笔记时模型多久没有新输出就停下（流式输出卡住）、整个最长多久：不然卡住的那次一直占着，再点整理也接回它
  enhanceIdleMs = 90_000;
  enhanceTotalMs = 5 * 60_000;

  constructor(private d: MeetingDeps) {}

  private maxAudioMB(): number { return this.d.maxAudioMB?.() ?? DEFAULT_AUDIO_IMPORT_MB; }

  init() {
    this.d.sql.exec(`
      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY, note_id TEXT NOT NULL, transcript_id TEXT NOT NULL, event_key TEXT UNIQUE,
        title TEXT NOT NULL, start INTEGER, info TEXT NOT NULL DEFAULT '{}', rec_start INTEGER, created INTEGER NOT NULL
      )`);
    this.d.sql.exec("CREATE INDEX IF NOT EXISTS meetings_note ON meetings(note_id)");
    this.d.sql.exec(`
      CREATE TABLE IF NOT EXISTS meeting_chunks (
        meeting TEXT NOT NULL, session TEXT NOT NULL, track TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL,
        duration INTEGER NOT NULL, r2_key TEXT, type TEXT NOT NULL, status TEXT NOT NULL, text TEXT, error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0, done_at INTEGER,
        PRIMARY KEY (meeting, session, track, seq)
      )`);
    this.d.sql.exec("CREATE INDEX IF NOT EXISTS meeting_chunks_status ON meeting_chunks(status, next_try)");
    this.d.sql.exec(`
      CREATE TABLE IF NOT EXISTS meeting_imports (
        id TEXT PRIMARY KEY, meeting TEXT NOT NULL, name TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL,
        status TEXT NOT NULL, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
      )`);
    this.d.sql.exec("CREATE INDEX IF NOT EXISTS meeting_imports_meeting ON meeting_imports(meeting, status)");
    this.d.sql.exec(`
      CREATE TABLE IF NOT EXISTS meeting_enhance (
        meeting TEXT PRIMARY KEY, status TEXT NOT NULL, result TEXT, error TEXT, started INTEGER NOT NULL, finished INTEGER
      )`);
    this.d.sql.exec(`
      CREATE TABLE IF NOT EXISTS meeting_calls (
        meeting TEXT PRIMARY KEY, org TEXT NOT NULL, channel TEXT NOT NULL, call TEXT NOT NULL, state TEXT NOT NULL,
        stopped INTEGER NOT NULL, next_try INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, result TEXT
      )`);
    this.d.sql.exec(`
      CREATE TABLE IF NOT EXISTS meeting_local_transcripts (
        meeting TEXT PRIMARY KEY, content TEXT NOT NULL
      )`);
  }

  private ensureLocalTranscriptTable() {
    this.d.sql.exec(`
      CREATE TABLE IF NOT EXISTS meeting_local_transcripts (
        meeting TEXT PRIMARY KEY, content TEXT NOT NULL
      )`);
  }

  private isLocalInput(input: MeetingInput): boolean {
    return !!input.local || !!input.localNoteId || !!input.localNotePath || !!this.d.localLibrary?.();
  }

  private isLocalRow(r: MeetingRow): boolean {
    return !!this.info(r).local;
  }

  private readLocalTranscript(r: MeetingRow): string {
    this.ensureLocalTranscriptTable();
    const row = this.rows<{ content: string }>("SELECT content FROM meeting_local_transcripts WHERE meeting = ?", r.id)[0];
    if (row) return row.content;
    const info = this.info(r);
    const lang = this.d.settings().lang ?? "zh";
    const init = transcriptNoteContent(info, (info.notePath ?? info.title).replace(/\.md$/i, ""), lang);
    this.d.sql.exec("INSERT OR REPLACE INTO meeting_local_transcripts (meeting, content) VALUES (?, ?)", r.id, init);
    return init;
  }

  private writeLocalTranscript(meetingId: string, content: string) {
    this.ensureLocalTranscriptTable();
    this.d.sql.exec("INSERT OR REPLACE INTO meeting_local_transcripts (meeting, content) VALUES (?, ?)", meetingId, content);
  }

  // MARK: 整理笔记（后台任务）

  /// 开始整理（已经在整理就接上那一次）。不跟着请求取消：客户端断开了也做完，结果存在 meeting_enhance 里
  enhanceJob(id: string, content: string | null | undefined, defer: (p: Promise<unknown>) => void) {
    id = id.toUpperCase();
    const cur = this.jobs.get(id);
    if (cur) return cur;
    const listeners = new Set<(e: StreamEvent) => void>();
    this.d.sql.exec("INSERT OR REPLACE INTO meeting_enhance (meeting, status, result, error, started, finished) VALUES (?, 'running', NULL, NULL, ?, NULL)", id, Date.now());
    const ctrl = new AbortController();
    const stop = (why: string) => { if (!ctrl.signal.aborted) ctrl.abort(new MeetingError(why, 504)); };
    let idle: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (idle !== undefined) clearTimeout(idle);
      idle = setTimeout(() => stop("模型很久没有回应，已停止整理，请重试"), this.enhanceIdleMs);
    };
    const total = setTimeout(() => stop("整理用时太长，已停止，请重试"), this.enhanceTotalMs);
    arm();
    // 模型不理会取消时也按时结束
    const aborted = new Promise<never>((_, reject) => ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason), { once: true }));
    // 每一步最新的进度（读了多少转写稿、想了多少字）
    const progress = new Map<string, EnhanceProgress>();
    let written = "";
    // 模型在思考（没有正文）也算有回应，不按「很久没有回应」停下
    const send = (e: StreamEvent) => {
      arm();
      if ("meta" in e) progress.set((e.meta as EnhanceProgress).step, e.meta as EnhanceProgress);
      if ("delta" in e) written += e.delta;
      for (const l of listeners) l(e);
    };
    const promise = Promise.race([this.enhance(id, send, ctrl.signal, content), aborted])
      .finally(() => { if (idle !== undefined) clearTimeout(idle); clearTimeout(total); });
    const job: EnhanceJob = {
      listeners, promise, abort: () => stop("已取消"),
      replay: (emit) => { for (const p of progress.values()) emit({ meta: p }); if (written) emit({ delta: written }); },
    };
    this.jobs.set(id, job);
    const finish = (ok: boolean, result: string | null, error: string | null) => {
      if (this.jobs.get(id) === job) this.jobs.delete(id);
      // 用户点了取消：结果不要了，也不推送（记录在取消时已经删掉，可能已经开始了新的一次）
      if (job.discarded) return;
      this.d.sql.exec("UPDATE meeting_enhance SET status = ?, result = ?, error = ?, finished = ? WHERE meeting = ?", ok ? "done" : "failed", result, error, Date.now(), id);
      this.d.changed(id);
      // 没有客户端在等（锁屏、切走、关了网页）：推送
      const r = this.row(id);
      if (!listeners.size && r) {
        const info = this.info(r);
        if (info.local) {
          this.d.notify?.(ok ? "会议笔记整理好了" : "会议笔记没有整理成", ok ? r.title : `${r.title}：${error}`, info.notePath ?? "");
        } else {
          const note = this.d.notes.find({ id: r.note_id });
          if (note && !note.deleted) this.d.notify?.(ok ? "会议笔记整理好了" : "会议笔记没有整理成", ok ? r.title : `${r.title}：${error}`, note.path);
        }
      }
    };
    defer(promise.then((r) => finish(true, r, null), (e) => finish(false, null, e instanceof Error ? e.message : String(e))));
    return job;
  }

  /// 最近一次整理的状态和结果（客户端断开后回来取）
  enhanceState(id: string): EnhanceState {
    id = id.toUpperCase();
    const r = this.rows<{ status: string; result: string | null; error: string | null; started: number; finished: number | null }>(
      "SELECT status, result, error, started, finished FROM meeting_enhance WHERE meeting = ?", id)[0];
    if (!r) return { status: "none" };
    if (r.status === "running") {
      // 服务重启过，那次整理没做完
      if (!this.jobs.has(id)) return { status: "failed", error: "整理中断了，请重新生成", finished: r.started };
      return { status: "running", started: r.started };
    }
    if (r.status === "done" && r.result) return { status: "done", result: JSON.parse(r.result), finished: r.finished ?? r.started };
    return { status: "failed", error: r.error ?? "整理失败", finished: r.finished ?? r.started };
  }

  /// 接受、放弃了结果，或者取消了正在做的整理：清掉（正在做的停掉，结果丢掉，不推送）
  clearEnhance(id: string) {
    id = id.toUpperCase();
    const job = this.jobs.get(id);
    if (job) {
      // 取消正在做的：停掉模型请求，马上让出位置（再点整理是新的一次，不接回卡住的那次）
      job.discarded = true;
      this.jobs.delete(id);
      job.abort();
    }
    this.d.sql.exec("DELETE FROM meeting_enhance WHERE meeting = ?", id);
  }

  private rows<T extends Record<string, SqlStorageValue>>(q: string, ...args: unknown[]): T[] {
    return this.d.sql.exec<T>(q, ...args).toArray();
  }
  private row(id: string): MeetingRow | null { return this.rows<MeetingRow>("SELECT * FROM meetings WHERE id = ?", id)[0] ?? null; }

  private notePath(id: string): string | null {
    const row = this.rows<{ path: string; deleted: number }>("SELECT path, deleted FROM notes WHERE id = ?", id)[0];
    return row && !row.deleted ? row.path : null;
  }

  private view(r: MeetingRow): Meeting {
    const c = this.rows<{ status: string; n: number; ms: number }>(
      `SELECT status, COUNT(*) AS n, COALESCE(SUM(duration), 0) AS ms FROM meeting_chunks c WHERE meeting = ? AND ${COUNTED} GROUP BY status`, r.id);
    const count = (s: string) => c.find((x) => x.status === s)?.n ?? 0;
    const last = this.rows<{ t: number | null }>("SELECT MAX(at + duration) AS t FROM meeting_chunks WHERE meeting = ?", r.id)[0]?.t ?? null;
    const info = this.info(r);
    return {
      id: r.id, eventKey: r.event_key, title: r.title, start: r.start,
      noteId: r.note_id, notePath: info.local ? (info.notePath ?? null) : this.notePath(r.note_id),
      transcriptId: r.transcript_id, transcriptPath: info.local ? (info.transcriptPath ?? null) : this.notePath(r.transcript_id),
      ...(info.local ? { local: true } : {}),
      // recordedMs：已经转写出来的时长（还在转写、没转写成的不算）；retryable：没转写成、录音还在、可以重新转写的段
      chunks: { pending: count("pending"), done: count("done"), failed: count("failed"), recordedMs: c.find((x) => x.status === "done")?.ms ?? 0,
        retryable: this.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM meeting_chunks c WHERE meeting = ? AND ${COUNTED} AND status = 'failed' AND r2_key IS NOT NULL`, r.id)[0]?.n ?? 0 },
      captions: info.captions ?? null,
      lastAt: last,
      imports: {
        pending: this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM meeting_imports WHERE meeting = ? AND status = 'pending'", r.id)[0]?.n ?? 0,
        failed: this.rows<{ name: string; error: string | null }>("SELECT name, error FROM meeting_imports WHERE meeting = ? AND status = 'failed' ORDER BY created", r.id)
          .map((x) => ({ name: x.name, error: x.error ?? "" })),
      },
    };
  }

  list(): Meeting[] {
    const list = this.rows<MeetingRow>("SELECT * FROM meetings ORDER BY COALESCE(start, created) DESC LIMIT 500");
    if (!list.length) return [];
    const infos = new Map(list.map((r) => [r.id, this.info(r)]));
    const ids = list.map((r) => r.id);
    const placeholders = (n: number) => Array(n).fill("?").join(",");
    const noteIds = [...new Set(list.filter((r) => !infos.get(r.id)?.local).flatMap((r) => [r.note_id, r.transcript_id]).filter(Boolean))];
    const paths = new Map<string, string>();
    // Durable Object SQLite 单条语句最多绑定 100 个参数，按 80 条分批留出安全余量。
    const BATCH = 80;
    for (let i = 0; i < noteIds.length; i += BATCH) {
      const slice = noteIds.slice(i, i + BATCH);
      for (const n of this.rows<{ id: string; path: string }>(
        `SELECT id, path FROM notes WHERE deleted = 0 AND id IN (${placeholders(slice.length)})`, ...slice,
      )) paths.set(n.id, n.path);
    }
    const chunkMap = new Map<string, { pending: number; done: number; failed: number; recordedMs: number; retryable: number }>();
    const lastMap = new Map<string, number | null>();
    const impPending = new Map<string, number>();
    const impFailed = new Map<string, { name: string; error: string }[]>();
    for (let i = 0; i < ids.length; i += BATCH) {
      const slice = ids.slice(i, i + BATCH);
      const ph = placeholders(slice.length);
      for (const c of this.rows<{ meeting: string; status: string; n: number; ms: number; retryable: number }>(
        `SELECT meeting, status, COUNT(*) AS n, COALESCE(SUM(duration), 0) AS ms,
          SUM(CASE WHEN status = 'failed' AND r2_key IS NOT NULL THEN 1 ELSE 0 END) AS retryable
         FROM meeting_chunks c WHERE ${COUNTED} AND meeting IN (${ph}) GROUP BY meeting, status`, ...slice,
      )) {
        const st = chunkMap.get(c.meeting) ?? { pending: 0, done: 0, failed: 0, recordedMs: 0, retryable: 0 };
        if (c.status === "pending") st.pending = c.n;
        else if (c.status === "done") { st.done = c.n; st.recordedMs = c.ms; }
        else if (c.status === "failed") { st.failed = c.n; st.retryable = c.retryable; }
        chunkMap.set(c.meeting, st);
      }
      for (const l of this.rows<{ meeting: string; t: number | null }>(
        `SELECT meeting, MAX(at + duration) AS t FROM meeting_chunks WHERE meeting IN (${ph}) GROUP BY meeting`, ...slice,
      )) lastMap.set(l.meeting, l.t);
      for (const p of this.rows<{ meeting: string; n: number }>(
        `SELECT meeting, COUNT(*) AS n FROM meeting_imports WHERE status = 'pending' AND meeting IN (${ph}) GROUP BY meeting`, ...slice,
      )) impPending.set(p.meeting, p.n);
      for (const f of this.rows<{ meeting: string; name: string; error: string | null }>(
        `SELECT meeting, name, error FROM meeting_imports WHERE status = 'failed' AND meeting IN (${ph}) ORDER BY created`, ...slice,
      )) {
        const arr = impFailed.get(f.meeting) ?? [];
        arr.push({ name: f.name, error: f.error ?? "" });
        impFailed.set(f.meeting, arr);
      }
    }
    return list.map((r) => {
      const info = infos.get(r.id)!;
      return {
        id: r.id, eventKey: r.event_key, title: r.title, start: r.start,
        noteId: r.note_id, notePath: info.local ? (info.notePath ?? null) : (paths.get(r.note_id) ?? null),
        transcriptId: r.transcript_id, transcriptPath: info.local ? (info.transcriptPath ?? null) : (paths.get(r.transcript_id) ?? null),
        ...(info.local ? { local: true } : {}),
        chunks: chunkMap.get(r.id) ?? { pending: 0, done: 0, failed: 0, recordedMs: 0, retryable: 0 },
        captions: info.captions ?? null,
        lastAt: lastMap.get(r.id) ?? null,
        imports: { pending: impPending.get(r.id) ?? 0, failed: impFailed.get(r.id) ?? [] },
      };
    });
  }

  get(id: string): Meeting {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    return this.view(r);
  }

  private info(r: MeetingRow): StoredMeetingInfo { return JSON.parse(r.info) as StoredMeetingInfo; }

  /// 这个会议显示不显示实时字幕（null：跟着设置）
  setCaptions(id: string, on: boolean | null): Meeting {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    const info = this.info(r);
    if (on === null) delete info.captions; else info.captions = on;
    this.d.sql.exec("UPDATE meetings SET info = ? WHERE id = ?", JSON.stringify(info), r.id);
    this.d.changed(r.id);
    return this.view(this.row(r.id)!);
  }

  private today(): string {
    const p = nowParts(this.d.timeZone());
    return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  }

  private localParts(ms: number) { return nowParts(this.d.timeZone(), new Date(ms)); }
  private ymd(ms: number) { const p = this.localParts(ms); return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`; }
  private hm(ms: number) { const p = this.localParts(ms); return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`; }

  /// 新建（或找到已有的）会议：同一个日程只建一次；按日程找不到时，同标题、同开始时间的也算同一场（手机和网页的日程 ID 不一样）
  async open(input: MeetingInput, device: string | null): Promise<{ meeting: Meeting; created: boolean }> {
    if (this.isLocalInput(input)) return this.openBatch(input, device);
    return this.d.notes.publishChanges(() => this.openBatch(input, device));
  }

  private async openBatch(input: MeetingInput, device: string | null): Promise<{ meeting: Meeting; created: boolean }> {
    const isLocal = this.isLocalInput(input);
    const reqNoteId = (input.localNoteId ?? input.noteId)?.trim() || null;
    const reqNotePath = (input.localNotePath ?? input.notePath)?.trim() || null;
    if (!isLocal && input.expectedRev!==undefined && (!input.noteId || !this.d.notes.matchesVersions({[input.noteId]:input.expectedRev})))
      throw new MeetingError("笔记已变化，请重新选择",409);
    const key = input.eventKey?.trim() || null;
    if (!isLocal && !input.noteId && input.notePath) {
      const n = this.d.notes.find({ path: input.notePath });
      if (!n || n.deleted) throw new MeetingError("笔记还没同步到服务器，稍后再试", 404);
      input = { ...input, noteId: n.id };
    }
    const start = Number.isFinite(Number(input.start)) && input.start ? Number(input.start) : null;
    const title = (input.title ?? "").trim().slice(0, 120);
    if (key) {
      const r = this.rows<MeetingRow>("SELECT * FROM meetings WHERE event_key = ?", key)[0];
      if (r && isLocal && this.isLocalRow(r) && reqNoteId && reqNotePath) {
        // 仅在客户端核实旧笔记已不存在后重新绑定，不丢弃录音、转写和任务。
        const nextId = reqNoteId.toUpperCase();
        const replaceId = input.replaceLocalNoteId?.trim().toUpperCase();
        if (nextId !== r.note_id && replaceId !== r.note_id) {
          throw new MeetingError("会议笔记已变化，请刷新后重试", 409);
        }
        const info = this.info(r);
        if (nextId !== r.note_id || info.notePath !== reqNotePath) {
          this.d.sql.exec("UPDATE meetings SET note_id=?,info=? WHERE id=?", nextId,
            JSON.stringify({...info,notePath:reqNotePath}), r.id);
          this.d.changed(r.id);
        }
        return {meeting:this.view(this.row(r.id)!), created:false};
      }
      if (r && this.alive(r)) return { meeting: this.view(r), created: false };
      if (r) this.d.sql.exec("DELETE FROM meetings WHERE id = ?", r.id); // 两篇笔记都删了：重新建
    }
    const lookupNoteId = isLocal ? reqNoteId : input.noteId?.trim() || null;
    if (lookupNoteId) {
      const r = this.rows<MeetingRow>("SELECT * FROM meetings WHERE note_id = ?", lookupNoteId.toUpperCase())[0];
      if (r) return { meeting: await this.ensureTranscript(r, device), created: false };
    }
    // 本机有明确的笔记 ID。同一分钟同名的临时会议也可能是两篇不同笔记。
    if (!isLocal && start && title) {
      const r = this.rows<MeetingRow>("SELECT * FROM meetings WHERE title = ? AND start BETWEEN ? AND ?", title, start - 60_000, start + 60_000)[0];
      if (r && this.alive(r)) return { meeting: this.view(r), created: false };
    }

    const s = this.d.settings();
    const when = start ?? Date.now();
    const date = input.allDay || !start ? (start ? this.ymd(start) : this.today()) : this.ymd(start);
    const time = start && !input.allDay ? `${this.hm(start)}${input.end ? `–${this.hm(Number(input.end))}` : ""}` : null;
    const lang = s.lang ?? "zh";
    const folder = s.meetingFolder;
    const link = (p: string) => p.replace(/\.md$/i, "");

    if (isLocal) {
      const name = title || reqNotePath?.split("/").pop()?.replace(/\.md$/i, "") || `${lang === "en" ? "Meeting" : "会议"} ${this.hm(when)}`;
      const baseInfo: MeetingInfo = {
        title: name, date, time, event: key && !input.speakers ? name : null,
        calendar: input.calendar?.trim() || null, location: input.location?.trim() || null,
        attendees: (input.attendees ?? []).map((a) => String(a).trim()).filter(Boolean).slice(0, 50),
        ...(input.speakers ? { speakers: input.speakers } : {}),
      };
      const people = (Array.isArray(input.people) && input.people.length
        ? input.people.map((p) => ({ name: typeof p?.name === "string" ? p.name.trim() || null : null, email: typeof p?.email === "string" ? p.email.trim() || null : null }))
        : baseInfo.attendees.map(parseAddress)).filter((p) => p.name || p.email).slice(0, 50);
      if (!baseInfo.attendees.length) baseInfo.attendees = people.map((p) => p.name || p.email!.split("@")[0]);
      const noteId = (reqNoteId ?? crypto.randomUUID()).toUpperCase();
      const transcriptId = (input.transcriptNoteId?.trim() || crypto.randomUUID()).toUpperCase();
      const notePath = reqNotePath || `${folder}/${date} ${fileName(name)}.md`;
      const trPath = input.transcriptPath?.trim() || `${folder}/${this.transcriptsDir(folder)}/${date} ${fileName(name)} · ${lang === "en" ? "Transcript" : "转写"}.md`;
      const storedInfo: StoredMeetingInfo = { ...baseInfo, local: true, notePath, transcriptPath: trPath };
      const id = crypto.randomUUID().toUpperCase();
      this.d.sql.exec(
        "INSERT INTO meetings (id, note_id, transcript_id, event_key, title, start, info, rec_start, created) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
        id, noteId, transcriptId, key, name, start, JSON.stringify(storedInfo), Date.now(),
      );
      this.writeLocalTranscript(id, transcriptNoteContent(baseInfo, link(notePath), lang));
      return { meeting: this.view(this.row(id)!), created: true };
    }

    const existing = input.noteId ? this.d.notes.find({ id: input.noteId }) : null;
    if (input.noteId && (!existing || existing.deleted || existing.kind !== "md")) throw new MeetingError("笔记不存在", 404);
    const name = title || existing?.title || `${lang === "en" ? "Meeting" : "会议"} ${this.hm(when)}`;
    const info: MeetingInfo = {
      title: name, date, time, event: key && !input.speakers ? name : null,
      calendar: input.calendar?.trim() || null, location: input.location?.trim() || null,
      attendees: (input.attendees ?? []).map((a) => String(a).trim()).filter(Boolean).slice(0, 50),
      ...(input.speakers ? { speakers: input.speakers } : {}),
    };
    const people = (Array.isArray(input.people) && input.people.length
      ? input.people.map((p) => ({ name: typeof p?.name === "string" ? p.name.trim() || null : null, email: typeof p?.email === "string" ? p.email.trim() || null : null }))
      : info.attendees.map(parseAddress)).filter((p) => p.name || p.email).slice(0, 50);
    if (!info.attendees.length) info.attendees = people.map((p) => p.name || p.email!.split("@")[0]);
    // 会议笔记里认得出的参会人写成 [[人]]，再记下涉及的组织（人页、组织页的往来记录就能列出这场会）
    const linked = typeof this.d.notes.entities === "function" ? linkAttendees(this.d.notes.entities(), people) : { attendees: info.attendees, orgs: [] };
    const notePath = existing ? existing.path : this.d.notes.freePath(folder, `${date} ${fileName(name)}`);
    const trPath = this.d.notes.freePath(`${folder}/${this.transcriptsDir(folder)}`, `${date} ${fileName(name)} · ${lang === "en" ? "Transcript" : "转写"}`);

    const tr = await this.d.notes.saveMd({ path: trPath, baseRev: 0, content: transcriptNoteContent(info, link(notePath), lang) }, device);
    let noteId: string;
    if (existing) {
      noteId = existing.id;
      const content = addTranscriptProp(existing.content ?? "", link(trPath));
      if (content !== existing.content) await this.d.notes.saveMd({ id: existing.id, path: existing.path, baseRev: existing.rev, content }, device);
    } else {
      noteId = (await this.d.notes.saveMd({ path: notePath, baseRev: 0, content: meetingNoteContent({ ...info, attendees: linked.attendees }, link(trPath), lang, linked.orgs) }, device)).note.id;
    }
    const id = crypto.randomUUID().toUpperCase();
    this.d.sql.exec(
      "INSERT INTO meetings (id, note_id, transcript_id, event_key, title, start, info, rec_start, created) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
      id, noteId, tr.note.id, key, name, start, JSON.stringify(info), Date.now(),
    );
    return { meeting: this.view(this.row(id)!), created: true };
  }

  /// 会议文件夹下放转写稿的子文件夹：英文账号是 Transcripts，已有「转写」时接着用它（notes/lang.ts 的 localName）
  private transcriptsDir(meetingFolder: string): string {
    return this.d.notes.folder?.("transcripts", meetingFolder) ?? "转写";
  }

  /// 转写稿里的说话人（按账号语言：我 / 对方，Me / Others）
  private speaker(r: MeetingRow, track: string): string | null {
    const n = this.info(r).speakers ?? speakerNames(this.d.settings().lang ?? "zh");
    return track === "me" ? n.me : track === "others" ? n.others : null;
  }

  private alive(r: MeetingRow): boolean {
    if (this.isLocalRow(r)) return true;
    const n = this.d.notes.find({ id: r.note_id });
    return !!n && !n.deleted;
  }

  /// 转写稿被删了：重新建一篇（本机知识库模式只维护服务端转写缓冲，不创建云端笔记）
  private async ensureTranscript(r: MeetingRow, device: string | null): Promise<Meeting> {
    if (this.isLocalRow(r)) {
      this.readLocalTranscript(r);
      return this.view(r);
    }
    const tr = this.d.notes.find({ id: r.transcript_id });
    if (tr && !tr.deleted) return this.view(r);
    const info = this.info(r);
    const note = this.d.notes.find({ id: r.note_id });
    const s = this.d.settings();
    const lang = s.lang ?? "zh";
    const path = this.d.notes.freePath(`${s.meetingFolder}/${this.transcriptsDir(s.meetingFolder)}`, `${info.date} ${fileName(info.title)} · ${lang === "en" ? "Transcript" : "转写"}`);
    const res = await this.d.notes.saveMd({ path, baseRev: 0, content: transcriptNoteContent(info, (note?.path ?? "").replace(/\.md$/i, ""), lang) }, device);
    this.d.sql.exec("UPDATE meetings SET transcript_id = ? WHERE id = ?", res.note.id, r.id);
    return this.view(this.row(r.id)!);
  }

  // MARK: 录音分段

  async addChunk(id: string, p: { session: string; track: string; seq: number; at: number; start: number; duration: number }, audio: Uint8Array, type: string): Promise<{ status: string }> {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    if (!/^[\w-]{1,64}$/.test(p.session)) throw new MeetingError("session 不合法");
    if (!(p.track in TRACKS)) throw new MeetingError("track 只能是 me、others、room");
    if (!Number.isInteger(p.seq) || p.seq < 0 || !Number.isFinite(p.at) || p.at <= 0) throw new MeetingError("seq、at 不合法");
    if (!audio.byteLength) throw new MeetingError("录音是空的");
    if (audio.byteLength > MAX_CHUNK) throw new MeetingError("一段录音超过 25 MB", 413);
    const dup = this.rows<ChunkRow>("SELECT * FROM meeting_chunks WHERE meeting = ? AND session = ? AND track = ? AND seq = ?", r.id, p.session, p.track, p.seq)[0];
    if (dup) return { status: dup.status }; // 客户端重传
    // 时间从第一次开始录音算起
    let recStart = r.rec_start;
    if (recStart == null) {
      recStart = Number.isFinite(p.start) && p.start > 0 && p.start <= p.at ? p.start : p.at;
      this.d.sql.exec("UPDATE meetings SET rec_start = ? WHERE id = ?", recStart, r.id);
    }
    const key = `${this.d.blobPrefix()}${r.id}/${p.session}-${p.track}-${String(p.seq).padStart(5, "0")}`;
    await this.d.bucket.put(key, audio, { httpMetadata: { contentType: type } });
    this.d.sql.exec(
      `INSERT OR IGNORE INTO meeting_chunks (meeting, session, track, seq, at, duration, r2_key, type, status, attempts, next_try)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0)`,
      r.id, p.session, p.track, p.seq, Math.round(p.at), Math.max(0, Math.round(p.duration || 0)), key, type,
    );
    // 断网后补传上来的通话录音：纪要已经整理过的，带上这一段重新整理
    this.d.sql.exec("UPDATE meeting_calls SET state = 'waiting', attempts = 0, next_try = ? WHERE meeting = ? AND state != 'waiting' AND ? <= stopped + 5000", Date.now() + CALL_SETTLE, r.id, Math.round(p.at));
    return { status: "pending" };
  }

  /// 按到达时间顺序转写到期的段（一次只跑一个，避免同时打满识别服务）
  async pump(signal: AbortSignal = new AbortController().signal): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        const c = this.rows<ChunkRow>("SELECT * FROM meeting_chunks WHERE status = 'pending' AND next_try <= ? ORDER BY session LIKE 'imp-%', at, track LIMIT 1", Date.now())[0];
        if (!c) break;
        // 「我」这一段要拿同一时间「对方」的话去掉回声：对方的先转写；对方那一段还没传上来时等一会儿
        if (c.track === "me") {
          const first = this.rows<ChunkRow>(
            `SELECT * FROM meeting_chunks WHERE meeting = ? AND session = ? AND track = 'others' AND status = 'pending' AND next_try <= ?
             AND at < ? AND at + duration > ? ORDER BY at LIMIT 1`, c.meeting, c.session, Date.now(), c.at + c.duration + ECHO_PAD, c.at - ECHO_PAD)[0];
          if (first) { await this.process(first, signal); continue; }
          const wait = this.echoWait(c);
          if (wait) { this.d.sql.exec("UPDATE meeting_chunks SET next_try = ? WHERE meeting = ? AND session = ? AND track = ? AND seq = ?", wait, c.meeting, c.session, c.track, c.seq); continue; }
        }
        await this.process(c, signal);
      }
    } finally {
      this.busy = false;
    }
    const next = this.rows<{ t: number | null }>("SELECT MIN(next_try) AS t FROM meeting_chunks WHERE status = 'pending'")[0]?.t;
    if (next != null) this.d.wakeAt(next);
  }

  /// 「对方」那一路还没录到这一段结束的时候（那一段还没传上来）：等到什么时候；不用等返回 null。
  /// 对方一直没说话时客户端不传静音段，所以最多等到这一段结束后 ECHO_WAIT
  private echoWait(c: ChunkRow): number | null {
    const end = c.at + c.duration;
    const until = end + ECHO_WAIT;
    if (c.attempts > 0 || Date.now() >= until) return null;
    // 通话已经停止记录：对方不会再有新的声音，只等最后几段传完
    const stopped = this.rows<{ stopped: number }>("SELECT stopped FROM meeting_calls WHERE meeting = ?", c.meeting)[0]?.stopped;
    if (stopped && stopped >= end) return Date.now() >= stopped + CALL_SETTLE ? null : stopped + CALL_SETTLE;
    const later = this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM meeting_chunks WHERE meeting = ? AND session = ? AND track = 'others' AND at + duration >= ?",
      c.meeting, c.session, end)[0]?.n ?? 0;
    return later ? null : until;
  }

  /// 同一时间「对方」已经转写出来的话
  private othersText(c: ChunkRow): string {
    return this.rows<{ text: string | null }>(
      `SELECT text FROM meeting_chunks WHERE meeting = ? AND session = ? AND track = 'others' AND status = 'done'
       AND at < ? AND at + duration > ? ORDER BY at`, c.meeting, c.session, c.at + c.duration + ECHO_PAD, c.at - ECHO_PAD)
      .map((x) => x.text ?? "").join("\n");
  }

  private async process(c: ChunkRow, signal: AbortSignal) {
    const r = this.row(c.meeting);
    const where = "meeting = ? AND session = ? AND track = ? AND seq = ?";
    const ids = [c.meeting, c.session, c.track, c.seq];
    if (!r) { this.d.sql.exec(`DELETE FROM meeting_chunks WHERE ${where}`, ...ids); return; }
    const ms = Math.max(0, c.at - (r.rec_start ?? c.at));
    const lang = this.d.settings().lang === "en" ? "en" : "zh";
    let line: string;
    try {
      // 读录音也算在这一次里：读不出来（存储一时出错）同样记失败次数，不会每次都卡在这一段、别的段也转不了
      const obj = c.r2_key ? await this.d.bucket.get(c.r2_key) : null;
      if (!obj) {
        this.d.sql.exec(`UPDATE meeting_chunks SET status = 'failed', error = '录音文件不见了', done_at = ? WHERE ${where}`, Date.now(), ...ids);
        this.d.changed(r.id);
        return;
      }
      const info = this.info(r);
      const prevTail = this.rows<{ text: string | null }>(
        `SELECT text FROM meeting_chunks WHERE meeting = ? AND session = ? AND track = ? AND status = 'done' AND seq < ? AND text IS NOT NULL AND text != ''
         ORDER BY seq DESC LIMIT 1`, c.meeting, c.session, c.track, c.seq)[0]?.text?.trim().slice(-100) || undefined;
      const text = this.fix((await this.d.transcribe(new Uint8Array(await obj.arrayBuffer()), c.type, [info.title, ...info.attendees], signal, prevTail)).trim());
      line = c.track === "me" ? removeEcho(text, this.othersText(c)) : text;
      // 先写进转写稿，写好了才算这一段完成（写失败按失败重试，不会显示完成了却没有字）
      if (line && !isSpeechNoise(line)) await this.appendLines(r, [{ ms, speaker: this.speaker(r, c.track), text: line }]);
      this.d.sql.exec(`UPDATE meeting_chunks SET status = 'done', text = ?, error = NULL, done_at = ? WHERE ${where}`, text, Date.now(), ...ids);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const attempts = c.attempts + 1;
      if (attempts < MAX_ATTEMPTS && transient(e)) {
        this.d.sql.exec(`UPDATE meeting_chunks SET attempts = ?, error = ?, next_try = ? WHERE ${where}`, attempts, msg, Date.now() + 30_000 * 2 ** (attempts - 1), ...ids);
      } else {
        // 重试也没用的错（识别服务没配置、选的是设备上识别……）马上报，不白等几分钟；录音留着，改好设置后可以重新转写
        this.d.sql.exec(`UPDATE meeting_chunks SET status = 'failed', attempts = ?, error = ?, done_at = ? WHERE ${where}`, attempts, msg, Date.now(), ...ids);
        try { await this.appendLines(r, [{ ms, speaker: this.speaker(r, c.track), text: failedLineText(lang, msg) }]); } catch (e2) { console.error("meeting failed line", e2); }
      }
      this.d.changed(r.id);
      return;
    }
    // 对方这一段好了：在等它的「我」不用再等
    if (c.track === "others") {
      this.d.sql.exec("UPDATE meeting_chunks SET next_try = 0 WHERE meeting = ? AND session = ? AND track = 'me' AND status = 'pending' AND attempts = 0 AND at < ?",
        c.meeting, c.session, c.at + c.duration + ECHO_PAD);
    }
    if (this.d.settings().audioRetention === 0) await this.dropAudio(c);
    this.d.changed(r.id);
  }

  /// 重新转写没转写成的段（录音还在的）：去掉转写稿里「没能转写」那行，排进队列
  async retryFailed(id: string): Promise<{ queued: number }> {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    const failed = this.rows<ChunkRow>("SELECT * FROM meeting_chunks WHERE meeting = ? AND status = 'failed' AND r2_key IS NOT NULL", r.id);
    if (!failed.length) return { queued: 0 };
    const failedMs = failed.map((c) => Math.max(0, c.at - (r.rec_start ?? c.at)));
    if (this.isLocalRow(r)) {
      const cur = this.readLocalTranscript(r);
      const next = dropFailedLines(cur, failedMs);
      if (next !== cur) this.writeLocalTranscript(r.id, next);
    } else {
      const tr = this.d.notes.find({ id: r.transcript_id });
      if (tr && !tr.deleted) {
        const next = dropFailedLines(tr.content ?? "", failedMs);
        if (next !== tr.content) {
          const res = await this.d.notes.saveMd({ id: tr.id, path: tr.path, baseRev: tr.rev, content: next }, "转写");
          if (!res.conflict) this.d.notes.notify();
        }
      }
    }
    this.d.sql.exec("UPDATE meeting_chunks SET status = 'pending', attempts = 0, next_try = 0, error = NULL, done_at = NULL WHERE meeting = ? AND status = 'failed' AND r2_key IS NOT NULL", r.id);
    this.d.changed(r.id);
    return { queued: failed.length };
  }

  /// 按确认过的识别纠错替换
  private fix(text: string): string {
    const fixes = (this.d.speechFixes?.() ?? []).filter((f) => f.confirmed);
    return fixes.length ? applySpeechFixes(text, fixes) : text;
  }

  private async dropAudio(c: ChunkRow) {
    if (!c.r2_key) return;
    try { await this.d.bucket.delete(c.r2_key); } catch (e) { console.error("meeting audio delete", e); return; }
    this.d.sql.exec("UPDATE meeting_chunks SET r2_key = NULL WHERE meeting = ? AND session = ? AND track = ? AND seq = ?", c.meeting, c.session, c.track, c.seq);
  }

  /// 按时间插进转写稿（转写稿被删了就重建；本机知识库模式写到服务端转写缓冲）
  private async appendLines(r: MeetingRow, lines: TranscriptLine[]) {
    if (this.isLocalRow(r)) {
      const cur = this.readLocalTranscript(r);
      this.writeLocalTranscript(r.id, insertLines(cur, lines));
      return;
    }
    await this.ensureTranscript(r, "转写");
    const id = this.row(r.id)!.transcript_id;
    for (let i = 0; i < 3; i++) {
      const tr = this.d.notes.find({ id });
      if (!tr || tr.deleted) return;
      const res = await this.d.notes.saveMd({ id: tr.id, path: tr.path, baseRev: tr.rev, content: insertLines(tr.content ?? "", lines) }, "转写");
      if (!res.conflict) { this.d.notes.notify(); return; }
    }
    throw new MeetingError("转写稿一直在被修改，没能写进去", 503);
  }

  // MARK: 定时：重试、按保留期删录音

  nextDueAt(): number | null {
    const a = this.rows<{ t: number | null }>("SELECT MIN(next_try) AS t FROM meeting_chunks WHERE status = 'pending'")[0]?.t ?? null;
    const b = this.rows<{ t: number | null }>("SELECT MIN(next_try) AS t FROM meeting_imports WHERE status = 'pending'")[0]?.t ?? null;
    const c = this.rows<{ t: number | null }>("SELECT MIN(next_try) AS t FROM meeting_calls WHERE state != 'done'")[0]?.t ?? null;
    const due = [a, b, c].filter((x): x is number => x != null);
    return due.length ? Math.min(...due) : null;
  }

  // MARK: 团队通话的纪要

  /// 停止记录了（录制人点了停止、挂断、断线，或通话结束）：等转写做完就整理、分享。重复通知没有副作用
  finishCall(id: string, call: { org: string; channel: string; call: string; stopped: number; attendees?: string[] }) {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    // 开始记录以后才加入的人也算参会人
    if (call.attendees?.length) this.d.sql.exec("UPDATE meetings SET info = ? WHERE id = ?", JSON.stringify({ ...this.info(r), attendees: call.attendees.slice(0, 50) }), r.id);
    const at = Date.now() + CALL_SETTLE;
    this.d.sql.exec(
      `INSERT INTO meeting_calls (meeting, org, channel, call, state, stopped, next_try) VALUES (?, ?, ?, ?, 'waiting', ?, ?)
       ON CONFLICT(meeting) DO UPDATE SET state = 'waiting', stopped = excluded.stopped, next_try = excluded.next_try, attempts = 0
       WHERE excluded.stopped > meeting_calls.stopped`,
      r.id, call.org, call.channel, call.call, Math.round(call.stopped), at);
    this.d.wakeAt(at);
  }

  private callJob(id: string): CallNotesJob | undefined {
    return this.rows<CallNotesJob>("SELECT c.*, m.note_id FROM meeting_calls c JOIN meetings m ON m.id = c.meeting WHERE c.meeting = ?", id)[0];
  }

  /// 到期的通话纪要：转写没做完就再等等；做完了整理、存进笔记，再分享
  private runCalls() {
    const now = Date.now();
    for (const { meeting } of this.rows<{ meeting: string }>("SELECT meeting FROM meeting_calls WHERE state != 'done' AND next_try <= ?", now)) {
      const job = this.callJob(meeting);
      if (!job) { this.d.sql.exec("DELETE FROM meeting_calls WHERE meeting = ?", meeting); continue; }
      const pending = this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM meeting_chunks WHERE meeting = ? AND status = 'pending'", meeting)[0]?.n ?? 0;
      if (job.state === "waiting" && pending && now < job.stopped + CALL_WAIT) {
        this.d.sql.exec("UPDATE meeting_calls SET next_try = ? WHERE meeting = ?", now + 5_000, meeting);
        continue;
      }
      // 先占住：服务中途重启时到时间重新做，正在做的不会再做一遍
      this.d.sql.exec("UPDATE meeting_calls SET next_try = ? WHERE meeting = ?", now + CALL_LEASE, meeting);
      const work = this.finishNotes(job).catch((e) => console.error("call notes", e));
      if (this.d.defer) this.d.defer(work);
    }
  }

  private async finishNotes(job: CallNotesJob) {
    // 期间又有补传的录音、又接着记录：这一次的结果不算数，由新的一次写
    const mine = "meeting = ? AND state = ? AND stopped = ? AND next_try = ?";
    const lease = this.callJob(job.meeting)?.next_try ?? 0;
    const key = [job.meeting, job.state, job.stopped, lease];
    let result = job.result as CallNotesResult | null;
    if (job.state === "waiting") {
      result = await this.enhanceCall(job.meeting);
      if (result === "failed" && job.attempts + 1 < CALL_ATTEMPTS) {
        const at = Date.now() + 30_000 * 2 ** job.attempts;
        this.d.sql.exec(`UPDATE meeting_calls SET attempts = attempts + 1, next_try = ? WHERE ${mine}`, at, ...key);
        this.d.wakeAt(at);
        return;
      }
      if (!this.d.sql.exec(`UPDATE meeting_calls SET state = 'sharing', result = ?, attempts = 0 WHERE ${mine} RETURNING meeting`, result, ...key).toArray().length) return;
      key[1] = "sharing";
    }
    try {
      await this.d.callReady?.({ ...job, state: "sharing", result }, result ?? "failed");
      this.d.sql.exec(`UPDATE meeting_calls SET state = 'done' WHERE ${mine}`, ...key);
    } catch (e) {
      console.error("call notes share", e);
      const n = this.callJob(job.meeting)?.attempts ?? 0;
      const at = Date.now() + Math.min(3600_000, 10_000 * 2 ** n);
      this.d.sql.exec(`UPDATE meeting_calls SET attempts = attempts + 1, next_try = ?, state = CASE WHEN attempts >= 20 THEN 'done' ELSE state END WHERE ${mine}`, at, ...key);
      this.d.wakeAt(at);
    }
  }

  /// 整理并直接存进笔记。整理期间笔记被改过：用新的内容再整理一次，不覆盖用户写的
  private async enhanceCall(id: string): Promise<CallNotesResult> {
    for (let i = 0; i < 2; i++) {
      let deferred: Promise<unknown> = Promise.resolve();
      try {
        const out = JSON.parse(await this.enhanceJob(id, undefined, (p) => { deferred = p; }).promise) as { content: string; noteId: string; path: string; baseRev: number };
        await this.d.notes.saveMd({ id: out.noteId, path: out.path, baseRev: out.baseRev, content: out.content, strictRev: true }, "会议纪要");
        this.d.notes.notify();
        return "ready";
      } catch (e) {
        if (e instanceof NoteError && e.status === 409) continue;
        if (e instanceof MeetingError && e.message === NOTHING_TO_ENHANCE) return "empty";
        console.error("call notes enhance", e);
        return "failed";
      } finally {
        await deferred;
        this.clearEnhance(id);
        this.d.changed(id);
      }
    }
    return "failed";
  }

  /// 最早一段录音过了保留期的时间（alarm 按它安排清理）；永久保留或没有录音时为 null
  nextCleanupAt(): number | null {
    const days = this.d.settings().audioRetention;
    if (days < 0) return null;
    const t = this.rows<{ t: number | null }>("SELECT MIN(done_at) AS t FROM meeting_chunks WHERE status != 'pending' AND r2_key IS NOT NULL")[0]?.t ?? null;
    return t == null ? null : Math.max(t + days * DAY, this.lastCleanup + 3600_000);
  }

  async runDue(): Promise<void> {
    await this.splitImports();
    await this.pump();
    this.runCalls();
    if (Date.now() - this.lastCleanup < 3600_000) return;
    this.lastCleanup = Date.now();
    await this.cleanup();
  }

  /// 删掉过了保留期的录音（转写完就删的，补删之前没删掉的）
  async cleanup(now = Date.now()): Promise<number> {
    const days = this.d.settings().audioRetention;
    if (days < 0) return 0;
    const old = this.rows<ChunkRow>(
      `SELECT * FROM meeting_chunks WHERE r2_key IS NOT NULL AND ((status = 'done' AND done_at <= ?) OR (status = 'failed' AND done_at <= ?)) LIMIT 1000`,
      now - days * DAY, now - Math.max(days, FAILED_KEEP_DAYS) * DAY);
    if (!old.length) return 0;
    await this.d.bucket.delete(old.map((c) => c.r2_key!));
    for (const c of old) {
      this.d.sql.exec("UPDATE meeting_chunks SET r2_key = NULL WHERE meeting = ? AND session = ? AND track = ? AND seq = ?", c.meeting, c.session, c.track, c.seq);
    }
    return old.length;
  }

  // MARK: 导入音频

  /// 收下一个音频文件：原样存进 R2，记一条待切分；切分在后台做（splitImports），切好的段走和录音一样的转写流程
  async addAudio(id: string, name: string, type: string, body: Uint8Array | ReadableStream, size: number, maxMB = DEFAULT_AUDIO_IMPORT_MB): Promise<{ id: string; status: string }> {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? "").toLowerCase();
    const t = AUDIO_EXT[ext] ?? (/^(audio|video)\//.test(type) ? type : "");
    if (!t) throw new MeetingError("支持 mp3、m4a、wav、aac、ogg、webm、flac、amr 等音频文件", 415);
    if (!size) throw new MeetingError("文件是空的");
    if (size > maxMB * 1024 * 1024) throw new MeetingError(`音频超过 ${maxMB} MB`, 413);
    const imp = `imp-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const key = `${this.d.blobPrefix()}${r.id}/${imp}.${ext || "audio"}`;
    await this.d.bucket.put(key, body, { httpMetadata: { contentType: t } });
    this.d.sql.exec(
      "INSERT INTO meeting_imports (id, meeting, name, key, type, size, status, attempts, next_try, created) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?)",
      imp, r.id, name.slice(0, 200) || "audio", key, t, size, Date.now(),
    );
    this.d.changed(r.id);
    return { id: imp, status: "pending" };
  }

  /// 切分待处理的导入（一次一个）；切好后插入录音段，接着转写
  async splitImports(signal: AbortSignal = new AbortController().signal): Promise<void> {
    if (this.splitting) return;
    this.splitting = true;
    try {
      for (;;) {
        const im = this.rows<ImportRow>("SELECT * FROM meeting_imports WHERE status = 'pending' AND next_try <= ? ORDER BY created LIMIT 1", Date.now())[0];
        if (!im) break;
        await this.splitOne(im, signal);
      }
    } finally {
      this.splitting = false;
    }
    const next = this.rows<{ t: number | null }>("SELECT MIN(next_try) AS t FROM meeting_imports WHERE status = 'pending'")[0]?.t;
    if (next != null) this.d.wakeAt(next);
  }

  private async splitOne(im: ImportRow, signal: AbortSignal) {
    const r = this.row(im.meeting);
    const fail = async (error: string) => {
      this.d.sql.exec("UPDATE meeting_imports SET status = 'failed', error = ? WHERE id = ?", error, im.id);
      await this.d.bucket.delete(im.key).catch(() => undefined);
      if (r) this.d.changed(r.id);
    };
    if (!r) { this.d.sql.exec("DELETE FROM meeting_imports WHERE id = ?", im.id); await this.d.bucket.delete(im.key).catch(() => undefined); return; }
    let segs: AudioSegment[] | null = null;
    let keepOriginal = false;
    if (this.d.splitAudio) {
      try {
        segs = await this.d.splitAudio({ key: im.key, name: im.name, size: im.size }, `${this.d.blobPrefix()}${r.id}/${im.id}-`, signal);
      } catch (e) {
        const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        const attempts = im.attempts + 1;
        if (attempts < 3) {
          this.d.sql.exec("UPDATE meeting_imports SET attempts = ?, error = ?, next_try = ? WHERE id = ?", attempts, msg, Date.now() + 60_000 * attempts, im.id);
          return;
        }
        return fail(msg);
      }
      if (!segs.length) return fail(this.d.settings().lang === "en" ? "No audio found in the file" : "文件里没有读到声音");
    } else {
      // 没有沙盒：小文件整个交给识别服务（时间点只有开头一个）
      if (im.size > MAX_CHUNK || !DIRECT_TYPES.test(im.type)) {
        return fail(this.d.settings().lang === "en"
          ? "The server has no sandbox (ffmpeg), so only mp3 / m4a / wav / webm / ogg / flac files up to 25 MB can be imported"
          : "服务器没有启用沙盒（ffmpeg），只能导入 25 MB 以内的 mp3、m4a、wav、webm、ogg、flac 文件");
      }
      segs = [{ key: im.key, ms: 0, duration: 0, type: im.type }];
      keepOriginal = true;
    }
    // 接在已有录音后面；第一次就从现在算起
    const lastEnd = this.rows<{ t: number | null }>("SELECT MAX(at + duration) AS t FROM meeting_chunks WHERE meeting = ?", r.id)[0]?.t ?? null;
    const base = lastEnd != null ? lastEnd + 1000 : r.rec_start ?? Date.now();
    if (r.rec_start == null) this.d.sql.exec("UPDATE meetings SET rec_start = ? WHERE id = ?", base, r.id);
    for (const [i, sg] of segs.entries()) {
      this.d.sql.exec(
        `INSERT OR IGNORE INTO meeting_chunks (meeting, session, track, seq, at, duration, r2_key, type, status, attempts, next_try)
         VALUES (?, ?, 'room', ?, ?, ?, ?, ?, 'pending', 0, 0)`,
        r.id, im.id, i, Math.round(base + sg.ms), Math.max(0, Math.round(sg.duration)), sg.key, sg.type,
      );
    }
    this.d.sql.exec("UPDATE meeting_imports SET status = 'done', error = NULL WHERE id = ?", im.id);
    if (!keepOriginal) await this.d.bucket.delete(im.key).catch(() => undefined);
    this.d.changed(r.id);
  }

  // MARK: 导入转写

  async importTranscript(id: string, input: { text?: string; data?: Uint8Array; name?: string; type?: string }): Promise<{ lines: number }> {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    let text = input.text ?? "";
    if (input.data) {
      const name = input.name ?? "transcript.txt";
      if (/\.(txt|vtt|srt|md)$/i.test(name) || /^text\//.test(input.type ?? "")) text = new TextDecoder().decode(input.data);
      else if (/\.docx$/i.test(name)) text = await this.d.fileText(input.data, name, input.type ?? "");
      else throw new MeetingError("支持 txt、docx、vtt、srt 文件，或者直接粘贴文字");
    }
    const lines = parseImport(text).map((l) => ({ ...l, text: this.fix(l.text) }));
    if (!lines.length) throw new MeetingError("没有读到转写内容");
    if (lines.length > 20_000) throw new MeetingError("转写太长了");
    await this.appendLines(r, lines);
    return { lines: lines.length };
  }

  // MARK: 整理笔记

  /// 读取会议转写稿正文（本机知识库模式从服务端转写缓冲读，云端模式从转写笔记读）
  transcript(id: string): { transcript: string; transcriptId: string; transcriptPath: string | null } {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    const info = this.info(r);
    if (info.local) {
      return { transcript: this.readLocalTranscript(r), transcriptId: r.transcript_id, transcriptPath: info.transcriptPath ?? null };
    }
    const tr = this.d.notes.find({ id: r.transcript_id });
    return { transcript: tr && !tr.deleted ? tr.content ?? "" : "", transcriptId: r.transcript_id, transcriptPath: tr && !tr.deleted ? tr.path : null };
  }

  /// 生成整理后的会议笔记全文（不保存）。baseRev 是生成时笔记的版本，客户端保存时带上
  /// content：客户端编辑器里的当前内容（可能还没保存）；不给就用服务器上的
  async enhance(id: string, emit: (e: StreamEvent) => void, signal: AbortSignal, content?: string | null): Promise<string> {
    const r = this.row(id.toUpperCase());
    if (!r) throw new MeetingError("会议不存在", 404);
    const storedInfo = this.info(r);
    const isLocal = !!storedInfo.local;
    let noteId = r.note_id;
    let notePath = storedInfo.notePath ?? "";
    let baseRev = 0;
    let source = typeof content === "string" ? content : "";
    let trMd = "";
    let trPathForCitations: string | null = null;
    if (isLocal) {
      trMd = this.readLocalTranscript(r);
      trPathForCitations = storedInfo.transcriptPath ? storedInfo.transcriptPath.replace(/\.md$/i, "") : null;
    } else {
      const note = this.d.notes.find({ id: r.note_id });
      if (!note || note.deleted) throw new MeetingError("会议笔记不存在", 404);
      noteId = note.id;
      notePath = note.path;
      baseRev = note.rev;
      if (typeof content !== "string") source = note.content ?? "";
      const tr = this.d.notes.find({ id: r.transcript_id });
      trMd = tr && !tr.deleted ? tr.content ?? "" : "";
      trPathForCitations = tr && !tr.deleted ? tr.path.replace(/\.md$/i, "") : null;
    }
    const entries = parseEntries(trMd);
    const { fm, body, original } = splitMeetingNote(source);
    const { title, rest } = stripTitle(body);
    // 再次整理时：之前换成链接的时间引用还原成 [03:12]
    const notes = rest.replace(/\[\[[^\]|\n]*#\^[\w-]+\|(\d{1,2}(?::\d{2}){1,2})\]\]/g, "[$1]");
    const transcript = transcriptForPrompt(entries, trMd.replace(TRANSCRIPT_INTRO, ""));
    const hasTranscript = entries.length > 0 || transcript.replace(/^#.*$/m, "").trim().length > 0;
    if (!notes.trim() && !hasTranscript) throw new MeetingError(NOTHING_TO_ENHANCE);
    const info = { ...storedInfo, title: title ?? storedInfo.title };
    const lang = this.d.settings().lang ?? "zh";
    emit({ meta: { step: "reading", transcriptChars: hasTranscript ? transcript.length : 0, lines: entries.length, noteChars: notes.trim().length } satisfies EnhanceProgress });
    // 模型的思考过程不显示，只报思考了多少字（最多每 0.3 秒一次）
    let thought = 0, reported = 0;
    const onReasoning = (text: string) => {
      thought += text.length;
      const now = Date.now();
      if (now - reported < 300) return;
      reported = now;
      emit({ meta: { step: "thinking", chars: thought } satisfies EnhanceProgress });
    };
    const cite = this.d.settings().meetingCitations;
    const out = await this.d.complete(enhancePrompt(lang, cite), enhanceUserMessage(info, notes, hasTranscript ? transcript : "", lang, this.d.speechFixes?.() ?? []), emit, signal, onReasoning);
    let gen = out.trim().replace(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/, "$1").replace(/^#[ \t]+.+\n+/, "").trim();
    if (!gen) throw new MeetingError("模型没有给出内容", 502);
    if (!cite) gen = stripCitations(gen);
    else if (trPathForCitations) gen = linkCitations(gen, trPathForCitations, entries);
    const keep = original ?? (notes.trim() ? originalCallout(notes, lang) : null);
    const out2 = `${fm}${fm && !fm.endsWith("\n") ? "\n" : ""}${fm ? "\n" : ""}# ${info.title}\n\n${gen}\n${keep ? `\n${keep}\n` : ""}`;
    // 同一会议的并发请求会接入同一任务。客户端自动写入前须核对实际参与生成的原文。
    return JSON.stringify({ content: out2, noteId, path: notePath, baseRev, sourceHash: await sha256Hex(source) });
  }

  // MARK: HTTP：/meetings…

  async handleHTTP(req: Request, seg: string[], url: URL, device: string | null, ndjson: (work: (emit: (e: StreamEvent) => void, signal: AbortSignal) => Promise<string>) => Response, defer: (p: Promise<unknown>) => void): Promise<Response> {
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json; charset=utf-8" } });
    const m = req.method;
    const q = url.searchParams;
    try {
      const id = seg[1] ?? "";
      const act = seg[2] ?? "";
      if (!id && m === "GET") {
        const all = this.list();
        const note = q.get("note")?.toUpperCase();
        return json({ meetings: note ? all.filter((x) => x.noteId === note) : all });
      }
      if (!id && m === "POST") {
        const res = await this.open(await req.json<MeetingInput>(), device);
        return json(res);
      }
      if (id && !act && m === "GET") return json({ meeting: this.get(id) });
      if (act === "transcript" && m === "GET") return json(this.transcript(id));
      if (id && !act && m === "PATCH") {
        // 不带 captions（或 null）：跟着设置
        const v = (await req.json<{ captions?: unknown }>()).captions ?? null;
        if (v !== null && typeof v !== "boolean") throw new MeetingError("captions 只能是 true、false 或 null");
        return json({ meeting: this.setCaptions(id, v) });
      }
      if (act === "retry" && m === "POST") {
        const res = await this.retryFailed(id);
        defer(this.pump());
        return json(res);
      }
      if (act === "chunks" && m === "POST") {
        const type = (req.headers.get("content-type") ?? "audio/mp4").split(";")[0].trim();
        const res = await this.addChunk(id, {
          session: q.get("session") ?? "", track: q.get("track") ?? "room", seq: Number(q.get("seq")),
          at: Number(q.get("at")), start: Number(q.get("start")), duration: Number(q.get("duration")) || 0,
        }, new Uint8Array(await req.arrayBuffer()), type);
        defer(this.pump());
        this.d.wakeAt(Date.now() + 60_000); // 万一这次没跑完（对象被回收），alarm 接着跑
        return json(res);
      }
      if (act === "audio" && m === "POST") {
        // 导入音频文件：请求体是文件本身，?name=文件名。大文件直接流进 R2，不在内存里整个放一份
        const type = (req.headers.get("content-type") ?? "").split(";")[0].trim();
        const len = Number(req.headers.get("content-length")) || 0;
        const FLS = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream }).FixedLengthStream;
        let body: Uint8Array | ReadableStream;
        let size = len;
        if (len && req.body && FLS) {
          if (len > this.maxAudioMB() * 1024 * 1024) throw new MeetingError(`音频超过 ${this.maxAudioMB()} MB`, 413);
          const s = new FLS(len);
          void req.body.pipeTo(s.writable).catch(() => undefined);
          body = s.readable;
        } else {
          body = new Uint8Array(await req.arrayBuffer());
          size = body.byteLength;
        }
        const res = await this.addAudio(id, q.get("name") ?? "", type, body, size, this.maxAudioMB());
        defer(this.splitImports().then(() => this.pump()));
        this.d.wakeAt(Date.now() + 60_000);
        return json(res);
      }
      if (act === "audio" && m === "DELETE") {
        // 清掉切分失败的记录
        this.d.sql.exec("DELETE FROM meeting_imports WHERE meeting = ? AND status = 'failed'", this.get(id).id);
        return json({ ok: true });
      }
      if (act === "import" && m === "POST") {
        const type = (req.headers.get("content-type") ?? "").split(";")[0].trim();
        if (type === "application/json") {
          const b = await req.json<{ text?: string }>();
          return json(await this.importTranscript(id, { text: b.text ?? "" }));
        }
        return json(await this.importTranscript(id, { data: new Uint8Array(await req.arrayBuffer()), name: q.get("name") ?? "", type }));
      }
      if (act === "enhance" && m === "POST") {
        this.get(id);
        const b = await req.json<{ content?: string }>().catch(() => ({} as { content?: string }));
        const job = this.enhanceJob(id, b.content, defer);
        return ndjson(async (emit, signal) => {
          job.replay(emit);
          job.listeners.add(emit);
          signal.addEventListener("abort", () => job.listeners.delete(emit), { once: true });
          try { return await job.promise; } finally { job.listeners.delete(emit); }
        });
      }
      if (act === "enhance" && m === "GET") { this.get(id); return json(this.enhanceState(id)); }
      if (act === "enhance" && m === "DELETE") { this.clearEnhance(id); return json({ ok: true }); }
      return json({ error: "接口不存在" }, 404);
    } catch (e) {
      if (e instanceof MeetingError || e instanceof NoteError) return json({ error: e.message }, e.status);
      if (e instanceof SyntaxError) return json({ error: "请求格式不对" }, 400);
      throw e;
    }
  }
}

/// 文件名里不能有冒号：「会议 17:22」→「会议 17.22」
const fileName = (title: string) => safeFileName(title.replace(/(\d{1,2}):(\d{2})/g, "$1.$2"));

/// 已有的笔记开会议记录：frontmatter 里加上 transcript（没有 frontmatter 就加一个）
function addTranscriptProp(md: string, link: string): string {
  const line = `transcript: ${JSON.stringify(`[[${link}]]`)}`;
  const m = /^---[ \t]*\n([\s\S]*?\n)?---[ \t]*(\n|$)/.exec(md);
  if (!m) return `---\n${line}\n---\n\n${md}`;
  const fm = (m[1] ?? "").replace(/^transcript:.*\n/m, "");
  return `---\n${fm}${line}\n---${m[2]}${md.slice(m[0].length)}`;
}
