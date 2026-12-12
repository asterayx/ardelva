// 实时语音识别（听写边说边出字）：浏览器 ⇄ 服务器 ⇄ 识别服务的 WebSocket 转发。
//
// 识别服务用 vLLM 的实时接口（`vllm serve` 部署的 Qwen3-ASR 等，WebSocket {Base URL}/realtime）：
//   服务端先发 {"type":"session.created","id":…}；
//   客户端发 session.update（model、language、prompt，打过补丁的还认 chunk_duration_ms）→ input_audio_buffer.commit（开始）→ 一路 input_audio_buffer.append
//   （base64 的 16 kHz 单声道 PCM16）→ 说完发 input_audio_buffer.commit {"final":true}；
//   服务端回 transcription.delta（追加的文字，不回改）、transcription.done（全文）、error。
//   识别服务的增强版（session.update 带 transcription_mode:"rolling"，见 SPEECH_REALTIME_MODE）回 session.updated 确认，
//   之后发 transcription.partial {revision, text}：这一句到目前为止的全文，会回头改字、改标点，revision 只增不减、每句从头算。
//   一个连接里可以一句接一句：上一句 commit final、等到 transcription.done 后再 commit 开始下一句。
//   浏览器的说话检测（web/lib/vad.ts）判断一句说完（静音 500 ms）时发 {"type":"commit"}，这里就换句：
//   马上 commit final 让识别服务把这一句识别完（不用等攒够一个分块），下一句等再有声音时才开始；
//   换句时（等 done 的那一会儿）收到的声音先存着，下一句开始后再送，一点不丢。
//   一句多长不另外限制（按停顿分句最准，硬切会切在词中间）；部署的识别服务限制一句的长度时
//   （例如报 "Maximum utterance duration is 60 seconds"），设 SPEECH_REALTIME_MAX_SEC，送满就这样换句。
//
// 浏览器这一侧（GET /api/speech/stream，WebSocket）：
//   浏览器 → 服务器：二进制帧 = 16 kHz 单声道 PCM16（小端），文字帧 {"type":"commit"} = 这一句说完了（接着可能还有下一句），
//   {"type":"end"} = 整个听写说完了；
//   浏览器开头可以发 {"type":"hello","partial":true}：认 partial，服务器就改发 {"type":"partial","sentence","text"}
//   （第 sentence 句现在的全文，覆盖显示；句子从 0 数），不再发 delta；没说的（旧版）照旧收 delta。
//   服务器 → 浏览器：{"type":"ready","chunkMs"?,"mode"?}、{"type":"delta","text"}、{"type":"done","text"}、{"type":"error","message"}，
//   以及 {"type":"unavailable","reason"}：这个识别服务没有实时接口（只能整段识别），浏览器改用整段识别。
//
// 不是 vLLM 的实时接口（没有这个地址、OpenAI 的 Realtime 等别的协议、模型不支持）一律算 unavailable，
// 结果在这个对象里记 10 分钟，免得每次听写都先试一次。

import { applySpeechFixes, type SpeechFixRef } from "./meetings/transcript";

export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", fn: () => void): void;
}

export interface StreamTarget {
  /// 缓存「没有实时接口」用的键
  key: string;
  url: string;
  headers: Headers;
  model: string;
  language: string | null;
  prompt: string | null;
  /// 确认过的识别纠错：识别出的文字里直接替换
  fixes?: SpeechFixRef[];
  /// 这个识别服务设置的分段时长（毫秒）；不写用 StreamDeps.chunkMs
  chunkMs?: number;
}

/// 用户在识别服务里关掉了实时识别：告诉浏览器 unavailable（带 disabled），浏览器不记成「没有实时接口」，打开后马上就用
export class StreamDisabled extends Error {}

