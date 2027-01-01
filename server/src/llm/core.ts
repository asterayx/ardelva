import type { ChatMessage, Provider, RunRecord, ToolCall } from "../types";
import { parseHeaderLines } from "../tool";
import { finishApiStream } from "../apilog";
import { NetGuardError, safeFetch } from "../netguard";

export interface LLMToolSpec { name: string; description: string; schema: Record<string, unknown> }

export type LLMDelta = { kind: "text"; text: string } | { kind: "reasoning"; text: string };

export interface LLMUsage { input: number; output: number; cacheRead?: number; cacheWrite?: number }

export interface LLMResult {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  stopReason?: string;
  rawAnthropicContent?: unknown;
  /// 需要展示给用户的提示（拒答、截断等）
  notice?: string;
  usage?: LLMUsage;
}

/// 运行器预先从 R2 读好的附件内容，客户端同步使用；大批量图片可按批按需加载并及时释放
export interface AttachmentCache {
  base64(key: string): string | undefined;
  text(key: string): string | undefined;
  ensureBase64?(keys: string[]): Promise<void>;
  releaseBase64?(keys: string[]): void;
}

/// 派生图片（扫描页、文档内嵌图）的类型：按 key 的扩展名，默认 JPEG
export function imageMimeOf(key: string): string {
  const ext = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  return ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/jpeg";
}

export const emptyAttachmentCache: AttachmentCache = { base64: () => undefined, text: () => undefined };

export type ResponseFormat =
  | { type: "json_object" }
  | { type: "json_schema"; name: string; schema: Record<string, unknown>; strict?: boolean };

export interface CompleteOptions {
  system: string;
  messages: ChatMessage[];
  tools: LLMToolSpec[];
  attachments?: AttachmentCache;
  cacheKey?: string;
  budgetTurn?: RunRecord["budgetTurn"];
  /** Validated transcripts scoped to this conversation, keyed by attachment fileKey. */
  pageCache?: { get(key: string): string | undefined; set(key: string, text: string): void };
  onPages?: (done:number,total:number) => void;
  onDelta?: (d: LLMDelta) => void;
  /** 模型正在生成某个工具调用的参数（写笔记、建文件时可能持续几十秒）：工具名和已生成的参数长度 */
  onToolProgress?: (name: string, chars: number) => void;
  signal?: AbortSignal;
  /** Reauthorize this request after any backoff and before each transport attempt. */
  beforeSend?: (headers: Headers) => Promise<void>;
  /// 不要流式（例如记忆整理），即使服务商开了流式
  noStream?: boolean;
  /// 这次请求的思考强度（见 effort.ts）。不传时用服务商里固定的值（auto 不传）；null 表示不传
  effort?: string | null;
  /** vLLM direct fact lookups only. Does not limit the visible answer. */
  thinkingTokenBudget?: number;
  /// 结构化输出约束（支持的模型/网关优先走原生约束解码，400/422 不支持时客户端自动缓存降级）
  responseFormat?: ResponseFormat;
  /// 禁止本次调用工具但保留 tools 定义（用于熔断/子代理收尾：Anthropic 要求历史含 tool_use 时必须定义 tools）
  toolChoice?: "auto" | "none";
}

/// 实际发给模型的 effort
export function effortOf(p: { effort: string }, o: CompleteOptions): string | null {
  if (o.effort !== undefined) return o.effort;
  return p.effort && p.effort !== "auto" ? p.effort : null;
}

export interface LLMClient { complete(opts: CompleteOptions): Promise<LLMResult> }

export class LLMError extends Error {
  constructor(message: string, public status = 0, public retryable = false) { super(message); }
}

// MARK: 地址与请求头

export function rootBase(p: Provider): string {
  let base = (p.baseURL || "").trim().replace(/\/+$/, "");
  for (const suffix of ["/chat/completions", "/messages"]) {
    if (base.endsWith(suffix)) base = base.slice(0, -suffix.length);
  }
  return base;
}

