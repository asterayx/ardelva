// 编辑器里的网页代码照常调 /api/…（NotesAPI 等）：这里把这些请求转给 App，由 App 用本机的笔记库回答。
// 附件原文件（/api/notes/raw）和预览外壳页（/api/preview）直接由 App 的自定义地址提供，不经过这里
import { post } from "./bridge";

type Reply = { status: number; body: string; base64?: boolean };
const waiting = new Map<number, (r: Reply) => void>();
let seq = 0;
const TIMEOUT = 60_000;

async function blobBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

export function installFetchShim() {
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/") || url.pathname === "/api/preview" || url.pathname === "/api/notes/raw") {
      return original(input, init);
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    // 上传文件时的类型（服务器按它认图片格式等），App 转发时带上
    const contentType = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("content-type") ?? undefined;
    const raw = init?.body;
    let body: string | undefined;
    let base64: string | undefined;
    if (typeof raw === "string") body = raw;
    else if (raw instanceof Blob) base64 = await blobBase64(raw);
    else if (raw instanceof ArrayBuffer) base64 = await blobBase64(new Blob([raw]));
    const id = ++seq;
    // App 没回答（页面被挂起、App 那边出错）时不能一直等：超时后按网络错误处理，调用方会显示错误或重试
    const r = await new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new TypeError("App did not answer")); }, TIMEOUT);
      const signal = init?.signal;
      signal?.addEventListener("abort", () => { clearTimeout(timer); waiting.delete(id); reject(signal.reason ?? new DOMException("Aborted", "AbortError")); }, { once: true });
      waiting.set(id, (reply) => { clearTimeout(timer); resolve(reply); });
      post("api", { id, method, path: url.pathname.slice("/api".length) + url.search, body, base64, contentType: base64 === undefined ? undefined : contentType });
    });
    // 图片等二进制内容 App 用 base64 送回来
    if (r.base64) return new Response(Uint8Array.from(atob(r.body), (c) => c.charCodeAt(0)), { status: r.status });
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
  };
}

/// App 回答了第 id 个请求
export function apiReply(id: number, status: number, body: string, base64 = false) {
  const done = waiting.get(id);
  waiting.delete(id);
  done?.({ status, body, base64 });
}