export interface StreamDeps {
  /// 准备连接参数（出错时抛出的消息作为 unavailable 的原因）
  target(): Promise<StreamTarget>;
  /// 连上游；连不上返回 null 和原因（HTTP 状态码等）
  connect(t: StreamTarget): Promise<{ ws: SocketLike } | { error: string }>;
  /// 计时器（测试里换掉）
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  /// 一句送满这么多字节的声音就换下一句；不设置是不限制（见 speechMaxUtteranceBytes）
  utteranceBytes?: number;
  /// 请识别服务用哪种识别模式（session.update 的 transcription_mode，例如 rolling）；不设置不发
  mode?: string;
  /// 识别服务多少毫秒的声音出一段结果（session.update 的 chunk_duration_ms）；不设置时用识别服务的默认（Qwen3-ASR 是 5 秒）
  chunkMs?: number;
}

/// 实时识别分段时长的默认值：2 秒（第一段灰字约 2.7 秒出来；1 秒太短，错词、漏词明显多）
export const DEFAULT_CHUNK_MS = 2000;

/// 读 SPEECH_REALTIME_CHUNK_MS：没设置是 2000，0 是不发（用识别服务自己的默认），其他值限制在 1000–5000
export function speechChunkMs(raw: string | undefined): number | undefined {
  if (raw == null || raw.trim() === "") return DEFAULT_CHUNK_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_CHUNK_MS;
  if (n <= 0) return undefined;
  return Math.min(5000, Math.max(1000, Math.round(n)));
}

/// 读 SPEECH_REALTIME_MAX_SEC：一句最长送多少秒的声音，送满就换下一句。没设置或 0 是不限制，其他值至少 10 秒
export function speechMaxUtteranceBytes(raw: string | undefined): number | undefined {
  const n = Number(raw ?? "");
  if (!raw?.trim() || !Number.isFinite(n) || n <= 0) return undefined;
  return 16000 * 2 * Math.max(10, Math.round(n));
}

/// 等上游 session.created
const HANDSHAKE_MS = 8000;
/// 发完 session.update 后等一下，看模型名、语言有没有被拒绝（vLLM 接受时不回消息）
const SETTLE_MS = 400;
/// 说完后等 transcription.done
const FINISH_MS = 30_000;
/// 握手期间先存着的声音（16 kHz × 2 字节 × 30 秒）
const MAX_PENDING_BYTES = 16000 * 2 * 30;
/// 一次听写最长
const MAX_SESSION_MS = 30 * 60_000;
/// 「没有实时接口」记多久
const UNAVAILABLE_TTL = 10 * 60_000;

/// 识别服务 → 到什么时候之前不再试、上次为什么不行（之后的回答里带上原因，方便排查）
const unavailableUntil = new Map<string, { until: number; reason: string }>();

/// Qwen3-ASR 每段输出前面是「language Chinese<asr_text>」（没指定语言时；静音段是「language None<asr_text>」）。
/// vLLM 的整段接口会去掉，实时接口原样发出来，这里去掉；标记可能被拆在两次 delta 里，可能是标记开头的尾巴先留着
const TAG = /language [A-Za-z]+(?: [A-Za-z]+)?<asr_text>/g;
const TAG_PREFIX = /^language(?: [A-Za-z]*(?: [A-Za-z]*)?(?:<[a-z_]*)?)?$/;
function tagStart(tail: string): boolean {
  if (tail.length > 40) return false;
  if ("language".startsWith(tail)) return true;
  if (!TAG_PREFIX.test(tail)) return false;
  const lt = tail.indexOf("<");
  return lt < 0 || "<asr_text>".startsWith(tail.slice(lt));
}

/// 按识别纠错替换。错误写法可能被拆在两次 delta 里：可能是某个错误写法开头的尾巴先留着，
/// 发出去的是「留下的尾巴之前的全部文字替换后」比上次多出来的部分
export class FixFilter {
  private text = "";
  private sent = 0;
  private readonly longest: number;
  constructor(private readonly fixes: SpeechFixRef[]) {
    this.longest = Math.max(0, ...fixes.map((f) => f.wrong.length));
  }
  push(delta: string): string {
    if (!this.fixes.length) return delta;
    this.text += delta;
    let keep = this.text.length;
    for (let i = Math.max(0, this.text.length - this.longest + 1); i < this.text.length; i++) {
      const tail = this.text.slice(i);
      if (this.fixes.some((f) => f.wrong.length > tail.length && f.wrong.startsWith(tail))) { keep = i; break; }
    }
    return this.emit(this.text.slice(0, keep));
  }
  flush(): string { return this.fixes.length ? this.emit(this.text) : ""; }
  private emit(upTo: string): string {
    const out = applySpeechFixes(upTo, this.fixes);
    if (out.length <= this.sent) return "";
    const d = out.slice(this.sent);
    this.sent = out.length;
    return d;
  }
  fix(text: string): string { return this.fixes.length ? applySpeechFixes(text, this.fixes) : text; }
}

