// Workers 禁止从字节动态编译 Wasm。入口静态导入模块，这里只实例化。
// 同一 isolate 共用 libopus 和同步调用的收发缓冲，每条连接独占解码状态。
type Lib = {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(ptr: number): void;
  opus_decoder_get_size(channels: number): number;
  opus_decoder_init(state: number, rate: number, channels: number): number;
  opus_decode(state: number, packet: number, length: number, pcm: number, samples: number, fec: number): number;
};
export interface StreamDecoder {
  decode(data: Uint8Array): Uint8Array;
  reset(): void;
  close(): void;
}

const MAX_PACKET = 1275;
const SAMPLES = 320; // 16 kHz 单声道，每帧 20 ms

function load(module: WebAssembly.Module) {
  const unsupported = () => { throw new Error("opus wasi"); };
  const lib = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: { fd_seek: unsupported, fd_write: unsupported, fd_close: unsupported, proc_exit: unsupported },
    env: { emscripten_notify_memory_growth() {} },
  }).exports as unknown as Lib;
  const packet = lib.malloc(MAX_PACKET), pcm = lib.malloc(SAMPLES * 2);
  if (!packet || !pcm) throw new Error("opus memory");
  return { lib, packet, pcm };
}

export function opusFactory(module: WebAssembly.Module) {
  let shared: ReturnType<typeof load> | undefined;
  return (initialSkip = 104): StreamDecoder => {
    if (!Number.isInteger(initialSkip) || initialSkip < 0 || initialSkip > SAMPLES) throw new Error("opus skip");
    const { lib, packet, pcm } = shared ??= load(module);
    let state = lib.malloc(lib.opus_decoder_get_size(1));
    if (!state) throw new Error("opus memory");
    let skip = 0;
    function reset() {
      if (!state || lib.opus_decoder_init(state, 16000, 1) !== 0) throw new Error("opus init");
      skip = initialSkip; // WebCodecs Opus 默认预读 6.5 ms (104)；原生 AudioToolbox 可按 primeInfo 协商
    }
    function close() {
      if (state) lib.free(state);
      state = 0;
    }
    try { reset(); } catch (e) { close(); throw e; }
    return {
      close, reset,
      decode(data) {
        // 大端 u16 有效样本数，随后至多 5 个 [u16 长度, Opus 包]。
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const count = view.getUint16(0);
        if (!state || !count || count > 5 * SAMPLES - skip) throw new Error("opus size");
        const out = new Uint8Array(count * 2);
        let offset = 2, written = 0;
        while (offset < data.length) {
          const n = view.getUint16(offset);
          offset += 2;
          if (!n || n > MAX_PACKET || offset + n > data.length || written >= count) throw new Error("opus packet");
          new Uint8Array(lib.memory.buffer, packet, n).set(data.subarray(offset, offset + n));
          if (lib.opus_decode(state, packet, n, pcm, SAMPLES, 0) !== SAMPLES) throw new Error("opus frame");
          const take = Math.min(SAMPLES - skip, count - written);
          out.set(new Uint8Array(lib.memory.buffer, pcm + skip * 2, take * 2), written * 2);
          written += take;
          skip = 0;
          offset += n;
        }
        if (written !== count) throw new Error("opus truncated");
        return out;
      },
    };
  };
}
