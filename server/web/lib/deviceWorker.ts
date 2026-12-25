import { configureSqlEngine, localRequestCore } from "./deviceCore";
import { sqlite } from "./deviceService";

configureSqlEngine(sqlite());

export type DeviceWorkerRequest = {
  id: number;
  user: string;
  path: string;
  method?: string;
  headers: [string, string][];
  body?: string | ArrayBuffer | Uint8Array | Blob | null;
  timeZone: string;
};

export type DeviceWorkerReply =
  | {
      id: number;
      ok: true;
      status: number;
      statusText: string;
      headers: [string, string][];
      body: ArrayBuffer;
      events: [string, string | null][];
    }
  | {
      id: number;
      ok: false;
      error: string;
    };

const workerScope = globalThis as unknown as {
  addEventListener(type: "message", listener: (event: MessageEvent<DeviceWorkerRequest | { cancel: number }>) => void): void;
  postMessage(message: DeviceWorkerReply, transfer?: Transferable[]): void;
};

const activeControllers = new Map<number, AbortController>();

// Serialize worker execution per queue so warm SQL.Database sessions hit cleanly without cloning WASM heaps.
let queue: Promise<void> = Promise.resolve();

workerScope.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if ("cancel" in msg) {
    activeControllers.get(msg.cancel)?.abort();
    return;
  }
  const ctl = new AbortController();
  activeControllers.set(msg.id, ctl);
  const run = async () => {
    try {
      ctl.signal.throwIfAborted();
      const { response, events } = await localRequestCore(
        msg.user,
        msg.path,
        {
          method: msg.method,
          headers: msg.headers,
          body: (msg.body as BodyInit | null | undefined) ?? undefined,
          signal: ctl.signal,
        },
        msg.timeZone,
      );
      const body = await response.arrayBuffer();
      const headers: [string, string][] = [];
      response.headers.forEach((value, key) => { headers.push([key, value]); });
      workerScope.postMessage(
        { id: msg.id, ok: true, status: response.status, statusText: response.statusText, headers, body, events },
        [body],
      );
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      workerScope.postMessage({ id: msg.id, ok: false, error });
    } finally {
      activeControllers.delete(msg.id);
    }
  };
  queue = queue.then(run, run);
});
