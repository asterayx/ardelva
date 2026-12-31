// 会议笔记：接口（/api/meetings/*）和网页录音。
// 录音取 16 kHz PCM，在停顿处切段（15～30 秒，见 src/speech-cutter.ts，和 App、Mac 录音助手同一套），
// 每段编码成 Ogg Opus 上传（浏览器不支持时用 WAV）；服务器按顺序转写进转写稿。设置里打开了实时字幕时边录边显示最近说的话（meetingCaptions.ts）。
// 只录麦克风时整段算「现场」（不分说话人）；同时共享会议声音（标签页 / 屏幕的声音）时分两轨：麦克风是「我」，共享的声音是「对方」。
// 已登录网页把未上传的段存入 IndexedDB，重登同一账号后恢复（关掉页面前会提醒）。
import { create } from "zustand";
import { recordings, type RecordingKey, type Segment } from "./recordingStore";
import { api, auth, onSessionEnd, APIError, ndjson, upload, type StreamHandlers } from "./api";
import { PcmCapture, createSpeechAudioContext, speechAudio } from "./speechstream";
import { LiveCaptions } from "./meetingCaptions";
import { SpeechCutter, pcmRms } from "../../src/speech-cutter";
import { meetingNoteContent, type MeetingInfo } from "../../src/meetings/transcript";
import { existsIn, localName } from "../../src/notes/lang";
import { NotesAPI, safeFileName, useNotes, type NoteMeta } from "./notes";
import { lang, t } from "./i18n";
import { canShellSystemAudio, onShellAudio, onShellAudioEnded, registerShellBusyProvider, shellRecording, shellSystemAudio, syncShellBusy } from "./shell";
import { toast } from "../ui/common";

export interface Meeting {
  id: string;
  eventKey: string | null;
  title: string;
  start: number | null;
  noteId: string;
  notePath: string | null;
  transcriptId: string;
  transcriptPath: string | null;
  local?: boolean;
  chunks: { pending: number; done: number; failed: number; recordedMs: number; retryable?: number };
  /// 这个会议显示不显示实时字幕：null 跟着设置
  captions?: boolean | null;
  /// 最后一段录音结束的时间（毫秒）
  lastAt?: number | null;
  /// 导入的音频：还在切分的个数、切分失败的文件
  imports?: { pending: number; failed: { name: string; error: string }[] };
}

export interface MeetingInput {
  eventKey?: string | null;
  noteId?: string | null;
  notePath?: string | null;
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
  /// 参会人的名字和邮箱：服务器用来认出知识库里的人页、组织页，写成 [[链接]]
  people?: { name?: string | null; email?: string | null }[] | null;
}

export type Track = "me" | "others" | "room";

const qs = (o: Record<string, string | number>) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");

export type EnhancedNote = { content: string; noteId: string; path: string; baseRev: number; sourceHash?: string };

const pad2 = (n: number) => String(n).padStart(2, "0");
const meetingFileName = (title: string) => safeFileName(title.replace(/(\d{1,2}):(\d{2})/g, "$1.$2"));

function freeLocalPath(folder: string, stem: string, taken: Set<string>): string {
  const prefix = folder ? `${folder}/` : "";
  let candidate = `${prefix}${stem}.md`;
  for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = `${prefix}${stem} ${i}.md`;
  return candidate;
}

