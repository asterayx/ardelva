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

export function readZip(data: Uint8Array): ZipReader {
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
    const name = dec.decode(data.subarray(p + 46, p + 46 + nameLen));
    map.set(name, { name, method, compSize, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  const bytes = async (name: string): Promise<Uint8Array | null> => {
    const e = map.get(name);
    if (!e) return null;
    const lp = e.offset;
    if (lp + 30 > data.byteLength) return null;
    const start = lp + 30 + v.getUint16(lp + 26, true) + v.getUint16(lp + 28, true);
    const raw = data.subarray(start, start + e.compSize);
    if (e.method === 0) return raw;
    if (e.method !== 8) return null;
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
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
