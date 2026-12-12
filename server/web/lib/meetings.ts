// 会议笔记：接口（/api/meetings/*）和网页录音。
// 录音取 16 kHz PCM，在停顿处切段（15～30 秒，见 src/speech-cutter.ts，和 App、Mac 录音助手同一套），
// 每段编码成 Ogg Opus 上传（浏览器不支持时用 WAV）；服务器按顺序转写进转写稿。设置里打开了实时字幕时边录边显示最近说的话（meetingCaptions.ts）。
// 只录麦克风时整段算「现场」（不分说话人）；同时共享会议声音（标签页 / 屏幕的声音）时分两轨：麦克风是「我」，共享的声音是「对方」。
// 上传失败的段留在内存队列里重试（关掉页面前会提醒）。
import { create } from "zustand";
import { api, ndjson, upload, type StreamHandlers } from "./api";
import { PcmCapture, pcmWav } from "./speechstream";
import { encodeOggOpus } from "./oggopus";
import { LiveCaptions } from "./meetingCaptions";
import { SpeechCutter, pcmRms } from "../../src/speech-cutter";
import { t } from "./i18n";

export interface Meeting {
  id: string;
  eventKey: string | null;
  title: string;
  start: number | null;
  noteId: string;
  notePath: string | null;
  transcriptId: string;
  transcriptPath: string | null;
  chunks: { pending: number; done: number; failed: number; recordedMs: number };
  /// 最后一段录音结束的时间（毫秒）
  lastAt?: number | null;
  /// 导入的音频：还在切分的个数、切分失败的文件
  imports?: { pending: number; failed: { name: string; error: string }[] };
}

