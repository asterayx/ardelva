// 只读的 ZIP 读取（Office 文件是 ZIP 包）：读中央目录，用 DecompressionStream("deflate-raw") 解压。
// Worker、workerd 本地运行和 Node（单元测试）都能用。

interface Entry { name: string; method: number; compSize: number; size: number; offset: number }

export interface ZipReader {
  names(): string[];
  has(name: string): boolean;
  size(name: string): number;
  bytes(name: string): Promise<Uint8Array | null>;
  text(name: string): Promise<string | null>;
}

/// 单个条目、整个包解压后的上限（适配 Worker 128 MB 内存限制，避免 UTF-16 解码翻倍后 OOM）
export const MAX_ENTRY_BYTES = 25_000_000;
export const MAX_TOTAL_BYTES = 50_000_000;

export interface ZipOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

/// 文件名：标了 UTF-8 或本身就是合法 UTF-8 时按 UTF-8；否则多半是中文 Windows 自带压缩打的包（GBK）
function entryName(b: Uint8Array, utf8: boolean): string {
  if (utf8) return new TextDecoder().decode(b);
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b); } catch { /* 不是 UTF-8 */ }
  try { return new TextDecoder("gbk").decode(b); } catch { return new TextDecoder().decode(b); }
}

export function readZip(data: Uint8Array, opts?: ZipOptions): ZipReader {
  const maxEntry = opts?.maxEntryBytes ?? MAX_ENTRY_BYTES;
  const maxTotal = opts?.maxTotalBytes ?? MAX_TOTAL_BYTES;
  let inflated = 0;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let eocd = -1;
  for (let i = data.byteLength - 22; i >= Math.max(0, data.byteLength - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 Office 文件（无法读取 ZIP 结构）");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const map = new Map<string, Entry>();
  for (let i = 0; i < count && p + 46 <= data.byteLength && v.getUint32(p, true) === 0x02014b50; i++) {
    const method = v.getUint16(p + 10, true);
    const compSize = v.getUint32(p + 20, true);
    const size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true), extraLen = v.getUint16(p + 30, true), commentLen = v.getUint16(p + 32, true);
    const offset = v.getUint32(p + 42, true);
    if (p + 46 + nameLen > data.byteLength) break;
    const name = entryName(data.subarray(p + 46, p + 46 + nameLen), (v.getUint16(p + 8, true) & 0x800) !== 0);
    map.set(name, { name, method, compSize, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  const bytes = async (name: string): Promise<Uint8Array | null> => {
    const e = map.get(name);
    if (!e) return null;
    const lp = e.offset;
    if (lp + 30 > data.byteLength || v.getUint32(lp, true) !== 0x04034b50) return null;
    const start = lp + 30 + v.getUint16(lp + 26, true) + v.getUint16(lp + 28, true);
    if (start > data.byteLength || start + e.compSize > data.byteLength) throw new Error("ZIP 条目数据不完整");
    const raw = data.subarray(start, start + e.compSize);
    if (e.method === 0) {
      if (raw.byteLength > maxEntry || inflated + raw.byteLength > maxTotal) throw new Error("ZIP 解压后太大");
      inflated += raw.byteLength;
      return raw;
    }
    if (e.method !== 8) return null;
    // 解压后的大小有上限（压缩炸弹：几 KB 的条目能解出几 GB；不能信任中央目录里可伪造的 size，流式逐块累加核对）
    const limit = Math.min(maxEntry, maxTotal - inflated);
    if (limit < 0) throw new Error("ZIP 解压后太大");
    const reader = new Blob([raw as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`压缩包里的「${name}」解压后太大（超过 ${Math.max(1, Math.round(limit / 1e6))} MB）`);
      }
      chunks.push(value);
    }
    inflated += total;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return out;
  };

  return {
    names: () => [...map.keys()],
    has: (name) => map.has(name),
    size: (name) => map.get(name)?.size ?? 0,
    bytes,
    text: async (name) => {
      const b = await bytes(name);
      return b ? dec.decode(b) : null;
    },
  };
}