/// 实时识别分块处的毛病（灰字用；正文另外整段识别，不受影响）：
/// 识别服务一块一块地识别，每块都当成话说完了，块尾补一个「。」（偶尔是「！」「？」），被切开的字下一块开头又出一遍，
/// 例如「卷起千。千堆雪」「望长城。内外」。这里：句尾标点先留着，同一句后面还有字就去掉它，并去掉下一块开头和前面重复的字；
/// 这一句真说完了（识别服务回 done，浏览器的说话检测停顿 500 ms 时会让它结束一句）才发出句尾标点。
/// 代价：一句里没停顿、恰好在块尾的真句号也会被去掉；前后真的重复的字（「谢谢。谢谢」）会少一遍。
const SEAM_PUNCT = /[。！？]+$/;
/// 下一块开头最多去掉几个重复的字
const SEAM_OVERLAP = 8;
export class SeamFilter {
  /// 这一句已经发出去的文字（找重复用）
  private said = "";
  /// 留着的句尾标点
  private held = "";
  /// 去掉块尾标点以后，下一块开头还在比对是否和前面重复的文字
  private probe: string | null = null;
  /// 全部发出去的文字
  all = "";

  push(delta: string): string {
    if (!delta) return "";
    let s = delta;
    if (this.held) { this.held = ""; this.probe = ""; }
    if (this.probe !== null) {
      this.probe += s;
      const r = this.resolve(false);
      if (r === null) return "";
      s = r;
    }
    const m = s.match(SEAM_PUNCT);
    if (m) { this.held = m[0]; s = s.slice(0, -m[0].length); }
    return this.emit(s);
  }

  /// 这一句说完了：留着的都发出去
  end(): string {
    let out = "";
    if (this.probe !== null) out += this.emit(this.resolve(true) ?? "");
    out += this.emit(this.held);
    this.held = "";
    this.said = "";
    return out;
  }

  /// 比对完了返回去掉重复后的文字；还可能更长地重复（final 时不等）返回 null
  private resolve(final: boolean): string | null {
    const p = this.probe ?? "";
    const max = Math.min(SEAM_OVERLAP, this.said.length);
    if (!final) {
      for (let k = p.length + 1; k <= max; k++) if (this.said.slice(-k).startsWith(p)) return null;
    }
    let best = 0;
    for (let k = Math.min(max, p.length); k >= 1; k--) if (p.startsWith(this.said.slice(-k))) { best = k; break; }
    this.probe = null;
    return p.slice(best);
  }

  private emit(s: string): string {
    this.said += s;
    this.all += s;
    return s;
  }
}

/// 全文（rolling 模式的 partial / done）去掉语言标记；不是最终结果时，结尾像是标记开头的也先去掉
export function stripTags(text: string, final: boolean): string {
  let s = text.replace(TAG, "");
  if (!final) {
    const i = s.lastIndexOf("language");
    if (i >= 0 && tagStart(s.slice(i))) s = s.slice(0, i);
  }
  return s;
}

/// 读 SPEECH_REALTIME_MODE：请识别服务用的识别模式（rolling），没设置不发
export function speechRealtimeMode(raw: string | undefined): string | undefined {
  const m = raw?.trim().toLowerCase();
  return m && /^[a-z_]+$/.test(m) ? m : undefined;
}

export class TagFilter {
  private raw = "";
  private sent = 0;
  push(delta: string): string {
    this.raw += delta;
    const clean = this.raw.replace(TAG, "");
    let keep = clean.length;
    for (let i = Math.max(this.sent, clean.length - 40); i < clean.length; i++) {
      if (clean[i] === "l" && tagStart(clean.slice(i))) { keep = i; break; }
    }
    const out = clean.slice(this.sent, keep);
    this.sent = Math.max(this.sent, keep);
    return out;
  }
  flush(): string {
    const clean = this.raw.replace(TAG, "");
    const out = clean.slice(this.sent);
    this.sent = clean.length;
    return out;
  }
  get text(): string { return this.raw.replace(TAG, ""); }
}

