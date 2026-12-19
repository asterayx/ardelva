// 个人听写和会议字幕共用一条传输协议。等服务器确认格式后再按原顺序发送音频和句末标记。
import { SpeechPartial } from "../../src/speechPartial";
import { StreamOpus } from "./streamOpus";
import { STREAM_RATE, type OpenSpeechStream, type SpeechSocket, type StreamEvent } from "./speechstream";

export class SpeechTransport {
  private ws?: SpeechSocket;
  private timeout?: ReturnType<typeof setTimeout>;
  private pending: (ArrayBuffer | string)[] = [];
  private bytes = 0;
  private ready = false;
  private opus?: StreamOpus;
  private disableOpus = false;

  constructor(private connect: OpenSpeechStream, private event: (e: StreamEvent) => void, private disconnected: () => void) {}

  open() {
    this.close();
    try {
      let sentence = -1;
      let partial = new SpeechPartial();
      const ws = this.connect(e => {
        if (ws !== this.ws) return;
        if (e.type === "partial") {
          if (!Number.isSafeInteger(e.sentence) || e.sentence < 0 || e.sentence < sentence) return;
          if (e.sentence !== sentence) {
            sentence = e.sentence;
            partial = new SpeechPartial();
          }
          if (!partial.accept(e)) return;
          if (partial.count !== undefined) e = { ...e, stable_chars: partial.count };
        }
        if (e.type === "error" && e.message === "opus") this.disableOpus = true;
        if (e.type === "ready") {
          if (this.ready) return;
          clearTimeout(this.timeout);
          this.ready = true;
          if (e.opus && !this.disableOpus) {
            this.opus = new StreamOpus(data => this.write(ws, data), () => {
              if (ws !== this.ws) return;
              this.disableOpus = true;
              this.fail(ws);
            });
          }
          for (const data of this.pending.splice(0)) {
            if (ws !== this.ws) return;
            this.send(data);
          }
        }
        if (ws === this.ws) this.event(e);
      }, () => this.fail(ws));
      this.ws = ws;
      this.timeout = setTimeout(() => this.fail(ws), 10_000);
      ws.onopen = () => this.write(ws, JSON.stringify({ type: "hello", partial: true }));
    } catch { this.disconnected(); }
  }

  send(data: ArrayBuffer | string) {
    const ws = this.ws;
    if (!ws) return;
    if (!this.ready) {
      this.bytes += typeof data === "string" ? data.length : data.byteLength;
      // 重连要先回放最多 45 秒未写入音频，再容纳等待握手的 10 秒。
      if (this.bytes > STREAM_RATE * 2 * 60) return this.fail(ws);
      this.pending.push(data);
    } else if (this.opus) this.opus.push(data);
    else this.write(ws, data);
  }

  private write(ws: SpeechSocket, data: ArrayBuffer | string) {
    if (ws !== this.ws) return;
    try { ws.send(data); } catch { this.fail(ws); }
  }

  private fail(ws: SpeechSocket) {
    if (ws !== this.ws) return;
    this.close();
    this.disconnected();
  }

  close() {
    clearTimeout(this.timeout);
    const ws = this.ws;
    this.ws = undefined;
    this.opus?.close();
    this.opus = undefined;
    this.ready = false;
    this.pending = [];
    this.bytes = 0;
    if (!ws) return;
    ws.onopen = ws.onclose = ws.onmessage = null;
    try { ws.close(); } catch { /* already closed */ }
  }
}