export interface MeetingInput {
  eventKey?: string | null;
  noteId?: string | null;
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

export const MeetingsAPI = {
  list: () => api<{ meetings: Meeting[] }>("GET", "/meetings").then((r) => r.meetings),
  open: async (input: MeetingInput) => {
    const r = await api<{ meeting: Meeting; created: boolean }>("POST", "/meetings", input);
    void useMeetings.getState().refresh();
    return r;
  },
  get: (id: string) => api<{ meeting: Meeting }>("GET", `/meetings/${id}`).then((r) => r.meeting),
  chunk: (id: string, p: { session: string; track: Track; seq: number; at: number; start: number; duration: number }, audio: Blob) =>
    api<{ status: string }>("POST", `/meetings/${id}/chunks?${qs(p)}`, audio, { headers: { "content-type": audio.type || "audio/wav" } }),
  importText: (id: string, text: string) => api<{ lines: number }>("POST", `/meetings/${id}/import`, { text }),
  importFile: (id: string, file: File) =>
    api<{ lines: number }>("POST", `/meetings/${id}/import?${qs({ name: file.name })}`, file, { headers: { "content-type": file.type || "application/octet-stream" } }),
  /// 导入音频文件：服务器切成 30 秒一段，和录音一样转写进转写稿
  importAudio: (id: string, file: File, onProgress?: (loaded: number, total: number) => void) =>
    upload<{ id: string; status: string }>(`/meetings/${id}/audio?${qs({ name: file.name })}`, file, onProgress),
  clearAudioErrors: (id: string) => api("DELETE", `/meetings/${id}/audio`),
  /// 整理在服务器后台做（断开了也会做完）：最近一次的状态和结果
  enhanceState: (id: string) => api<{ status: "none" | "running" | "done" | "failed"; result?: { content: string }; error?: string }>("GET", `/meetings/${id}/enhance`),
  clearEnhance: (id: string) => api("DELETE", `/meetings/${id}/enhance`).catch(() => undefined),
  enhance: async (id: string, content: string, h: StreamHandlers) =>
    JSON.parse(await ndjson(`/meetings/${id}/enhance`, { content }, h)) as { content: string; noteId: string; path: string; baseRev: number },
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

interface Pending { session: string; start: number; meetingId: string; track: Track; seq: number; at: number; duration: number; blob: Promise<Blob>; tries: number }

interface RecorderState {
  meetingId: string | null;
  title: string;
  startedAt: number;
  mixed: boolean;
  /// 麦克风音量 0–1
  level: number;
  /// 还没传上去的段数
  queued: number;
  uploadError: string | null;
  error: string | null;
  /// 实时字幕：最近说的一两句（没开为空）
  caption: string;
  start: (m: Meeting, withSystem: boolean, opts?: { captions?: boolean }) => Promise<void>;
  stop: () => Promise<void>;
}

/// 一路声音：取 PCM、每帧看音量决定在哪里切（SpeechCutter），切下的一段交给 emit
class TrackRecorder {
  private cap: PcmCapture | null = null;
  private cutter = new SpeechCutter();
  private chunks: Int16Array[] = [];
  private samples = 0;
  private peak = 0;
  private segAt = 0;
  private rest = new Int16Array(0);
  seq = 0;

  constructor(private ctx: AudioContext, private stream: MediaStream, readonly track: Track,
    private emit: (chunks: Int16Array[], at: number, duration: number, seq: number, peak: number) => void,
    private onLevel?: (level: number) => void) {}

  start() {
    this.segAt = Date.now();
    this.cap = new PcmCapture(this.ctx, this.stream, (pcm) => this.push(pcm));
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
    this.cap?.stop();
    this.cap = null;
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
let starting = false;
let ctx: AudioContext | null = null;
let captions: LiveCaptions | null = null;
const queue: Pending[] = [];
let pumping = false;

export const useRecorder = create<RecorderState>((set, get) => ({
  meetingId: null,
  title: "",
  startedAt: 0,
  mixed: false,
  level: 0,
  queued: 0,
  uploadError: null,
  error: null,
  caption: "",

  start: async (m, withSystem, opts) => {
    if (get().meetingId || starting) return;
    starting = true;
    try {
      await startRecording(m, withSystem, opts?.captions ?? false);
    } finally {
      starting = false;
    }
  },

  stop: async () => {
    if (!get().meetingId) return;
    // 停止采集会同步登记尾段，排队中的编码和重传继续使用原会话。
    stopCapture();
    set({ meetingId: null, level: 0, mixed: false, caption: "" });
    if (!queue.length) window.removeEventListener("beforeunload", warnUnload);
  },
}));

function stopCapture() {
  captions?.stop();
  captions = null;
  tracks.forEach(t => t.stop());
  tracks = [];
  streams.forEach(s => s.getTracks().forEach(x => x.stop()));
  streams = [];
  if (ctx) { void ctx.close(); ctx = null; }
}

async function startRecording(m: Meeting, withSystem: boolean, showCaptions: boolean) {
  const set = useRecorder.setState;
  set({ error: null });
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") throw new Error(t("这个浏览器不能录音"));
  let mic: MediaStream;
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    const name = (e as DOMException)?.name;
    if (name === "NotAllowedError" || name === "SecurityError") throw new Error(t("没有麦克风权限：请在浏览器地址栏旁允许本网站使用麦克风"));
    if (name === "NotFoundError") throw new Error(t("没有找到麦克风"));
    throw new Error(window.isSecureContext ? t("无法打开麦克风") : t("无法打开麦克风（需要 HTTPS 访问）"));
  }
  let sys: MediaStream | null = null;
  let warning: string | null = null;
  if (withSystem) {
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
      warning = t("共享里没有声音，这次只录麦克风：要录会议声音，请选择会议所在的标签页，并打开「同时分享标签页音频」。Mac 上的 Chrome 只能分享标签页的声音；用桌面版飞书、腾讯会议、Zoom 开会时请用 Mac 录音助手");
    }
  }
  const session = crypto.randomUUID();
  const sessionStart = Date.now();
  streams = sys ? [mic, sys] : [mic];
  const emit = (track: Track) => (chunks: Int16Array[], at: number, duration: number, seq: number, peak: number) => {
    if (peak < SILENCE || duration < 500) return;
    enqueue({ session, start: sessionStart, meetingId: m.id, track, seq, at, duration, chunks, tries: 0 });
  };
  try {
    ctx = new AudioContext();
    const c = ctx;
    const level = (v: number) => set({ level: v });
    const sysAudio = sys ? new MediaStream(sys.getAudioTracks()) : null;
    tracks = sysAudio
      ? [new TrackRecorder(c, mic, "me", emit("me"), level), new TrackRecorder(c, sysAudio, "others", emit("others"))]
      : [new TrackRecorder(c, mic, "room", emit("room"), level)];
    tracks.forEach((t) => t.start());
    // 实时字幕：两轨时把两路声音混在一起送
    if (showCaptions) {
      try {
        let src = mic;
        if (sysAudio) {
          const dest = c.createMediaStreamDestination();
          c.createMediaStreamSource(mic).connect(dest);
          c.createMediaStreamSource(sysAudio).connect(dest);
          src = dest.stream;
        }
        captions = new LiveCaptions(c, src, (text) => set({ caption: text }));
        captions.start();
      } catch {
        // 字幕是可选项，浏览器拒绝建立识别连接时仍要继续录音。
        captions?.stop();
        captions = null;
      }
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
    set({ meetingId: m.id, title: m.title, startedAt: sessionStart, mixed: !!sys, level: 0, error: warning, caption: "" });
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

function enqueue(c: Omit<Pending, "blob"> & { chunks: Int16Array[] }) {
  // Ogg Opus（30 秒约 120 KB，WAV 要 960 KB）；浏览器编不了时用 WAV（各家识别服务都认）
  const { chunks, ...rest } = c;
  // 先按采集顺序进入队列，防止停止后异步编码尚未完成就撤销离页提示。
  const blob = encodeOggOpus(chunks).catch(() => null).then(encoded => encoded ?? pcmWav(chunks));
  const p: Pending = { ...rest, blob };
  queue.push(p);
  useRecorder.setState({ queued: queue.length });
  void pump();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      const p = queue[0];
      try {
        await MeetingsAPI.chunk(p.meetingId, { session: p.session, track: p.track, seq: p.seq, at: p.at, start: p.start, duration: p.duration }, await p.blob);
        queue.shift();
        useRecorder.setState({ queued: queue.length, uploadError: null });
      } catch (e) {
        const status = (e as { status?: number }).status ?? 0;
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          queue.shift(); // 服务器不收（会议被删了等）：丢掉这段
          useRecorder.setState({ queued: queue.length, uploadError: e instanceof Error ? e.message : String(e) });
          continue;
        }
        p.tries++;
        useRecorder.setState({ uploadError: navigator.onLine ? t("上传失败，正在重试") : t("网络断了，恢复后自动补传") });
        await new Promise((r) => setTimeout(r, Math.min(30_000, 2000 * 2 ** Math.min(p.tries, 4))));
      }
    }
  } finally {
    pumping = false;
    if (!queue.length && !useRecorder.getState().meetingId) window.removeEventListener("beforeunload", warnUnload);
  }
}

if (typeof window !== "undefined") window.addEventListener("online", () => void pump());

/// 0:03:12
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