export function isOfficialAnthropic(p: Provider): boolean {
  try { return new URL(rootBase(p)).host === "api.anthropic.com"; } catch { return false; }
}

export function providerHeaders(p: Provider, apiKey: string): Headers {
  const h = new Headers({ "content-type": "application/json" });
  if (p.format === "anthropic") {
    h.set("anthropic-version", p.anthropicVersion || "2023-06-01");
    if (apiKey) {
      if (p.authStyle === "bearer") h.set("authorization", `Bearer ${apiKey}`);
      else h.set("x-api-key", apiKey);
    }
  } else if (apiKey) {
    h.set("authorization", `Bearer ${apiKey}`);
  }
  for (const [k, v] of parseHeaderLines(p.extraHeaders)) h.set(k, v);
  return h;
}

/// 尽量从 {"error":{"message":...}} 中取出可读信息
export function extractErrorMessage(body: string): string {
  try {
    const obj = JSON.parse(body);
    if (obj?.error?.message) return String(obj.error.message);
    if (typeof obj?.error === "string") return obj.error;
    if (obj?.message) return String(obj.message);
  } catch { /* 不是 JSON */ }
  return body.slice(0, 500);
}

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason ?? new Error("aborted")); }, { once: true });
});

/// 发请求；429 / 5xx / 网络错误时指数退避重试（只在拿到响应头之前重试，流式输出开始后不重试）
export async function fetchWithRetry(url: string, init: RequestInit, signal?: AbortSignal, attempts = 4, beforeSend?: CompleteOptions["beforeSend"]): Promise<Response> {
  let lastErr: unknown;
  let timeouts = 0;
  for (let i = 0; i < attempts; i++) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    // A policy failure must not be interpreted as a retryable transport error.
    let request = init;
    if (beforeSend) {
      const headers = new Headers(init.headers);
      await beforeSend(headers);
      request = { ...init, headers };
      signal?.throwIfAborted();
    }
    try {
      // 等响应头最多 HEADER_TIMEOUT；拿到响应头后就取消这个计时（流式输出可以很长）
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(new LLMError(`模型服务 ${Math.round(HEADER_TIMEOUT / 1000)} 秒没有响应`)), HEADER_TIMEOUT);
      let resp: Response;
      try {
        resp = await safeFetch(url, { ...request, ...(beforeSend ? { redirect: "manual" } : {}), signal: signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal });
      } catch (e) {
        throw ctl.signal.aborted && !signal?.aborted ? ctl.signal.reason : e;
      } finally {
        clearTimeout(timer);
      }
      if (resp.ok) return resp;
      const body = await resp.text();
      const err = new LLMError(`HTTP ${resp.status}：${extractErrorMessage(body)}`, resp.status, RETRYABLE.has(resp.status));
      if (!err.retryable || i === attempts - 1) throw err;
      lastErr = err;
      const ra = Number(resp.headers.get("retry-after"));
      const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : 1000 * 2 ** i + Math.random() * 300;
      await sleep(wait, signal);
    } catch (e) {
      if (e instanceof LLMError && !e.retryable) throw e;
      if (e instanceof NetGuardError) throw new LLMError(e.message);
      if (signal?.aborted) throw e;
      lastErr = e;
      // 等了很久都没有响应头：只再试一次，不让用户等上十几分钟才看到失败
      if (e instanceof LLMError && e.status === 0 && ++timeouts > 1) break;
      if (i === attempts - 1) break;
      await sleep(1000 * 2 ** i + Math.random() * 300, signal);
    }
  }
  // 这里已经重试过几次：标记出来，调用方不再把同一个请求整步重发
  if (lastErr instanceof Error) throw Object.assign(lastErr, { exhausted: true });
  throw Object.assign(new LLMError(String(lastErr)), { exhausted: true });
}

