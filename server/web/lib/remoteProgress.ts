/// 只在服务器上的大附件打开时的下载进度（deviceCore 取文件时报告，可能在 Worker 里）：用 BroadcastChannel 传到界面
const NAME = "ardelva-remote-download";
export type RemoteProgress = { id: string; loaded: number; total: number | null; done?: boolean };

let sender: BroadcastChannel | null | undefined;
export function reportRemoteProgress(p: RemoteProgress) {
  if (sender === undefined) sender = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(NAME);
  sender?.postMessage(p);
}

export function watchRemoteProgress(id: string, on: (p: RemoteProgress) => void) {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const ch = new BroadcastChannel(NAME);
  ch.onmessage = (e: MessageEvent<RemoteProgress>) => { if (e.data?.id === id) on(e.data); };
  return () => ch.close();
}
