// 把 16 kHz 单声道 PCM16 编成 Ogg Opus（audio/ogg）：听写的正文识别用，比 WAV 小近十倍。
// 识别服务在公网上收 WAV 很慢（28 秒的声音约 900 KB，识别要 28 秒），收 Ogg Opus（32 kbps，约 110 KB）只要 5 秒左右。
// 编码用浏览器自带的 WebCodecs AudioEncoder（Chrome、Edge、Firefox、Safari 26 / iOS 26 起）；
// 不支持的（旧系统的 App 内置网页等）返回 null，调用的地方照旧送 WAV。
// Ogg 封装按 RFC 7845：第一页 OpusHead、第二页 OpusTags，之后每页放约 1 秒的 Opus 包；granule 按 48 kHz 计。

/// 正文识别用 32 kbps（识别服务建议正文 32–48 kbps，比实时识别的 24 kbps 高，先保证识别得准）
const BITRATE = 32_000;
/// Opus 每帧 20 ms
const FRAME_US = 20_000;
/// 解码时开头要丢掉的样本数（48 kHz）：libopus 编码器的预读
const PRE_SKIP = 312;
/// 每页最多放几个包（20 ms 一个，约 1 秒）
const PACKETS_PER_PAGE = 50;

export type Encoder = {
  configure(c: unknown): void;
  encode(d: unknown): void;
  flush(): Promise<void>;
  close(): void;
};
export type WebCodecs = {
  AudioEncoder?: { new(init: { output: (chunk: any) => void; error: (e: unknown) => void }): Encoder; isConfigSupported(c: unknown): Promise<{ supported?: boolean }> };
  AudioData?: new (init: unknown) => { close(): void };
};

export function config(rate: number) {
  return { codec: "opus", sampleRate: rate, numberOfChannels: 1, bitrate: BITRATE, opus: { frameDuration: FRAME_US, format: "opus" } };
}

/// 这个浏览器能编 Opus 吗（结果记住）
let supported: Promise<boolean> | null = null;
export function oggOpusSupported(rate = 16000): Promise<boolean> {
  const g = globalThis as unknown as WebCodecs;
  if (!g.AudioEncoder || !g.AudioData) return Promise.resolve(false);
  supported ??= g.AudioEncoder.isConfigSupported(config(rate)).then((r) => !!r.supported, () => false);
  return supported;
}

/// 编成 Ogg Opus；浏览器不支持或编码出错返回 null
export async function encodeOggOpus(chunks: Int16Array[], rate = 16000): Promise<Blob | null> {
  if (!(await oggOpusSupported(rate))) return null;
  const g = globalThis as unknown as Required<WebCodecs>;
  const total = chunks.reduce((n, c) => n + c.length, 0);
  if (!total) return null;
  const packets: { data: Uint8Array; samples: number }[] = [];
  let failed = false;
  try {
    const enc = new g.AudioEncoder({
      output: (chunk: any) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        // duration 是微秒；没有时按 20 ms 一帧
        const samples = chunk.duration ? Math.round(chunk.duration * 48 / 1000) : 960;
        packets.push({ data, samples });
      },
      error: () => { failed = true; },
    });
    enc.configure(config(rate));
    // 一秒一块交给编码器
    let t = 0;
    const merged = chunks.length === 1 ? chunks[0] : concat(chunks, total);
    for (let i = 0; i < merged.length; i += rate) {
      const part = merged.subarray(i, Math.min(merged.length, i + rate));
      const d = new g.AudioData({ format: "s16", sampleRate: rate, numberOfFrames: part.length, numberOfChannels: 1, timestamp: Math.round(t * 1e6 / rate), data: part.slice() });
      enc.encode(d);
      d.close();
      t += part.length;
    }
    await enc.flush();
    enc.close();
  } catch {
    return null;
  }
  if (failed || !packets.length) return null;
  return new Blob(oggPages(packets, PRE_SKIP + Math.round(total * 48000 / rate), rate) as BlobPart[], { type: "audio/ogg" });
}

function concat(chunks: Int16Array[], total: number): Int16Array {
  const out = new Int16Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/// Ogg 页：OpusHead、OpusTags，再是 Opus 包。end：最后一页的 granule（去掉编码器补的尾巴）
export function oggPages(packets: { data: Uint8Array; samples: number }[], end: number, inputRate: number): Uint8Array[] {
  const serial = (Math.random() * 0xffffffff) >>> 0;
  let seq = 0;
  const pages: Uint8Array[] = [];
  const page = (list: Uint8Array[], granule: number, flags: number) => { pages.push(oggPage(list, granule, serial, seq++, flags)); };

  const head = new Uint8Array(19);
  const hv = new DataView(head.buffer);
  head.set(ascii("OpusHead"), 0);
  head[8] = 1; // 版本
  head[9] = 1; // 声道
  hv.setUint16(10, PRE_SKIP, true);
  hv.setUint32(12, inputRate, true);
  hv.setInt16(16, 0, true); // 增益
  head[18] = 0; // 声道映射
  page([head], 0, 0x02);

  const vendor = ascii("ardelva");
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  const tv = new DataView(tags.buffer);
  tags.set(ascii("OpusTags"), 0);
  tv.setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  tv.setUint32(12 + vendor.length, 0, true);
  page([tags], 0, 0);

  let granule = 0;
  for (let i = 0; i < packets.length; i += PACKETS_PER_PAGE) {
    const group = packets.slice(i, i + PACKETS_PER_PAGE);
    for (const p of group) granule += p.samples;
    const last = i + PACKETS_PER_PAGE >= packets.length;
    page(group.map((p) => p.data), last ? Math.min(granule, end) : granule, last ? 0x04 : 0);
  }
  return pages;
}

function ascii(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function oggPage(packets: Uint8Array[], granule: number, serial: number, seq: number, flags: number): Uint8Array {
  const lacing: number[] = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) { lacing.push(255); n -= 255; }
    lacing.push(n);
  }
  const body = packets.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + body);
  const v = new DataView(out.buffer);
  out.set(ascii("OggS"), 0);
  out[4] = 0;
  out[5] = flags;
  v.setUint32(6, granule % 0x100000000, true);
  v.setUint32(10, Math.floor(granule / 0x100000000), true);
  v.setUint32(14, serial, true);
  v.setUint32(18, seq, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let o = 27 + lacing.length;
  for (const p of packets) { out.set(p, o); o += p.length; }
  v.setUint32(22, crc32(out), true);
  return out;
}

let table: Uint32Array | null = null;
/// Ogg 的 CRC32（多项式 0x04c11db7，不反转，初值 0）
export function crc32(data: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      table[i] = r >>> 0;
    }
  }
  let crc = 0;
  for (let i = 0; i < data.length; i++) crc = ((crc << 8) ^ table[((crc >>> 24) ^ data[i]) & 0xff]) >>> 0;
  return crc;
}