/// 一步模型请求失败后，整步重发有没有意义：流式输出中途断开、服务过载、长时间没有输出时值得再试；
/// 请求本身被拒绝（参数、额度、策略），或者发请求时已经重试过几次的，不再重发。
/// started：这一步是否已经收到过输出（收到过说明是输出途中断开的）
export function stepRetryable(e: unknown, started: boolean): boolean {
  if ((e as { exhausted?: boolean } | null)?.exhausted) return false;
  if (e instanceof LLMError) return e.retryable;
  if (e instanceof NetGuardError) return false;
  return started && e instanceof Error;
}

/// 等响应头、流式输出两次数据之间最多等多久（推理模型思考时也会定期发数据或 ping）。
/// 第一段数据之前可能是不输出思考过程的模型在想，等得久；已经开始输出以后再停这么久基本是连接卡住了，
/// 早点中断、整步重发（实测一次输出到一半停住，等满 5 分钟才重试）
export const HEADER_TIMEOUT = 180_000;
export const STREAM_IDLE_TIMEOUT = 300_000;
export const STREAM_STALL_TIMEOUT = 90_000;
/// 模型已经发了结束原因（finish_reason）以后，最多再等多久用量和 [DONE]：有的服务发完不发 [DONE]、连接也不关，
/// 不能一直等到上面的时限再报错重发（实测这样一步多等了 2–5 分钟）
export const STREAM_END_GRACE = 10_000;

/// 读取 SSE 流，把每个 data: 行交给 handler。长时间收不到数据就放弃（连接卡住时不至于永远等下去）
/// handle 返回 "done"：结束；"ending"：模型已经说完（后面可能还有用量），再等 graceMs 没有数据就当正常结束
export async function readSSE(resp: Response, handle: (payload: string) => "done" | "ending" | "ignore" | void, idleMs = STREAM_IDLE_TIMEOUT, stallMs = STREAM_STALL_TIMEOUT, graceMs = STREAM_END_GRACE): Promise<void> {
  if (!resp.body) return;
  const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
  // 按完整事件计时。注释、心跳、半包不能延长等待，结束后的用量也不能重置宽限期。
  let started = false, ending = false;
  let lastProgress = Date.now();
  const read = () => new Promise<ReadableStreamReadResult<string>>((resolve, reject) => {
    const wait = ending ? Math.min(graceMs, idleMs) : started ? Math.min(stallMs, idleMs) : idleMs;
    const remaining = wait - (Date.now() - lastProgress);
    const expire = () => {
      reader.cancel().catch(() => undefined);
      if (ending) { finishApiStream(resp); resolve({ done: true, value: undefined }); return; }
      reject(new LLMError(`模型服务 ${Math.round(wait / 1000)} 秒没有输出，已中断`, 0, true));
    };
    if (remaining <= 0) return expire();
    const t = setTimeout(expire, remaining);
    reader.read().then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
  });
  let buf = "";
  for (;;) {
    const { value, done } = await read();
    if (done) break;
    buf += value;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      // 服务商发完结束标记后可能仍保持连接，此时不能让下一条消息一直排队。
      if (!payload) continue;
      const r = handle(payload);
      if (r === "ignore") continue;
      started = true;
      if (!ending) lastProgress = Date.now();
      if (r === "ending") ending = true;
      if (r === "done") {
        finishApiStream(resp);
        void reader.cancel().catch(() => undefined);
        return;
      }
    }
  }
  const last = buf.trim();
  if (last.startsWith("data:")) {
    const payload = last.slice(5).trim();
    if (payload) handle(payload);
  }
}

export function parseJSONObject(s: string): Record<string, unknown> | undefined {
  if (!s || !s.trim()) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export const shortId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

/// 用户消息前附上发送时的动态上下文（时间、召回的记忆）
export function withContext(m: ChatMessage): string {
  return m.contextBlock ? `<context>\n${m.contextBlock}\n</context>\n\n${m.text}` : m.text;
}

