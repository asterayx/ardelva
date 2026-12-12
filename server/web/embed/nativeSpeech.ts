// App 里的听写和剪贴板（笔记编辑器、翻译页共用）。听写：录音由 App 做（Ardelva/Notes/DictationMic.swift），PCM 一块块交给网页；
// 实时识别的 WebSocket 网页在 ardelva-embed:// 里连不了服务器，由 App 转发（同一文件的 SpeechSocketRelay，App 一侧只开、发、收、关）。
// 切句、识别、插入还是网页同一份 ui/notes/dictation.ts。
import type { DictationOptions, PcmSource } from "../ui/notes/dictation";
import type { OpenSpeechStream, SpeechSocket, StreamEvent } from "../lib/speechstream";
import { post } from "./bridge";

let mic: { onPcm: (pcm: Int16Array) => void; resolve: () => void; reject: (e: Error) => void } | null = null;
/// App 那边的录音被打断了（来电等）：交给正在听写的页面
let interrupted: ((reason: string | null) => void) | null = null;

const nativeMic: PcmSource = {
  start: (onPcm) => new Promise<void>((resolve, reject) => {
    mic = { onPcm, resolve, reject };
    post("mic", { on: true });
  }),
  stop: () => {
    if (!mic) return;
    mic = null;
    post("mic", { on: false });
  },
};

function pcmOf(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length & ~1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

let socketSeq = 0;
const sockets = new Map<number, SpeechSocket & { readyState: number }>();

function bytesB64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const nativeStream: OpenSpeechStream = (onEvent, onClose) => {
  const id = ++socketSeq;
  const sock: SpeechSocket & { readyState: number } = {
    readyState: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    send(data) {
      if (sock.readyState !== 1) return;
      post("speechSend", typeof data === "string" ? { id, text: data } : { id, b64: bytesB64(data) });
    },
    close() {
      if (sock.readyState >= 2) return;
      sock.readyState = 3;
      sockets.delete(id);
      post("speechClose", { id });
    },
  };
  sock.onmessage = (e: { data: unknown }) => {
    if (typeof e.data !== "string") return;
    try { onEvent(JSON.parse(e.data) as StreamEvent); } catch { /* 忽略 */ }
  };
  sock.onclose = () => onClose();
  sockets.set(id, sock);
  post("speechOpen", { id });
  return sock;
};

/// 听写用 App 的录音和转发；onInterrupted：App 那边的录音停了（reason 是给用户看的原因），页面该结束听写
export function nativeDictation(onInterrupted: (reason: string | null) => void): DictationOptions {
  interrupted = onInterrupted;
  return { source: nativeMic, openStream: nativeStream };
}

/// 剪贴板由 App 读写（内置网页的地址不算安全来源，读写不了系统剪贴板）
let pasteWaiting: ((text: string) => void) | null = null;
export const nativeClipboard = {
  copy: (text: string) => post("copy", { text }),
  paste: () => new Promise<string>((resolve) => {
    pasteWaiting?.("");
    pasteWaiting = resolve;
    post("paste");
  }),
};

/// App 调的（window.ardelva.…）
export const speechHooks = {
  /// 剪贴板里的文字（回答 paste）
  clipboardText: (text: string) => { const w = pasteWaiting; pasteWaiting = null; w?.(text); },
  pcm: (b64: string) => mic?.onPcm(pcmOf(b64)),
  micStarted: () => mic?.resolve(),
  micError: (msg: string) => { const m = mic; mic = null; m?.reject(new Error(msg)); },
  /// 原生那边停了（来电等打断）：已经录到的照样识别完
  micEnded: (reason: string | null) => { mic = null; interrupted?.(reason); },
  /// 转发的实时识别连接：open / message（服务器发来的文字）/ close
  speechSocket: (id: number, type: string, data?: string) => {
    const s = sockets.get(id);
    if (!s) return;
    if (type === "open") { s.readyState = 1; s.onopen?.(); }
    else if (type === "message") s.onmessage?.({ data });
    else { s.readyState = 3; sockets.delete(id); s.onclose?.(); }
  },
};
