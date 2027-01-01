// 检索服务用的 HTTP 小工具：超时 + 429/5xx 时退避重试一次
import { safeFetch } from "../netguard";

export class HTTPError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const sleep = (ms: number, signal?:AbortSignal|null) => new Promise<void>((resolve,reject) => {
  signal?.throwIfAborted();
  const cancel=()=>{clearTimeout(timer);reject(signal?.reason);};
  const timer=setTimeout(()=>{signal?.removeEventListener("abort",cancel);resolve();},ms);
  signal?.addEventListener("abort",cancel,{once:true});
});

/// 重试前等待的毫秒数（测试里可以调小）
export const retryConfig = { baseDelayMs: 800, maxDelayMs: 8000 };

const TIMEOUT_ERR = /\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b|timed?\s*out/i;
const NETWORK_ERR = /network connection lost|fetch failed|failed to fetch|load failed|socket|hang up|TLS|SSL|certificate|\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_[A-Z0-9_]+)\b/i;

function localizeTransportError(e: unknown, timeoutMs: number): Error {
  const err = e as (Error & { code?: string; cause?: { code?: string; message?: string } }) | null;
  if (err?.name === "TimeoutError") return new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
  if (err?.name === "AbortError") return new Error("请求已取消");
  const raw = [err?.message, err?.code, err?.cause?.code, err?.cause?.message].filter(Boolean).join(" ") || String(e);
  if (TIMEOUT_ERR.test(raw)) return new Error("连接超时");
  if (NETWORK_ERR.test(raw)) return new Error("无法连接到服务，请检查服务地址和网络状态");
  return new Error(`网络错误：${err?.message ?? String(e)}`);
}

export async function sendJSON(url: string, init: RequestInit, timeoutMs = 60000, beforeSend?: () => void | Promise<void>): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    const check = beforeSend?.();
    if (check) await check;
    let res: Response;
    try {
      res = await safeFetch(url, { ...init, redirect: "manual", signal: init.signal ? AbortSignal.any([init.signal,AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw localizeTransportError(e, timeoutMs);
    }
    const text = await res.text();
    if (res.ok) {
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`返回的不是 JSON：${text.slice(0, 300)}`);
      }
    }
    if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
      // Retry-After（秒）优先，否则固定退避
      const ra = Number(res.headers.get("retry-after"));
      const delay = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, retryConfig.maxDelayMs) : retryConfig.baseDelayMs;
      await sleep(delay,init.signal);
      continue;
    }
    const detail = text.trim().slice(0, 300);
    throw new HTTPError(res.status, detail ? `HTTP ${res.status}：${detail}` : `HTTP ${res.status}`);
  }
}