/// 测试用
export function resetStreamCache() { unavailableUntil.clear(); }

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function bytesOf(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/// 转发一次听写。client 是已经 accept 的浏览器连接
export function relaySpeech(client: SocketLike, deps: StreamDeps, now = () => Date.now()): void {
  type Phase = "connecting" | "settling" | "streaming" | "finishing" | "closed";
  let phase: Phase = "connecting";
  let upstream: SocketLike | null = null;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let ended = false;
  const filter = new TagFilter();
  const seam = new SeamFilter();
  let fixer = new FixFilter([]);
  let timer: unknown = null;
  let key = "";
  const started = now();

  const sendClient = (msg: Record<string, unknown>) => { try { client.send(JSON.stringify(msg)); } catch { /* 浏览器已经断开 */ } };
  const sendUp = (msg: Record<string, unknown>) => { try { upstream?.send(JSON.stringify(msg)); } catch { /* 上游已经断开 */ } };
  const arm = (ms: number, fn: () => void) => { if (timer != null) deps.clearTimeout(timer); timer = deps.setTimeout(fn, ms); };

  const close = (msg: Record<string, unknown> | null) => {
    if (phase === "closed") return;
    phase = "closed";
    if (timer != null) deps.clearTimeout(timer);
    if (msg) sendClient(msg);
    try { upstream?.close(1000); } catch { /* 忽略 */ }
    try { client.close(1000); } catch { /* 忽略 */ }
    pending = [];
  };
  const unavailable = (reason: string) => {
    if (key) unavailableUntil.set(key, { until: now() + UNAVAILABLE_TTL, reason });
    close({ type: "unavailable", reason });
  };
  const fail = (message: string) => close({ type: "error", message });

  /// 浏览器认 partial（开头发过 {"type":"hello","partial":true}）：每次发这一句的全文，前面的字可以改；
  /// 不认的（旧版）发 delta，只追加
  let partialClient = false;
  let sentText = false;
  /// 识别服务发 transcription.partial（rolling 模式：这一句的最新全文，会回头改字、改标点）；revision 只增不减，每句从头算
  let rolling = false;
  let revision = 0;
  /// 第几句、这一句现在的文字、旧版浏览器已经收到的这一句的文字、说完了的句子
  let sentence = 0;
  let cur = "";
  let curSent = "";
  const sentences: string[] = [];
  /// 这一句的文字变了
  const showSentence = (text: string) => {
    if (text === cur && (partialClient || text === curSent)) return;
    cur = text;
    if (partialClient) { sentText = true; sendClient({ type: "partial", sentence, text }); return; }
    // 旧版浏览器只能追加：接着前面的才发，改了前面的字就等它再接上（灰字而已，正文另外识别）
    if (text.length > curSent.length && text.startsWith(curSent)) {
      sendClient({ type: "delta", text: text.slice(curSent.length) });
      sentText = true;
      curSent = text;
    }
  };
  /// 逐字追加的识别服务来了新字（先去掉语言标记、分块处的毛病，再按纠错替换）
  const appendText = (out: string) => { if (out) showSentence(cur + out); };
  /// rolling 模式的全文：去掉语言标记，按纠错替换
  const cleanFull = (text: string, final: boolean) => fixer.fix(stripTags(text, final));
  /// 一句结束。text：识别服务给的这一句的最终文字（rolling 模式）
  const closeSentence = (text?: unknown) => {
    if (rolling) { if (typeof text === "string") showSentence(cleanFull(text, true)); }
    else appendText(fixer.push(seam.push(filter.flush()) + seam.end()) + fixer.flush());
    sentences.push(cur);
    sentence++;
    cur = "";
    curSent = "";
    revision = 0;
  };
  const done = (text?: unknown) => {
    closeSentence(text);
    close({ type: "done", text: sentences.join("").trim() });
  };

  const utteranceBytes = deps.utteranceBytes ?? Infinity;
  /// 请识别服务多少毫秒出一段（target 准备好后定）
  let chunkMs: number | undefined;
  /// 识别服务确认接受的识别模式（session.updated）
  let acceptedMode: string | undefined;
  /// 这一句已经送了多少；正在换句（等上一句的 done）；有一句开着（发过开始的 commit、还没 commit final）
  let sentBytes = 0;
  let switching = false;
  let open = false;
  /// 结束这一句（送满了，或者浏览器说这一句说完了），等 done 再开始下一句
  const endUtterance = () => {
    switching = true;
    open = false;
    sendUp({ type: "input_audio_buffer.commit", final: true });
    arm(FINISH_MS, () => fail("timeout"));
  };
  const appendUp = (bytes: Uint8Array) => {
    if (!bytes.byteLength) return;
    if (switching) { pending.push(bytes.slice()); return; }
    if (!open) { sendUp({ type: "input_audio_buffer.commit" }); open = true; }
    sendUp({ type: "input_audio_buffer.append", audio: base64(bytes) });
    sentBytes += bytes.byteLength;
    if (sentBytes >= utteranceBytes && !ended) endUtterance();
  };
  /// 上一句的 done 到了：把这期间存着的声音送上去（有的话就开始下一句）
  const nextUtterance = () => {
    switching = false;
    sentBytes = 0;
    if (timer != null) deps.clearTimeout(timer);
    timer = null;
    const waiting = pending;
    pending = [];
    for (const p of waiting) appendUp(p);
    if (ended && !switching) finishUp();
  };
  /// 整个说完：开着的这一句 commit final 等 done；没有开着的句子就直接结束
  const finishUp = () => {
    if (!open) { done(); return; }
    phase = "finishing";
    open = false;
    sendUp({ type: "input_audio_buffer.commit", final: true });
    arm(FINISH_MS, done);
  };

  const onClientData = (data: unknown) => {
    if (phase === "closed") return;
    const bytes = bytesOf(data);
    if (bytes) {
      if (ended) return;
      if (now() - started > MAX_SESSION_MS) { ended = true; if (phase === "streaming" && !switching) finishUp(); return; }
      if (phase === "streaming") appendUp(bytes);
      else if (pendingBytes + bytes.byteLength <= MAX_PENDING_BYTES) {
        // 先复制：底层缓冲区可能被复用
        pending.push(bytes.slice());
        pendingBytes += bytes.byteLength;
      }
      return;
    }
    let msg: any;
    try { msg = JSON.parse(String(data)); } catch { return; }
    // 新版浏览器开头说一声认 partial（已经发过字的就不换了，免得两种混着）
    if (msg?.type === "hello") { if (!sentText) partialClient = msg.partial === true; return; }
    if (msg?.type === "end" && !ended) {
      ended = true;
      // 正在换句时等上一句的 done 再收尾（nextUtterance）
      if (phase === "streaming" && !switching) finishUp();
    }
    // 一句说完（浏览器的说话检测）：马上让识别服务把这一句识别完。还在握手时就不管（声音存着，接着送就是）
    if (msg?.type === "commit" && !ended && phase === "streaming" && open && !switching) endUtterance();
  };
  // 二进制帧有时是 Blob（经过开发服务器的代理时）：要异步读，所以按顺序排队处理，免得 end 跑到声音前面
  let queue: Promise<void> = Promise.resolve();
  client.addEventListener("message", (e) => {
    const data = e.data;
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      queue = queue.then(async () => onClientData(await data.arrayBuffer())).catch(() => undefined);
    } else {
      queue = queue.then(() => onClientData(data));
    }
  });
  client.addEventListener("close", () => close(null));
  client.addEventListener("error", () => close(null));

  void (async () => {
    let t: StreamTarget;
    try {
      t = await deps.target();
    } catch (e) {
      close({ type: "unavailable", reason: e instanceof Error ? e.message : String(e), ...(e instanceof StreamDisabled ? { disabled: true } : {}) });
      return;
    }
    key = t.key;
    chunkMs = t.chunkMs ?? deps.chunkMs;
    fixer = new FixFilter(t.fixes ?? []);
    const cached = unavailableUntil.get(key);
    if (cached && cached.until > now()) { close({ type: "unavailable", reason: `cached: ${cached.reason}` }); return; }
    arm(HANDSHAKE_MS, () => unavailable("timeout"));
    let r: Awaited<ReturnType<StreamDeps["connect"]>>;
    try {
      r = await deps.connect(t);
    } catch (e) {
      r = { error: e instanceof Error ? e.message : String(e) };
    }
    if ((phase as Phase) === "closed") { if ("ws" in r) try { r.ws.close(1000); } catch { /* 忽略 */ } return; }
    if ("error" in r) { unavailable(r.error); return; }
    upstream = r.ws;

    const ready = () => {
      if (phase !== "settling") return;
      phase = "streaming";
      if (timer != null) deps.clearTimeout(timer);
      timer = null;
      // 带上请识别服务多久出一段，App 的调试日志里看得到
      sendClient({ type: "ready", ...(chunkMs ? { chunkMs } : {}), ...(acceptedMode ? { mode: acceptedMode } : {}) });
      const waiting = pending;
      pending = [];
      for (const p of waiting) appendUp(p);
      if (ended && !switching) finishUp();
    };

    upstream.addEventListener("message", (e) => {
      if (phase === "closed") return;
      let msg: any;
      try { msg = JSON.parse(String(e.data)); } catch { return; }
      const type = msg?.type;
      if (phase === "connecting") {
        // vLLM：{"type":"session.created","id":…}；OpenAI Realtime 也叫 session.created，但带 session 对象、协议不同
        if (type !== "session.created" || msg.session !== undefined) { unavailable(String(type ?? "unknown")); return; }
        phase = "settling";
        // chunk_duration_ms：多久出一段灰字。没打这个补丁的 vLLM 不认识这个字段，会忽略它
        // transcription_mode：请识别服务用 rolling 模式（发可以回改的 transcription.partial），见 SPEECH_REALTIME_MODE
        sendUp({ type: "session.update", model: t.model, ...(t.language ? { language: t.language } : {}), ...(t.prompt ? { prompt: t.prompt } : {}), ...(chunkMs ? { chunk_duration_ms: chunkMs } : {}),
          ...(deps.mode ? { transcription_mode: deps.mode } : {}) });
        sendUp({ type: "input_audio_buffer.commit" });
        open = true;
        arm(SETTLE_MS, ready);
        return;
      }
      if (type === "error") {
        const message = typeof msg.error === "string" ? msg.error : String(msg.error?.message ?? msg.message ?? "error");
        // 还没开始：模型名不对、不支持实时识别等，当作没有实时接口
        if (phase === "settling") unavailable(message);
        else fail(message);
        return;
      }
      // 识别服务确认了设置（新版才有）：记下它接受的识别模式，带在 ready 里
      if (type === "session.updated") {
        const m = msg.transcription_mode ?? msg.session?.transcription_mode;
        if (typeof m === "string") acceptedMode = m;
        if (acceptedMode === "rolling") rolling = true;
        ready();
        return;
      }
      if (type === "transcription.partial" && typeof msg.text === "string") {
        ready();
        rolling = true;
        const r = Number(msg.revision);
        if (Number.isFinite(r)) { if (r <= revision) return; revision = r; }
        showSentence(cleanFull(msg.text, false));
        return;
      }
      if (type === "transcription.delta" && typeof msg.delta === "string" && msg.delta) {
        ready();
        // rolling 模式以 partial 为准（识别服务可能同时还发 delta）
        if (!rolling) appendText(fixer.push(seam.push(filter.push(msg.delta))));
        return;
      }
      if (type === "transcription.done") {
        ready();
        if (switching) {
          // 一句结束（整个结束时 done() 里结束最后一句）
          closeSentence(msg.text);
          nextUtterance();
        } else done(msg.text);
      }
    });
    upstream.addEventListener("close", () => {
      if (phase === "connecting" || phase === "settling") unavailable("closed");
      else if (phase === "finishing") done();
      else fail("closed");
    });
    upstream.addEventListener("error", () => {
      if (phase === "connecting" || phase === "settling") unavailable("error");
      else fail("error");
    });
  })();
}
