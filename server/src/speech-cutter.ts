// 会议录音在哪里切段：不再每 30 秒硬切（常把一个词、一句话切成两半，两段各认一半，交界处错字、丢字），
// 而是和听写一样在停顿处切：
// - 这一段满 minMs（15 秒）后，一句说完（连续静音 hangoverMs）或本来就没在说话，马上切；
// - 一直没停顿：过了 softMs（27 秒）遇到一小段安静（词和词之间）就切；
// - 到了 maxMs（30 秒）无论如何切。
// 说话检测和听写的 VAD（web/lib/vad.ts）同一套：能量（每帧均方根，16 位整数的刻度）比噪声底大约 10 dB 算有声音。
// 每帧报一次「有没有开始说话 / 一句说完 / 该切了」：一句说完也给会议的实时字幕用（让识别服务结束一句）。
// 网页（web/lib/meetings.ts）用这一份；iPhone / iPad（Ardelva/Notes/SpeechCutter.swift）和 Mac 录音助手用照着写的 Swift 版，
// 两边用同一份对照用例（test/fixtures/speech-cutter.json）。只用 ECMAScript 自带的东西。

export interface CutterOptions {
  /// 每帧多少毫秒（网页按 20 ms 算；iPhone 用录音电平时是 100 ms）
  frameMs?: number;
  minMs?: number;
  softMs?: number;
  maxMs?: number;
  /// 连续静音多久算一句说完
  hangoverMs?: number;
}

export interface CutterStep {
  /// 这一帧开始说话（之前 startMs 的几帧算进来）
  started: boolean;
  /// 这一帧一句说完
  ended: boolean;
  /// 在这一帧之后切段（这一帧属于前一段）
  cut: boolean;
  /// 现在是不是在说话
  speaking: boolean;
  /// 这一帧有没有声音
  voiced: boolean;
}

/// 比噪声底大这么多倍算有声音（约 +10 dB）
export const SPEECH_RATIO = 3.2;
/// 再安静的环境，低于这个也不算说话（约 -46 dBFS）
export const MIN_SPEECH_RMS = 160;
/// 连续有声音多久才算开始说话（免得一下咔哒声就开始）
const START_MS = 40;
/// 说话状态中，仅当能量持续低于此值且起伏极小（平稳环境底噪，而非有起伏的人声）时，才允许噪声底缓慢抬升
const MAX_SPEECH_NOISE = 800;
const FLAT_RATIO = 1.8;
const FLAT_MS = 1000;

export class SpeechCutter {
  private readonly startFrames: number;
  private readonly hangoverFrames: number;
  private readonly minFrames: number;
  private readonly softFrames: number;
  private readonly maxFrames: number;
  private readonly flatLimit: number;
  private readonly frameMs: number;
  private noise = 60;
  private speaking = false;
  private loud = 0;
  private quiet = 0;
  private flatFrames = 0;
  private flatRef = 0;
  /// 这一段已经多少帧
  private frames = 0;

  constructor(o: CutterOptions = {}) {
    const f = o.frameMs ?? 20;
    this.frameMs = f;
    this.startFrames = Math.max(1, Math.ceil(START_MS / f));
    this.hangoverFrames = Math.max(1, Math.ceil((o.hangoverMs ?? 500) / f));
    this.minFrames = Math.round((o.minMs ?? 15000) / f);
    this.softFrames = Math.round((o.softMs ?? 27000) / f);
    this.maxFrames = Math.round((o.maxMs ?? 30000) / f);
    this.flatLimit = Math.max(1, Math.ceil(FLAT_MS / f));
  }

  get inSpeech() { return this.speaking; }
  /// 这一段已经录了多少毫秒
  get segmentMs() { return this.frames * this.frameMs; }

  /// 一帧的音量（均方根，16 位整数的刻度：0～32768）
  push(level: number): CutterStep {
    const voiced = level >= Math.max(MIN_SPEECH_RMS, this.noise * SPEECH_RATIO);
    const upStep = Math.pow(1.003, this.frameMs / 20);
    // 噪声底：遇到更安静的快速降下来；非说话状态或持续平稳中低底噪时缓慢跟上，连续讲话期间不随人声指数抬升
    if (level < this.noise) {
      this.noise = this.noise * 0.7 + level * 0.3;
    } else if (!this.speaking) {
      this.noise = Math.min(level, this.noise * upStep);
    } else {
      if (level <= MAX_SPEECH_NOISE && this.flatRef > 0 && level <= this.flatRef * FLAT_RATIO && this.flatRef <= level * FLAT_RATIO) {
        this.flatFrames++;
      } else {
        this.flatFrames = 0;
        this.flatRef = level;
      }
      if (this.flatFrames >= this.flatLimit) {
        this.noise = Math.min(level, this.noise * upStep);
      }
    }
    let started = false;
    let ended = false;
    if (!this.speaking) {
      this.loud = voiced ? this.loud + 1 : 0;
      if (this.loud >= this.startFrames) {
        this.speaking = true;
        this.quiet = 0;
        this.flatFrames = 0;
        this.flatRef = level;
        started = true;
      }
    } else {
      this.quiet = voiced ? 0 : this.quiet + 1;
      if (this.quiet >= this.hangoverFrames) {
        this.speaking = false;
        this.loud = 0;
        this.flatFrames = 0;
        this.flatRef = 0;
        ended = true;
      }
    }
    this.frames++;
    const cut = (this.frames >= this.minFrames && !this.speaking)
      || (this.frames >= this.softFrames && !voiced)
      || this.frames >= this.maxFrames;
    if (cut) this.frames = 0;
    return { started, ended, cut, speaking: this.speaking, voiced };
  }
}

/// 一段 16 位 PCM 的均方根
export function pcmRms(pcm: Int16Array, from = 0, to = pcm.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += pcm[i] * pcm[i];
  return to > from ? Math.sqrt(sum / (to - from)) : 0;
}
