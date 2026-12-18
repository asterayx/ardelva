import { config, oggOpusSupported, type Encoder, type WebCodecs } from "./oggopus";

/// 每句一个编码器，最多合并 5 个 20 ms 的 Opus 包。串行处理 commit，
/// 等前一句 flush 完再发送分句标记，防止异步回调把尾音送进下一句。
export class StreamOpus {
  private encoder?: Encoder;
  private queue = Promise.resolve();
  private closed = false;
  private selected = false;
  private samples = 0;
  private sent = 0;
  private packets: Uint8Array[] = [];

  constructor(private send: (data: ArrayBuffer | string) => void, private failed: () => void) {}

  push(data: ArrayBuffer | string) {
    this.queue = this.queue.then(async () => {
      if (this.closed) return;
      if (!this.selected) {
        const supported = await oggOpusSupported();
        if (this.closed) return;
        if (!supported) { this.send(data); return; }
        this.send(JSON.stringify({ type: "opus" }));
        this.selected = true;
      }
      if (typeof data === "string") {
        if (this.encoder) {
          await this.encoder.flush();
          if (this.closed) return;
          this.emit();
          if (this.sent !== this.samples) throw new Error("opus tail");
          this.encoder.close();
          this.encoder = undefined;
          this.sent = this.samples = 0;
        }
        this.send(data);
        return;
      }
      const g = globalThis as unknown as Required<WebCodecs>;
      if (!this.encoder) {
        this.encoder = new g.AudioEncoder({
          output: chunk => {
            if (this.closed) return;
            try {
              const packet = new Uint8Array(chunk.byteLength);
              chunk.copyTo(packet);
              this.packets.push(packet);
              if (this.packets.length === 5) this.emit();
            } catch { this.abort(); }
          },
          error: () => this.abort(),
        });
        this.encoder.configure(config(16000));
      }
      const length = data.byteLength / 2;
      const frame = new g.AudioData({ format: "s16", sampleRate: 16000, numberOfFrames: length,
        numberOfChannels: 1, timestamp: this.samples * 1e6 / 16000, data });
      this.samples += length;
      try { this.encoder.encode(frame); } finally { frame.close(); }
    }).catch(() => this.abort());
  }

  private emit() {
    const packets = this.packets;
    this.packets = [];
    // 去掉首包 6.5 ms 预读和 flush 的尾部填充，服务端按有效样本数裁剪。
    const count = Math.min(this.samples - this.sent, packets.length * 320 - (this.sent ? 0 : 104));
    if (count <= 0) return;
    const bytes = new Uint8Array(packets.reduce((size, p) => size + 2 + p.length, 2));
    const view = new DataView(bytes.buffer);
    view.setUint16(0, count);
    let offset = 2;
    for (const packet of packets) {
      view.setUint16(offset, packet.length);
      bytes.set(packet, offset + 2);
      offset += 2 + packet.length;
    }
    this.send(bytes.buffer);
    this.sent += count;
  }

  private abort() {
    if (this.closed) return;
    this.close();
    this.failed();
  }

  close() {
    this.closed = true;
    try { this.encoder?.close(); } catch { /* 编码错误时浏览器已关闭 */ }
    this.encoder = undefined;
  }
}
