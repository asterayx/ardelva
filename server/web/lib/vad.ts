// 听写的说话检测（VAD）：决定实时识别什么时候送声音、什么时候结束一句。
// 按识别服务给的建议（server/src/speech-stream.ts 的 vLLM 实时接口）：
// - 只送说话的部分，开始说话时把前面 300 ms 也补上（不吃掉第一个字）；
// - 连续静音 500 ms 算一句说完：马上让识别服务把这一句识别完（commit final），不用等攒够一个分块（2 秒），
//   短短一句也能马上出字；也省得识别服务白白处理静音。
// 用能量（每 20 ms 的均方根）判断，噪声底跟着环境慢慢调；不用 Silero（要带 ONNX 运行库和模型，内置网页会大很多）。
// 只影响灰字：正文是另外整段识别的（dictation.ts）。
//
// 用法：每来一块 16 kHz PCM16 调 push，按顺序处理返回的事件：audio 是要送出去的声音，end 是这一句说完了。

export type VadEvent = { type: "audio"; pcm: Int16Array } | { type: "end" };

export interface VadOptions {
  rate?: number;
  /// 开始说话时补上前面多久（毫秒）
  preRollMs?: number;
  /// 连续静音多久算一句说完（毫秒）
  hangoverMs?: number;
}

/// 每帧 20 ms
const FRAME_MS = 20;
/// 连续几帧有声音才算开始说话（免得一下咔哒声就开始）
const START_FRAMES = 2;
/// 比噪声底大这么多倍算有声音（约 +10 dB）
const SPEECH_RATIO = 3.2;
/// 再安静的环境，低于这个也不算说话（约 -46 dBFS）
const MIN_SPEECH_RMS = 160;
/// 说话状态中，仅当能量持续低于此值且起伏极小（平稳环境底噪，而非有起伏的人声）时，才允许噪声底缓慢抬升
const MAX_SPEECH_NOISE = 800;
const FLAT_RATIO = 1.8;
const FLAT_MS = 1000;

function frameRms(pcm: Int16Array, from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += pcm[i] * pcm[i];
  return to > from ? Math.sqrt(sum / (to - from)) : 0;
}

export class Vad {
  private readonly frame: number;
  private readonly preRollFrames: number;
  private readonly hangoverFrames: number;
  private readonly flatLimit: number;
  /// 没凑满一帧的样本
  private rest = new Int16Array(0);
  /// 静音时留着的最近几帧（开始说话时补上）
  private ring: Int16Array[] = [];
  private speaking = false;
  private loud = 0;
  private quiet = 0;
  private flatFrames = 0;
  private flatRef = 0;
  /// 噪声底（均方根）：遇到更安静的快速降下来；非说话状态或持续平稳中低底噪时缓慢往上跟上，
  /// 连续讲话期间绝不随人声指数抬升（防止长句中途被误判静音截断）。
  private noise = 60;

  constructor(opts: VadOptions = {}) {
    const rate = opts.rate ?? 16000;
    this.frame = Math.round(rate * FRAME_MS / 1000);
    this.preRollFrames = Math.ceil((opts.preRollMs ?? 300) / FRAME_MS);
    this.hangoverFrames = Math.ceil((opts.hangoverMs ?? 500) / FRAME_MS);
    this.flatLimit = Math.max(1, Math.ceil(FLAT_MS / FRAME_MS));
  }

  get inSpeech() { return this.speaking; }

  push(pcm: Int16Array): VadEvent[] {
    const all = this.rest.length ? concat(this.rest, pcm) : pcm;
    const out: VadEvent[] = [];
    let i = 0;
    for (; i + this.frame <= all.length; i += this.frame) this.onFrame(all.subarray(i, i + this.frame), out);
    this.rest = all.slice(i);
    return merge(out);
  }

  private onFrame(f: Int16Array, out: VadEvent[]) {
    const level = frameRms(f, 0, f.length);
    const voiced = level >= Math.max(MIN_SPEECH_RMS, this.noise * SPEECH_RATIO);
    if (level < this.noise) {
      this.noise = this.noise * 0.7 + level * 0.3;
    } else if (!this.speaking) {
      this.noise = Math.min(level, this.noise * 1.003);
    } else {
      if (level <= MAX_SPEECH_NOISE && this.flatRef > 0 && level <= this.flatRef * FLAT_RATIO && this.flatRef <= level * FLAT_RATIO) {
        this.flatFrames++;
      } else {
        this.flatFrames = 0;
        this.flatRef = level;
      }
      if (this.flatFrames >= this.flatLimit) {
        this.noise = Math.min(level, this.noise * 1.003);
      }
    }
    if (!this.speaking) {
      this.ring.push(f.slice());
      if (this.ring.length > this.preRollFrames + START_FRAMES) this.ring.shift();
      this.loud = voiced ? this.loud + 1 : 0;
      if (this.loud >= START_FRAMES) {
        this.speaking = true;
        this.quiet = 0;
        this.flatFrames = 0;
        this.flatRef = level;
        for (const r of this.ring) out.push({ type: "audio", pcm: r });
        this.ring = [];
      }
      return;
    }
    out.push({ type: "audio", pcm: f.slice() });
    this.quiet = voiced ? 0 : this.quiet + 1;
    if (this.quiet >= this.hangoverFrames) {
      this.speaking = false;
      this.loud = 0;
      this.flatFrames = 0;
      this.flatRef = 0;
      out.push({ type: "end" });
    }
  }
}

function concat(a: Int16Array, b: Int16Array): Int16Array {
  const r = new Int16Array(a.length + b.length);
  r.set(a);
  r.set(b, a.length);
  return r;
}

/// 连着的几段声音并成一块发（少发几条消息）
function merge(events: VadEvent[]): VadEvent[] {
  const out: VadEvent[] = [];
  let run: Int16Array[] = [];
  const flush = () => {
    if (!run.length) return;
    const n = run.reduce((s, x) => s + x.length, 0);
    const pcm = new Int16Array(n);
    let k = 0;
    for (const x of run) { pcm.set(x, k); k += x.length; }
    out.push({ type: "audio", pcm });
    run = [];
  };
  for (const e of events) {
    if (e.type === "audio") run.push(e.pcm);
    else { flush(); out.push(e); }
  }
  flush();
  return out;
}
