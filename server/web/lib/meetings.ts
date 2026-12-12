// 会议笔记：接口（/api/meetings/*）和网页录音。
// 录音每 30 秒切一段（每段是完整的音频文件），在浏览器里转成 16 kHz WAV 上传；服务器按顺序转写进转写稿。
// 只录麦克风时整段算「现场」（不分说话人）；同时共享会议声音（标签页 / 屏幕的声音）时分两轨：麦克风是「我」，共享的声音是「对方」。
// 上传失败的段留在内存队列里重试（关掉页面前会提醒）。
import { create } from "zustand";
import { api, ndjson, upload, type StreamHandlers } from "./api";
import { toWavWithLevel } from "./voice";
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
  /// 正在录这场会议的客户端（旧服务器没有）
  recording?: { session: string; device: string | null }[];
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
  /// 开始 / 停止录音时登记（别的设备就知道这边在录；旧服务器没有这个接口，失败不管）
  live: (id: string, session: string, recording: boolean) => api("POST", `/meetings/${id}/live`, { session, recording, device: t("网页版") }).catch(() => undefined),
  /// 别的客户端正在录的会议（开始录音前提示，免得同一场会录两份）
  recordingElsewhere: async (exceptSession?: string) => {
    const list = await MeetingsAPI.list().catch(() => [] as Meeting[]);
    return list.flatMap((m) => (m.recording ?? []).filter((r) => r.session !== exceptSession).map((r) => ({ meeting: m, device: r.device })));
  },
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

const SEGMENT_MS = 30_000;
/// 低于这个音量的整段不上传（静音）
const SILENCE = 0.006;

interface Pending { meetingId: string; track: Track; seq: number; at: number; duration: number; blob: Blob; tries: number }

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
  start: (m: Meeting, withSystem: boolean) => Promise<void>;
  stop: () => Promise<void>;
}

class TrackRecorder {
  private rec: MediaRecorder | null = null;
  private segStart = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private last: Promise<void> = Promise.resolve();
  seq = 0;

  constructor(private stream: MediaStream, readonly track: Track, private emit: (blob: Blob, at: number, duration: number, seq: number) => void) {}

  start() {
    this.begin();
    this.timer = setInterval(() => this.rotate(), SEGMENT_MS);
  }

  private begin(): MediaRecorder | null {
    if (!this.stream.getAudioTracks().some((t) => t.readyState === "live")) return null;
    const rec = new MediaRecorder(this.stream);
    const parts: Blob[] = [];
    const at = Date.now();
    const seq = this.seq++;
    rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    this.last = new Promise((done) => {
      rec.onstop = () => {
        if (parts.length) this.emit(new Blob(parts, { type: rec.mimeType || "audio/webm" }), at, Date.now() - at, seq);
        done();
      };
    });
    rec.start();
    this.rec = rec;
    this.segStart = at;
    return rec;
  }

  /// 切下一段：先开新的再停旧的，中间不丢声音
  private rotate() {
    const old = this.rec;
    this.begin();
    if (old && old.state !== "inactive") old.stop();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const r = this.rec;
    this.rec = null;
    if (r && r.state !== "inactive") r.stop();
    await this.last;
  }

  get since() { return this.segStart; }
}

let streams: MediaStream[] = [];
let tracks: TrackRecorder[] = [];
let session = "";
let sessionStart = 0;
let meter: { ctx: AudioContext; raf: number } | null = null;
let liveTimer: ReturnType<typeof setInterval> | null = null;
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

  start: async (m, withSystem) => {
    if (get().meetingId) return;
    set({ error: null });
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error(t("这个浏览器不能录音"));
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
    session = Math.random().toString(36).slice(2, 10);
    sessionStart = Date.now();
    streams = sys ? [mic, sys] : [mic];
    const emit = (track: Track) => (blob: Blob, at: number, duration: number, seq: number) => {
      void enqueue({ meetingId: m.id, track, seq, at, duration, blob, tries: 0 });
    };
    tracks = sys
      ? [new TrackRecorder(mic, "me", emit("me")), new TrackRecorder(new MediaStream(sys.getAudioTracks()), "others", emit("others"))]
      : [new TrackRecorder(mic, "room", emit("room"))];
    tracks.forEach((t) => t.start());
    // 停止共享（浏览器的「停止共享」按钮）：只停对方那一轨
    sys?.getAudioTracks()[0]?.addEventListener("ended", () => { void tracks.find((t) => t.track === "others")?.stop(); set({ mixed: false }); });
    mic.getAudioTracks()[0]?.addEventListener("ended", () => { void get().stop(); set({ error: t("麦克风断开了，录音已停止") }); });
    startMeter(mic, (level) => set({ level }));
    set({ meetingId: m.id, title: m.title, startedAt: sessionStart, mixed: !!sys, level: 0, error: warning });
    // 告诉别的设备这边在录（静音时不传录音，所以每 30 秒再说一次）
    void MeetingsAPI.live(m.id, session, true);
    const liveSession = session;
    liveTimer = setInterval(() => void MeetingsAPI.live(m.id, liveSession, true), 30_000);
    window.addEventListener("beforeunload", warnUnload);
  },

  stop: async () => {
    const id = get().meetingId;
    if (!id) return;
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = null;
    void MeetingsAPI.live(id, session, false);
    const t = tracks;
    tracks = [];
    await Promise.all(t.map((x) => x.stop()));
    streams.forEach((s) => s.getTracks().forEach((x) => x.stop()));
    streams = [];
    if (meter) { cancelAnimationFrame(meter.raf); void meter.ctx.close(); meter = null; }
    set({ meetingId: null, level: 0, mixed: false });
    if (!queue.length) window.removeEventListener("beforeunload", warnUnload);
  },
}));

function warnUnload(e: BeforeUnloadEvent) {
  if (!useRecorder.getState().meetingId && !queue.length) return;
  e.preventDefault();
  e.returnValue = "";
}

function startMeter(stream: MediaStream, on: (level: number) => void) {
  try {
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    let last = 0;
    const tick = (t: number) => {
      if (!meter) return;
      meter.raf = requestAnimationFrame(tick);
      if (t - last < 100) return;
      last = t;
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      on(Math.min(1, Math.sqrt(sum / buf.length) * 6));
    };
    meter = { ctx, raf: requestAnimationFrame(tick) };
  } catch { /* 没有音量条也能录 */ }
}

async function enqueue(p: Pending) {
  // 转成 WAV（各家识别服务都认），顺便跳过整段静音
  try {
    const r = await toWavWithLevel(p.blob);
    if (r.peak < SILENCE) return;
    p.blob = r.wav;
    p.duration = Math.round(r.seconds * 1000) || p.duration;
  } catch { /* 解码不了就原样上传 */ }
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
        await MeetingsAPI.chunk(p.meetingId, { session, track: p.track, seq: p.seq, at: p.at, start: sessionStart, duration: p.duration }, p.blob);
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
