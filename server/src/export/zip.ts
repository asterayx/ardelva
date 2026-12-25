/// 写 ZIP（只用 stored 不压缩）。Office 文档就是 ZIP 包，存储方式完全合法。

const encoder = new TextEncoder();

const table: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/// MS-DOS 时间/日期（Worker 里是 UTC）
function dosTime(d: Date): [number, number] {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time & 0xffff, date & 0xffff];
}

/// 小端字节缓冲
class Bytes {
  private parts: Uint8Array[] = [];
  length = 0;
  le16(v: number) { this.append(new Uint8Array([v & 0xff, (v >>> 8) & 0xff])); }
  le32(v: number) { this.append(new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff])); }
  append(b: Uint8Array) { this.parts.push(b); this.length += b.length; }
  appendAll(other: Bytes) { for (const p of other.parts) this.append(p); }
  copyTo(out: Uint8Array, offset: number): number {
    let o = offset;
    for (const p of this.parts) { out.set(p, o); o += p.length; }
    return o;
  }
  concat(): Uint8Array {
    const out = new Uint8Array(this.length);
    this.copyTo(out, 0);
    return out;
  }
}

export class ZipWriter {
  private body = new Bytes();
  private central = new Bytes();
  private count = 0;

  add(name: string, content: Uint8Array | string): void {
    const data = typeof content === "string" ? encoder.encode(content) : content;
    const nameData = encoder.encode(name);
    const crc = crc32(data);
    const offset = this.body.length;
    const [time, date] = dosTime(new Date());

    const local = this.body;
    local.le32(0x04034b50);
    local.le16(20);          // 解压所需版本
    local.le16(0x0800);      // 文件名为 UTF-8
    local.le16(0);           // stored
    local.le16(time); local.le16(date);
    local.le32(crc);
    local.le32(data.length); local.le32(data.length);
    local.le16(nameData.length); local.le16(0);
    local.append(nameData);
    local.append(data);

    const c = this.central;
    c.le32(0x02014b50);
    c.le16(20); c.le16(20);
    c.le16(0x0800); c.le16(0);
    c.le16(time); c.le16(date);
    c.le32(crc);
    c.le32(data.length); c.le32(data.length);
    c.le16(nameData.length);
    c.le16(0); c.le16(0); c.le16(0); c.le16(0);
    c.le32(0);
    c.le32(offset);
    c.append(nameData);
    this.count += 1;
  }

  finish(): Uint8Array {
    const bodyLen = this.body.length;
    const centralLen = this.central.length;
    const out = new Uint8Array(bodyLen + centralLen + 22);
    let o = 0;
    o = this.body.copyTo(out, o);
    o = this.central.copyTo(out, o);
    const dv = new DataView(out.buffer, out.byteOffset + o, 22);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(4, 0, true);
    dv.setUint16(6, 0, true);
    dv.setUint16(8, this.count, true);
    dv.setUint16(10, this.count, true);
    dv.setUint32(12, centralLen, true);
    dv.setUint32(16, bodyLen, true);
    dv.setUint16(20, 0, true);
    return out;
  }
}