async function prepareLocalMeetingInput(input: MeetingInput): Promise<{ payload: MeetingInput; createdLocalNoteId?: string }> {
  if (!useNotes.getState().loaded) await useNotes.getState().refresh().catch(() => undefined);
  const notesMap = useNotes.getState().notes;
  const allNotes = Object.values(notesMap).filter((n) => !n.deleted);

  let previous: Meeting | undefined;
  if (input.eventKey) {
    previous = (await MeetingsAPI.list()).find((m) => m.eventKey === input.eventKey);
    if (previous) {
      try {
        const {note} = await NotesAPI.read(previous.noteId);
        return { payload: {...input, local:true, noteId:note.id, localNoteId:note.id, localNotePath:note.path} };
      } catch (e) {
        if (!(e instanceof APIError && e.status === 404)) throw e;
      }
    }
  }

  // 已有本机笔记（例如从会议模板新建后点「开始录音」）
  if (input.noteId) {
    let localNote: NoteMeta | undefined = notesMap[input.noteId];
    if (!localNote) {
      localNote = (await NotesAPI.read(input.noteId)).note;
    }
    return {
      payload: {
        ...input,
        local: true,
        noteId: localNote.id,
        localNoteId: localNote.id,
        localNotePath: localNote.path,
      },
    };
  }

  // 日历日程或「临时会议」：先在本机库创建会议笔记，再把真实 noteId 和 path 交给 /api/meetings
  const when = Number.isFinite(Number(input.start)) && input.start ? Number(input.start) : Date.now();
  const dt = new Date(when);
  const date = `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  const startHm = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
  const endDt = Number.isFinite(Number(input.end)) && input.end ? new Date(Number(input.end)) : null;
  const endHm = endDt ? `${pad2(endDt.getHours())}:${pad2(endDt.getMinutes())}` : null;
  const time = input.start && !input.allDay ? `${startHm}${endHm ? `–${endHm}` : ""}` : null;
  const noteLang = lang === "en" ? "en" : "zh";
  const title = (input.title ?? "").trim().slice(0, 120) || (noteLang === "en" ? `Meeting ${startHm}` : `会议 ${startHm}`);

  const paths = allNotes.map((n) => n.path);
  const taken = new Set(paths.map((p) => p.toLowerCase()));
  const folder = localName("meetings", noteLang, existsIn(paths));
  const trDir = localName("transcripts", noteLang, existsIn(paths), folder);
  const safeTitle = meetingFileName(title);
  const notePath = freeLocalPath(folder, `${date} ${safeTitle}`, taken);
  const trPath = previous?.transcriptPath || freeLocalPath(`${folder}/${trDir}`, `${date} ${safeTitle} · ${noteLang === "en" ? "Transcript" : "转写"}`, taken);
  const attendees = (input.attendees ?? []).map((a) => String(a).trim()).filter(Boolean).slice(0, 50);
  const info: MeetingInfo = {
    title,
    date,
    time,
    event: input.eventKey ? title : null,
    calendar: input.calendar?.trim() || null,
    location: input.location?.trim() || null,
    attendees,
  };
  const content = meetingNoteContent(info, trPath.replace(/\.md$/i, ""), noteLang);
  const saved = await NotesAPI.save({ path: notePath, baseRev: 0, content, strictRev:true });
  return {
    createdLocalNoteId: saved.note.id,
    payload: {
      ...input,
      title,
      local: true,
      replaceLocalNoteId: previous?.noteId,
      noteId: saved.note.id,
      localNoteId: saved.note.id,
      localNotePath: saved.note.path,
      transcriptPath: trPath,
    },
  };
}

/// 本机知识库模式：把服务端转写缓冲（GET /meetings/:id/transcript）同步到本机知识库的转写笔记，返回该本机笔记
const transcriptWrites = new Map<string, Promise<NoteMeta | null>>();
export async function syncLocalTranscript(meeting: Meeting, restore = false): Promise<NoteMeta | null> {
  const library = auth.localLibraryId;
  if (!library) return null;
  const key = library + ":" + meeting.id;
  const work = (transcriptWrites.get(key) ?? Promise.resolve()).catch(() => null).then(async () => {
    if (library !== auth.localLibraryId) return null;
    const r = await MeetingsAPI.transcript(meeting.id);
    const path = (r.transcriptPath ?? meeting.transcriptPath ?? "").trim();
    if (!path || library !== auth.localLibraryId) return null;
    const result = await api<{note:NoteMeta; localEdits?:boolean}>("POST", "/notes/_transcript", {
      meeting:meeting.id, id:r.transcriptId, path, content:r.transcript, ...(restore ? { restore: true } : {}),
    });
    if (library !== auth.localLibraryId) return null;
    useNotes.getState().apply([result.note]);
    if (result.localEdits) toast(t("已保留本机编辑的转写稿，未写入新转写。"), undefined, {error:true});
    return result.note;
  });
  transcriptWrites.set(key, work);
  try { return await work; }
  finally { if (transcriptWrites.get(key) === work) transcriptWrites.delete(key); }
}

export const MeetingsAPI = {
  list: () => api<{ meetings: Meeting[] }>("GET", "/meetings").then((r) => r.meetings),
  open: async (input: MeetingInput) => {
    const prepared = auth.localLibrary ? await prepareLocalMeetingInput(input) : { payload: input };
    try {
      const r = await api<{ meeting: Meeting; created: boolean }>("POST", "/meetings", prepared.payload);
      void useMeetings.getState().refresh();
      return r;
    } catch (e) {
      if (prepared.createdLocalNoteId) {
        await NotesAPI.remove({ id: prepared.createdLocalNoteId }, 1).catch(() => undefined);
      }
      throw e;
    }
  },
  get: (id: string) => api<{ meeting: Meeting }>("GET", `/meetings/${id}`).then((r) => r.meeting),
  transcript: (id: string) => api<{ transcript: string; transcriptId: string; transcriptPath: string | null }>("GET", `/meetings/${id}/transcript`),
  chunk: (id: string, p: { session: string; track: Track; seq: number; at: number; start: number; duration: number }, audio: Blob) =>
    api<{ status: string }>("POST", `/meetings/${id}/chunks?${qs(p)}`, audio, { signal: AbortSignal.timeout(90_000), headers: { "content-type": audio.type || "audio/wav" } }),
  importText: (id: string, text: string) => api<{ lines: number }>("POST", `/meetings/${id}/import`, { text }),
  importFile: (id: string, file: File) =>
    api<{ lines: number }>("POST", `/meetings/${id}/import?${qs({ name: file.name })}`, file, { headers: { "content-type": file.type || "application/octet-stream" } }),
  /// 导入音频文件：服务器切成 30 秒一段，和录音一样转写进转写稿
  importAudio: (id: string, file: File, onProgress?: (loaded: number, total: number) => void) =>
    upload<{ id: string; status: string }>(`/meetings/${id}/audio?${qs({ name: file.name })}`, file, onProgress),
  clearAudioErrors: (id: string) => api("DELETE", `/meetings/${id}/audio`),
  /// 这个会议显示不显示实时字幕（null：跟着设置）
  setCaptions: (id: string, captions: boolean | null) => api<{ meeting: Meeting }>("PATCH", `/meetings/${id}`, { captions }).then((r) => r.meeting),
  /// 重新转写没转写成的段
  retry: (id: string) => api<{ queued: number }>("POST", `/meetings/${id}/retry`, {}),
  /// 整理在服务器后台做（断开了也会做完）：最近一次的状态和结果
  enhanceState: (id: string) => api<{ status: "none" | "running" | "done" | "failed"; result?: EnhancedNote; error?: string }>("GET", `/meetings/${id}/enhance`),
  clearEnhance: (id: string) => api("DELETE", `/meetings/${id}/enhance`).catch(() => undefined),
  enhance: async (id: string, content: string, h: StreamHandlers) =>
    JSON.parse(await ndjson(`/meetings/${id}/enhance`, { content }, h)) as EnhancedNote,
};

/// 全部会议（按笔记 / 日程找会议用）
export const useMeetings = create<{ list: Meeting[]; loaded: boolean; refresh: () => Promise<void> }>((set) => ({
  list: [],
  loaded: false,
  refresh: async () => {
    try { set({ list: await MeetingsAPI.list(), loaded: true }); } catch { /* 下次再试 */ }
  },
}));

export const meetingOfNote = (list: Meeting[], noteId: string | undefined) =>
  noteId ? list.find((m) => m.noteId === noteId || m.transcriptId === noteId) ?? null : null;

// MARK: 录音

/// 低于这个音量的整段不上传（静音）
const SILENCE = 0.006;
/// 切段时看音量的一帧：20 ms（16 kHz）
const FRAME = 320;

/// notBefore：上次失败了，这个时间以后再试（期间先传后面的段）
interface Pending { key: RecordingKey; ready?: Promise<Segment | undefined>; tries: number; notBefore?: number }

/// 另一个标签页正在传这一段：过一会儿再看
class HeldElsewhere extends Error {}
/// 编不出音频（浏览器出错）：这一段没法传，不再重试
class NotEncoded extends Error {}

interface RecorderState {
  meetingId: string | null;
  title: string;
  startedAt: number;
  mixed: boolean;
  /// 麦克风音量 0–1
  level: number;
  /// 还没传上去的段数
  queued: number;
  storageWarning: boolean;
  uploadError: string | null;
  error: string | null;
  /// 实时字幕：定稿的最近几句（黑字）、还在说的（灰字）；没开为空
  caption: string;
  captionLive: string;
  /// 实时字幕开着没有、识别出的错（给用户看）
  captionsOn: boolean;
  captionError: string | null;
  start: (m: Meeting, withSystem: boolean, opts?: { captions?: boolean; call?: { mic: MediaStream; others: MediaStream } }) => Promise<void>;
  /// 录音中途打开、关掉实时字幕
  setCaptions: (on: boolean) => void;
  stop: (targetMeetingId?: string) => Promise<void>;
}

type PcmSource = (onPcm: (pcm: Int16Array) => void) => () => void;

const streamSource = (c: AudioContext, stream: MediaStream): PcmSource => (onPcm) => {
  const cap = new PcmCapture(c, stream, onPcm);
  return () => cap.stop();
};

/// 一路声音：取 PCM、每帧看音量决定在哪里切（SpeechCutter），切下的一段交给 emit
class TrackRecorder {
  private stopSource: (() => void) | null = null;
  private cutter = new SpeechCutter();
  private chunks: Int16Array[] = [];
  private samples = 0;
  private peak = 0;
  private segAt = 0;
  private rest = new Int16Array(0);
  seq = 0;

  constructor(private source: PcmSource, readonly track: Track,
    private emit: (chunks: Int16Array[], at: number, duration: number, seq: number, peak: number) => void,
    private onLevel?: (level: number) => void) {}

  start() {
    this.segAt = Date.now();
    this.stopSource = this.source((pcm) => this.push(pcm));
  }

  private push(pcm: Int16Array) {
    const all = this.rest.length ? concat(this.rest, pcm) : pcm;
    let i = 0;
    for (; i + FRAME <= all.length; i += FRAME) {
      const f = all.slice(i, i + FRAME);
      const rms = pcmRms(f);
      this.onLevel?.(Math.min(1, rms / 32768 * 6));
      const step = this.cutter.push(rms);
      this.add(f);
      if (step.cut) this.flush();
    }
    this.rest = all.slice(i);
  }

  private add(f: Int16Array) {
    let p = 0;
    for (let k = 0; k < f.length; k++) { const a = Math.abs(f[k]); if (a > p) p = a; }
    this.peak = Math.max(this.peak, p / 32768);
    this.chunks.push(f);
    this.samples += f.length;
  }

  /// 切下当前这一段（时间接着上一段算，中间不丢声音）
  private flush() {
    if (!this.samples) return;
    const duration = Math.round(this.samples / 16);
    this.emit(this.chunks, this.segAt, duration, this.seq++, this.peak);
    this.segAt += duration;
    this.chunks = [];
    this.samples = 0;
    this.peak = 0;
  }

  stop() {
    this.stopSource?.();
    this.stopSource = null;
    if (this.rest.length) { this.add(this.rest); this.rest = new Int16Array(0); }
    this.flush();
  }
}

function concat(a: Int16Array, b: Int16Array): Int16Array {
  const r = new Int16Array(a.length + b.length);
  r.set(a);
  r.set(b, a.length);
  return r;
}

let streams: MediaStream[] = [];
let tracks: TrackRecorder[] = [];
let nativeSystemAudio = false;
let stopNativeAudioEnded: (() => void) | null = null;
let starting = false;
let startingMeetingId: string | null = null;
let captureGeneration = 0;
let ctx: AudioContext | null = null;
let captions: LiveCaptions | null = null;
/// 字幕旁听的声音（两轨时是混在一起的）
let captionSource: MediaStream | null = null;
const queue: Pending[] = [];
let pumping = false;
let ending = false;
// Flush PCM synchronously under the original account, then await IndexedDB, never the network.
onSessionEnd(async () => {
  ending = true;
  window.clearTimeout(retryTimer);
  await useRecorder.getState().stop();
  const pending = await Promise.allSettled(queue.map(p => p.ready));
  if (pending.some(p => p.status === "rejected" || p.value)) {
    toast(t("录音未能全部保存，请检查浏览器存储空间。"), undefined, { error: true });
  }
  window.removeEventListener("beforeunload", warnUnload);
});


export const useRecorder = create<RecorderState>((set, get) => ({
  meetingId: null,
  title: "",
  startedAt: 0,
  mixed: false,
  level: 0,
  queued: 0,
  storageWarning: false,
  uploadError: null,
  error: null,
  caption: "",
  captionLive: "",
  captionsOn: false,
  captionError: null,

  start: async (m, withSystem, opts) => {
    if (ending || get().meetingId || starting) return;
    const gen = ++captureGeneration;
    starting = true;
    startingMeetingId = m.id;
    try {
      await startRecording(m, withSystem, opts?.captions ?? false, gen, opts?.call);
    } finally {
      starting = false;
      if (startingMeetingId === m.id) startingMeetingId = null;
    }
  },

  setCaptions: (on) => {
    if (!get().meetingId) return;
    if (on) startCaptions(); else stopCaptions();
  },

  stop: async (targetMeetingId?: string) => {
    if (targetMeetingId) {
      // P0-08：若目标会议仍在异步申请麦克风权限阶段，立即递增代数取消尚未落地的采集，且绝不误停其他会议的录音
      if (starting && startingMeetingId === targetMeetingId) {
        captureGeneration++;
      }
      if (get().meetingId !== targetMeetingId) return;
    } else {
      captureGeneration++;
      if (!get().meetingId) return;
    }
    // 停止采集会同步登记尾段，排队中的编码和重传继续使用原会话。
    stopCapture();
    set({ meetingId: null, level: 0, mixed: false, caption: "", captionLive: "", captionsOn: false, captionError: null });
    if (!queue.length) window.removeEventListener("beforeunload", warnUnload);
  },
}));

function startCaptions() {
  if (captions || !ctx || !captionSource) return;
  const set = useRecorder.setState;
  try {
    captions = new LiveCaptions(ctx, captionSource, (c) => set({ caption: c.text, captionLive: c.live }),
      (msg) => set({ captionError: msg }));
    captions.start();
    set({ captionsOn: true, captionError: null });
  } catch {
    // 字幕是可选项，浏览器拒绝时仍要继续录音
    captions?.stop();
    captions = null;
  }
}

function stopCaptions() {
  captions?.stop();
  captions = null;
  useRecorder.setState({ captionsOn: false, caption: "", captionLive: "", captionError: null });
}

function stopCapture() {
  shellRecording(false);
  stopNativeAudioEnded?.();
  stopNativeAudioEnded = null;
  if (nativeSystemAudio) {
    nativeSystemAudio = false;
    void shellSystemAudio(false).catch(() => undefined);
  }
  captions?.stop();
  captions = null;
  captionSource = null;
  tracks.forEach(t => t.stop());
  tracks = [];
  streams.forEach(s => s.getTracks().forEach(x => x.stop()));
  streams = [];
  if (ctx) { void ctx.close(); ctx = null; }
}

/// call：团队通话里的两路声音（lib/callAudio.ts），不另外打开麦克风
async function startRecording(m: Meeting, withSystem: boolean, showCaptions: boolean, gen: number, call?: { mic: MediaStream; others: MediaStream }) {
  const set = useRecorder.setState;
  set({ error: null });
  if ((!call && !navigator.mediaDevices?.getUserMedia) || typeof AudioContext === "undefined") throw new Error(t("这个浏览器不能录音"));
  let mic: MediaStream;
  try {
    mic = call?.mic ?? await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    const name = (e as DOMException)?.name;
    if (name === "NotAllowedError" || name === "SecurityError") throw new Error(t("没有麦克风权限：请在浏览器地址栏旁允许本网站使用麦克风"));
    if (name === "NotFoundError") throw new Error(t("没有找到麦克风"));
    throw new Error(window.isSecureContext ? t("无法打开麦克风") : t("无法打开麦克风（需要 HTTPS 访问）"));
  }
  if (ending || gen !== captureGeneration) {
    mic.getTracks().forEach((t) => t.stop());
    return;
  }
  let sys: MediaStream | null = call?.others ?? null;
  let useNativeSystem = false;
  let warning: string | null = null;
  if (withSystem && !sys) {
    if (canShellSystemAudio()) {
      try {
        useNativeSystem = await shellSystemAudio(true);
      } catch {
        warning = t("无法直接采集系统音频，这次只录麦克风：请确认电脑已有默认音频输出设备。");
      }
    } else {
      try {
        sys = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, systemAudio: "include" } as DisplayMediaStreamOptions);
      } catch {
        mic.getTracks().forEach((t) => t.stop());
        throw new Error(t("没有共享会议声音（取消了共享）"));
      }
      // 共享里没有声音（共享了窗口或整个屏幕，或者没勾「分享标签页音频」）：不停下，只录麦克风，同时提示
      if (!sys.getAudioTracks().length) {
        sys.getTracks().forEach((t) => t.stop());
        sys = null;
        const isWin = typeof window !== "undefined" && (window.ardelvaShell?.platform === "windows" || /Windows/i.test(navigator.userAgent));
        warning = isWin
          ? t("共享里没有声音，这次只录麦克风：要同时录下会议声音，请共享整个屏幕并勾选底部的「分享系统音频」。")
          : t("共享里没有声音，这次只录麦克风：要录会议声音，请选择会议所在的标签页，并打开「同时分享标签页音频」。Mac 上的 Chrome 只能分享标签页的声音；用桌面版飞书、腾讯会议、Zoom 开会时请用 Mac 录音助手");
      }
    }
  }
  if (ending || gen !== captureGeneration) {
    if (useNativeSystem) void shellSystemAudio(false).catch(() => undefined);
    for (const track of [...mic.getTracks(), ...(sys?.getTracks() ?? [])]) track.stop();
    return;
  }
  const session = crypto.randomUUID();
  const sessionStart = Date.now();
  streams = sys ? [mic, sys] : [mic];
  const emit = (track: Track) => (chunks: Int16Array[], at: number, duration: number, seq: number, peak: number) => {
    if (peak < SILENCE || duration < 500) return;
    enqueue({ session, start: sessionStart, meetingId: m.id, track, seq, at, duration, chunks });
  };
  try {
    ctx = createSpeechAudioContext();
    const c = ctx;
    const level = (v: number) => set({ level: v });
    const sysAudio = sys ? new MediaStream(sys.getAudioTracks()) : null;
    tracks = sysAudio
      ? [new TrackRecorder(streamSource(c, mic), "me", emit("me"), level), new TrackRecorder(streamSource(c, sysAudio), "others", emit("others"))]
      : useNativeSystem
        ? [new TrackRecorder(streamSource(c, mic), "me", emit("me"), level), new TrackRecorder(onShellAudio, "others", emit("others"))]
        : [new TrackRecorder(streamSource(c, mic), "room", emit("room"), level)];
    nativeSystemAudio = useNativeSystem;
    tracks.forEach((t) => t.start());
    // 实时字幕：两轨时把两路声音混在一起送（录音中途也可以打开、关掉）
    captionSource = mic;
    if (sysAudio) {
      try {
        const dest = c.createMediaStreamDestination();
        c.createMediaStreamSource(mic).connect(dest);
        c.createMediaStreamSource(sysAudio).connect(dest);
        captionSource = dest.stream;
      } catch { /* 混不了就只听麦克风 */ }
    }
    if (useNativeSystem) {
      stopNativeAudioEnded = onShellAudioEnded(() => {
        if (ctx !== c) return;
        tracks.find(t => t.track === "others")?.stop();
        nativeSystemAudio = false;
        set({ mixed: false });
      });
    }
    // 停止共享（浏览器的「停止共享」按钮）：只停对方那一轨
    sys?.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (ctx !== c) return;
      tracks.find(t => t.track === "others")?.stop();
      set({ mixed: false });
    });
    mic.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (ctx !== c) return;
      void useRecorder.getState().stop();
      set({ error: t("麦克风断开了，录音已停止") });
    });
    set({ meetingId: m.id, title: m.title, startedAt: sessionStart, mixed: !!(sys || useNativeSystem), level: 0, error: warning, caption: "", captionLive: "", captionsOn: false, captionError: null });
    shellRecording(true, m.title);
    if (showCaptions) startCaptions();
    window.addEventListener("beforeunload", warnUnload);
  } catch (error) {
    stopCapture();
    throw error;
  }
}

function warnUnload(e: BeforeUnloadEvent) {
  if (!useRecorder.getState().meetingId && !queue.length) return;
  e.preventDefault();
  e.returnValue = "";
}

function enqueue(c: Omit<Segment, "blob"> & { start: number; session: string; track: Track; seq: number; chunks: Int16Array[] }) {
  const { chunks, start, session, seq, track, ...info } = c;
  const key: RecordingKey = [auth.userId, start, session, seq, track];
  // 停止采集时同步排队。即使队首正在重试，也要立即编码并保存后续每一段。
  const ready = (async () => {
    const blob = await speechAudio(chunks);
    const segment = { ...info, blob };
    if (key[0]) {
      try { await recordings.save(key, segment); return; }
      catch { useRecorder.setState({ storageWarning: true }); }
    }
    // 内置网页、隐私模式或配额不足时仍可在本页继续上传。
    return segment;
  })();
  queue.push({ key, ready, tries: 0 });
  useRecorder.setState({ queued: queue.length });
  void pump();
}

export function resumeRecordings(keys: RecordingKey[]) {
  const known = new Set(queue.map(p => JSON.stringify(p.key)));
  for (const key of keys) {
    if (key[0] === auth.userId && !known.has(JSON.stringify(key))) queue.push({ key, tries: 0 });
  }
  if (!queue.length) return;
  window.addEventListener("beforeunload", warnUnload);
  useRecorder.setState({ queued: queue.length });
  void pump();
}

async function deliver(p: Pending) {
  const [owner, start, session, seq, track] = p.key;
  let memory: Segment | undefined;
  try { memory = await p.ready; } catch (e) { throw new NotEncoded(e instanceof Error ? e.message : String(e)); }
  const send = async () => {
    const segment = memory ?? await recordings.read(p.key);
    if (!segment) return; // 另一个标签页已完成
    if (ending) throw new APIError("Account changed", 401);
    if (owner && (auth.changed() || owner !== auth.userId)) throw new APIError("Account changed", 401);
    const { meetingId, at, duration, blob } = segment;
    try {
      await MeetingsAPI.chunk(meetingId, { session, track, seq, at, start, duration }, blob);
    } catch (e) {
      // 仅对明确不可恢复的请求停止补传。会话过期、权限变化保留数据。
      if (!(e instanceof APIError) || ![400, 404, 410, 413, 415, 422].includes(e.status)) throw e;
      if (!memory) await recordings.remove(p.key);
      return e.message;
    }
    if (!memory) await recordings.remove(p.key);
  };
  // 先加锁再读取，标签页关闭会自动释放锁；别的标签页拿着锁时不等它（不然整个队列跟着卡住），过一会儿再看。
  // 不支持 Web Locks 时服务端按会话、轨道和序号去重。
  return !memory && navigator.locks
    ? navigator.locks.request("ardelva.recording." + JSON.stringify(p.key), { ifAvailable: true }, (lock) => {
      if (!lock) throw new HeldElsewhere();
      return send();
    })
    : send();
}

let retryTimer: number | undefined;
async function pump() {
  if (ending || pumping) return;
  window.clearTimeout(retryTimer);
  pumping = true;
  const done = (p: Pending, patch: Partial<RecorderState>) => {
    queue.splice(queue.indexOf(p), 1);
    useRecorder.setState({ queued: queue.length, ...patch, ...(queue.length ? {} : { storageWarning: false }) });
  };
  try {
    for (;;) {
      if (ending) return;
      // 失败的段等到点再试，期间照样传后面的（和 App 一样：一段传不上去不挡住后面的）
      const p = queue.find((x) => (x.notBefore ?? 0) <= Date.now());
      if (!p) break;
      try {
        const failure = await deliver(p);
        done(p, { uploadError: failure ?? null });
      } catch (e) {
        if (e instanceof APIError && e.status === 401) return;
        if (e instanceof NotEncoded) { done(p, { uploadError: t("有一段录音没能保存：{error}", { error: e.message }) }); continue; }
        if (e instanceof APIError && e.status === 403 && !(await p.ready?.catch(() => undefined))) {
          // Retain in IndexedDB for this owner, without blocking other meetings.
          done(p, { uploadError: t("录音已保存在本机，恢复权限后请重新登录补传。") });
          continue;
        }
        if (!(e instanceof HeldElsewhere)) {
          useRecorder.setState({ uploadError: navigator.onLine ? t("上传失败，正在重试") : t("网络断了，恢复后自动补传") });
          p.tries++;
        }
        p.notBefore = Date.now() + (e instanceof HeldElsewhere ? 5000 : Math.min(30_000, 2000 * 2 ** Math.min(p.tries, 4)));
      }
    }
    if (queue.length) {
      const next = Math.min(...queue.map((x) => x.notBefore ?? 0));
      retryTimer = window.setTimeout(() => void pump(), Math.max(0, next - Date.now()));
    }
  } finally {
    pumping = false;
    if (!queue.length && !useRecorder.getState().meetingId) window.removeEventListener("beforeunload", warnUnload);
  }
}

if (typeof window !== "undefined") window.addEventListener("online", () => { for (const p of queue) p.notBefore = 0; void pump(); });

registerShellBusyProvider("recording", () => {
  const s = useRecorder.getState();
  return s.meetingId || s.queued > 0 ? t("当前正在会议录音或上传音频分段") : null;
});
useRecorder.subscribe(() => syncShellBusy());

/// 0:03:12
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
