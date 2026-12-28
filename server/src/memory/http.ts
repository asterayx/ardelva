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

export async function sendJSON(url: string, init: RequestInit, timeoutMs = 60000, beforeSend?: () => void | Promise<void>): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    const check = beforeSend?.();
    if (check) await check;
    let res: Response;
    try {
      res = await safeFetch(url, { ...init, redirect: "manual", signal: init.signal ? AbortSignal.any([init.signal,AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const err = e as Error;
      if (err?.name === "TimeoutError") throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
      throw new Error(`网络错误：${err?.message ?? String(e)}`);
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
    throw new HTTPError(res.status, `HTTP ${res.status}：${text.slice(0, 300)}`);
  }
}
