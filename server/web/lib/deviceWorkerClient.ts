import type { DeviceWorkerReply, DeviceWorkerRequest } from "./deviceWorker";

type Pending = {
  resolve: (value: { response: Response; events: [string, string | null][] } | null) => void;
  reject: (reason: unknown) => void;
  cleanup?: () => void;
};

let worker: Worker | null | false = null;
let workerReady = false;
let nextId = 0;
const pending = new Map<number, Pending>();

function getWorker(): Worker | null {
  if (worker === false) return null;
  if (worker) return worker;
  if (
    typeof window === "undefined" ||
    typeof Worker === "undefined" ||
    typeof location === "undefined" ||
    (location.protocol !== "http:" && location.protocol !== "https:")
  ) {
    worker = false;
    return null;
  }
  try {
    const w = new Worker(new URL("./deviceWorker.ts", import.meta.url), { type: "module" });
    w.addEventListener("message", (event: MessageEvent<DeviceWorkerReply>) => {
      workerReady = true;
      const msg = event.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      entry.cleanup?.();
      if (msg.ok) {
        entry.resolve({
          response: new Response(msg.body, { status: msg.status, statusText: msg.statusText, headers: msg.headers }),
          events: msg.events,
        });
      } else {
        entry.reject(new Error(msg.error));
      }
    });
    w.addEventListener("error", (event) => {
      event.preventDefault();
      const ready = workerReady;
      const err = new Error(event.message || "本机知识库后台线程异常");
      for (const [, entry] of pending) {
        entry.cleanup?.();
        if (ready) entry.reject(err);
        else entry.resolve(null);
      }
      pending.clear();
      try { w.terminate(); } catch { /* ignore */ }
      worker = false;
    });
    worker = w;
    return w;
  } catch {
    worker = false;
    return null;
  }
}

function normalizeBody(body: RequestInit["body"]): { ok: true; value: DeviceWorkerRequest["body"]; transfer: Transferable[] } | { ok: false } {
  if (body == null || typeof body === "string" || body instanceof Blob) return { ok: true, value: body ?? undefined, transfer: [] };
  if (body instanceof URLSearchParams) return { ok: true, value: body.toString(), transfer: [] };
  if (body instanceof ArrayBuffer) {
    const copy = body.slice(0);
    return { ok: true, value: copy, transfer: [copy] };
  }
  if (ArrayBuffer.isView(body)) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    return { ok: true, value: copy, transfer: [copy.buffer] };
  }
  return { ok: false };
}

export async function runInDeviceWorker(
  user: string,
  path: string,
  init: RequestInit,
  timeZone: string,
): Promise<{ response: Response; events: [string, string | null][] } | null> {
  const w = getWorker();
  if (!w) return null;
  init.signal?.throwIfAborted();
  const body = normalizeBody(init.body);
  if (!body.ok) return null;
  const headers: [string, string][] = [];
  new Headers(init.headers).forEach((v, k) => { headers.push([k, v]); });
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (!pending.delete(id)) return;
      w.postMessage({ cancel: id });
      reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const cleanup = init.signal
      ? () => init.signal?.removeEventListener("abort", onAbort)
      : undefined;
    init.signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(id, { resolve, reject, cleanup });
    const req: DeviceWorkerRequest = { id, user, path, method: init.method, headers, body: body.value, timeZone };
    w.postMessage(req, body.transfer);
  });
}
