// 外部 API 调用统计：Durable Object 发出的每个 HTTP 请求（模型、向量、重排、搜索、网页提取、地图、MCP、自定义工具、推送……）
// 记一条：服务、地址、状态码、首字节时间、总耗时、流量，模型请求另记 tokens。
//
// 做法：全局 fetch 包一层；当前在哪个用户的 Durable Object 里由 AsyncLocalStorage 传递（同一个 isolate 可能同时跑多个对象）。
// 调用方可以用 withApiLabel 标注这次请求属于哪个服务；没标注的按地址推断类别。
import { AsyncLocalStorage } from "node:async_hooks";

import type { ApiCall, ApiKind } from "./protocol";
import { currentFrame, recordApiPhase } from "./profile";
import { probeGatewayFetch } from "./probeGateway";
export type { ApiCall, ApiKind };

export interface ApiSink {
  record(c: ApiCall): void;
  auxiliaryUsage?(org: string, input: number, output: number): void;
}

export interface ApiLabel {
  kind?: ApiKind;
  service?: string;
  model?: string;
  note?: string;
  /// 模型请求：等拿到 usage 再写入（见 flushDeferred）
  defer?: ApiCall[];
}

const sinks = new AsyncLocalStorage<ApiSink>();
const labels = new AsyncLocalStorage<ApiLabel>();

export const withApiSink = <T>(sink: ApiSink, fn: () => T): T => sinks.run(sink, fn);

/// 标注这段代码里发出的请求；内层的标注覆盖外层同名字段
export function withApiLabel<T>(label: ApiLabel, fn: () => T): T {
  const parent = labels.getStore();
  return labels.run(parent ? { ...parent, ...label, defer: label.defer ?? parent.defer } : label, fn);
}

export const currentSink = () => sinks.getStore();

/// 模型请求结束后补上 tokens，再写入
export function flushDeferred(label: ApiLabel, usage?: { input?: number; output?: number; cacheRead?: number }) {
  const sink = sinks.getStore();
  const calls = label.defer ?? [];
  label.defer = [];
  const last = [...calls].reverse().find((c) => c.ok);
  if (last && usage) {
    last.inputTokens = usage.input ?? null;
    last.outputTokens = usage.output ?? null;
    last.cacheReadTokens = usage.cacheRead ?? null;
  }
  for (const c of calls) sink?.record(c);
}

/// 没有标注时按地址推断类别
export function inferKind(host: string, path: string): ApiKind {
  const p = path.toLowerCase();
  if (/\/(chat\/completions|messages|completions|responses)$/.test(p)) return "llm";
  if (p.endsWith("/embeddings")) return "embedding";
  if (p.endsWith("/rerank") || p.endsWith("/score")) return "rerank";
  if (p.endsWith("/audio/transcriptions")) return "speech";
  if (host.endsWith("push.apple.com")) return "push";
  if (/tavily|search\.brave|serper|exa\.ai|keenable\.ai/.test(host)) return p.includes("extract") || p.includes("fetch") ? "extract" : "search";
  if (/r\.jina\.ai|firecrawl/.test(host)) return "extract";
  if (/amap\.com|maps\.googleapis|places\.googleapis/.test(host)) return "maps";
  return "other";
}

function bodySize(body: BodyInit | null | undefined): number {
  if (body == null) return 0;
  if (typeof body === "string") return new TextEncoder().encode(body).length;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof Blob) return body.size;
  if (body instanceof URLSearchParams) return body.toString().length;
  return 0;
}

// Only retain public API verbs. Custom paths may contain a document, user
// identifier or a signed link even when query parameters are discarded.
function route(path: string, kind?: string): string {
  // Internal sandbox labels drive usage statistics. Never keep a caller's dynamic prefix.
  if (kind === "sandbox") return path === "/attachment" || path === "/run_python" ? path : "/";
  const match = /\/(chat\/completions|messages|completions|responses|embeddings|rerank|audio\/transcriptions|audio\/speech|search(?:\/public)?|extract|mcp)\/?$/i.exec(path);
  return match ? "/" + match[1].toLowerCase() : "/";
}

const KIND_DEFAULT_SERVICE: Partial<Record<ApiKind, string>> = {
  llm: "内置模型",
  embedding: "内置向量服务",
  rerank: "内置重排服务",
  speech: "内置语音服务",
  extract: "内置提取服务",
  search: "内置搜索服务",
  mcp: "内置 MCP",
  sandbox: "Cloudflare 沙盒",
};

const SAFE_ERROR_CODE = /^(?!\d{5,}$)[a-z0-9_.-]{1,48}$/i;

/// 检测回环、私网、.local / .internal 等内部主机名，避免在 API 调用日志中暴露内网拓扑
export function isInternalHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "0.0.0.0" || h === "::") return true;
  if (h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/.test(h) || /^fe80:/.test(h)) return true;
  return false;
}

function safeHost(host: string): string {
  return isInternalHost(host) ? "internal" : host;
}

function defaultServiceForKind(kind: ApiKind): string {
  return KIND_DEFAULT_SERVICE[kind] ?? "内置服务";
}

function safeService(service: string, kind: ApiKind): string {
  const s = service.trim();
  if (!s || isInternalHost(s)) return defaultServiceForKind(kind);
  return s.slice(0, 100);
}

function extractSafeErrorCode(raw: string): string | null {
  try {
    const obj = JSON.parse(raw) as { error?: { code?: unknown; type?: unknown } | string; code?: unknown; type?: unknown };
    const candidates = [
      typeof obj?.error === "object" && obj.error ? obj.error.code : undefined,
      typeof obj?.error === "object" && obj.error ? obj.error.type : undefined,
      obj?.code,
      obj?.type,
    ];
    for (const c of candidates) {
      if (typeof c === "string") {
        const token = c.trim();
        if (SAFE_ERROR_CODE.test(token)) return token.toLowerCase();
      }
    }
  } catch { /* 非 JSON 或被截断：尝试提取安全字段 */ }
  const m = /"(?:code|type)"\s*:\s*"([a-z0-9_.-]{1,48})"/i.exec(raw);
  return m && SAFE_ERROR_CODE.test(m[1]) ? m[1].toLowerCase() : null;
}

function failure(cause: unknown): string {
  if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")) return cause.name;
  if (cause === undefined || cause === "已取消" || cause === "AbortError") return "AbortError";
  if (typeof cause === "object" && cause !== null) {
    const name = (cause as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") return name;
  }
  return "RequestFailed";
}

export function safeError(error: string | null, status: number): string | null {
  if (error === null) return null;
  if (status >= 400 && status < 500) {
    const m = /^HTTP\s+\d{3}\s*\(([a-z0-9_.-]{1,48})\)$/i.exec(error.trim());
    if (m && SAFE_ERROR_CODE.test(m[1])) return `HTTP ${status} (${m[1].toLowerCase()})`;
    return "HTTP " + status;
  }
  if (status >= 500 && status < 600) return "HTTP " + status;
  return error === "AbortError" || error === "TimeoutError" ? error : "RequestFailed";
}

// SSE 的协议结束标记可能早于 HTTP EOF。先完成计量，再释放流，避免把成功响应记成取消。
const streamFinishes = new WeakMap<Response, () => void>();
export function finishApiStream(response: Response) {
  streamFinishes.get(response)?.();
}

let installed = false;

/// 包装全局 fetch（每个 isolate 一次）。不在任何用户对象里（比如 Worker 入口）的请求不记录
export function installApiTracking() {
  if (installed) return;
  installed = true;
  const original = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const sink = sinks.getStore();
    const label = labels.getStore();
    const send = probeGatewayFetch(original, label?.kind);
    if (!sink) return send(input, init);
    const req = input instanceof Request ? input : null;
    let url: URL;
    try { url = new URL(req ? req.url : String(input)); } catch { return original(input, init); }
    const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
    const frame = currentFrame(); // 这一轮的分段耗时：请求挂在发出时所在的段下面
    const start = Date.now();
    const kind = label?.kind ?? inferKind(url.hostname, url.pathname);
    const call: ApiCall = {
      ts: start, kind, service: safeService(label?.service ?? url.hostname, kind),
      model: label?.model ?? null, method, host: safeHost(url.hostname), path: route(url.pathname, kind),
      status: 0, ok: false, ttfbMs: 0, durationMs: 0, bytesIn: 0, bytesOut: bodySize(init?.body),
      error: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, note: label?.note ?? null,
    };
    let done = false;
    let watchTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      if (watchTimer !== undefined) { clearTimeout(watchTimer); watchTimer = undefined; }
      call.durationMs = Date.now() - start;
      if (error !== undefined && call.error == null) { call.error = failure(error); call.ok = false; }
      recordApiPhase(frame, call);
      if (label?.defer) label.defer.push(call);
      else sink.record(call);
    };
    let resp: Response;
    try {
      resp = await send(input, init);
    } catch (e) {
      call.ttfbMs = Date.now() - start;
      finish(e);
      throw e;
    }
    call.ttfbMs = Date.now() - start;
    call.status = resp.status;
    call.ok = resp.status >= 200 && resp.status < 400;
    if (!call.ok) call.error = `HTTP ${resp.status}`;
    if (!resp.body || resp.status === 101) { finish(); return resp; }
    // 数响应体的字节数，读完时写入；对 4xx 响应顺带抽取简短无 PII 的错误类型/代码
    const capture4xx = resp.status >= 400 && resp.status < 500;
    const errChunks: Uint8Array[] = [];
    let errBytes = 0;
    const attach4xxCode = () => {
      if (!capture4xx || !errBytes) return;
      const buf = new Uint8Array(errBytes);
      let off = 0;
      for (const ch of errChunks) { buf.set(ch, off); off += ch.byteLength; }
      const code = extractSafeErrorCode(new TextDecoder().decode(buf));
      if (code) call.error = `HTTP ${call.status} (${code})`;
    };
    let last = Date.now();
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctrl) {
        call.bytesIn += chunk.byteLength;
        last = Date.now();
        if (capture4xx && errBytes < 2048) {
          const take = chunk.subarray(0, Math.min(chunk.byteLength, 2048 - errBytes));
          errChunks.push(take.slice());
          errBytes += take.byteLength;
        }
        ctrl.enqueue(chunk);
      },
      flush() { attach4xxCode(); finish(); },
      // 读的一方取消（用户停止任务等）：已有 HTTP 4xx/5xx 错误时保留原状态，不覆盖成 RequestFailed
      cancel(reason: unknown) {
        attach4xxCode();
        if (call.status >= 400 && call.error != null) { finish(); return; }
        finish(reason === undefined || reason === "已取消" ? "AbortError" : reason);
      },
    } as Transformer<Uint8Array, Uint8Array>);
    const wrapped = new Response(resp.body.pipeThrough(counter), { status: resp.status, statusText: resp.statusText, headers: resp.headers });
    if (label?.defer) streamFinishes.set(wrapped, finish);
    // 网页提取等要用跳转后的最终地址
    Object.defineProperty(wrapped, "url", { value: resp.url });
    Object.defineProperty(wrapped, "redirected", { value: resp.redirected });
    // 调用方没读完响应体（取消、只看状态码）：1 分钟没有新数据就按当时的情况记下
    const watch = () => {
      if (done) return;
      if (Date.now() - last >= 60_000) { attach4xxCode(); finish(call.bytesIn ? "响应体没有读完" : undefined); }
      else watchTimer = setTimeout(watch, 60_000);
    };
    watchTimer = setTimeout(watch, 60_000);
    return wrapped;
  };
}

// MARK: 存储

export class ApiLog implements ApiSink {
  private inserts = 0;
  constructor(private sql: SqlStorage, readonly auxiliaryUsage?: ApiSink["auxiliaryUsage"]) {}

  init() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS api_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, service TEXT NOT NULL, model TEXT,
        method TEXT NOT NULL, host TEXT NOT NULL, path TEXT NOT NULL, status INTEGER NOT NULL, ok INTEGER NOT NULL,
        ttfb_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL, bytes_in INTEGER NOT NULL, bytes_out INTEGER NOT NULL,
        error TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, note TEXT
      );
      CREATE INDEX IF NOT EXISTS api_calls_ts ON api_calls(ts);
    `);
  }

  record(c: ApiCall) {
    try {
      this.sql.exec(`INSERT INTO api_calls (ts, kind, service, model, method, host, path, status, ok, ttfb_ms, duration_ms, bytes_in, bytes_out,
        error, input_tokens, output_tokens, cache_read_tokens, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        c.ts, c.kind, safeService(c.service, c.kind), c.model, c.method, safeHost(c.host), route(c.path, c.kind), c.status, c.ok ? 1 : 0, c.ttfbMs, c.durationMs,
        c.bytesIn, c.bytesOut, safeError(c.error, c.status), c.inputTokens, c.outputTokens, c.cacheReadTokens, c.note);
      // 只保留 30 天
      if (++this.inserts % 200 === 1) this.sql.exec("DELETE FROM api_calls WHERE ts < ?", Date.now() - 30 * 86400_000);
    } catch (e) {
      console.error("api log", failure(e));
    }
  }

  list(opts: { since?: number; kind?: string; service?: string; model?: string | null; note?: string | null; errorsOnly?: boolean; limit?: number }): (ApiCall & { id: number })[] {
    const where: string[] = ["ts >= ?"];
    const args: unknown[] = [opts.since ?? 0];
    if (opts.kind) { where.push("kind = ?"); args.push(opts.kind); }
    if (opts.service) { where.push("service = ?"); args.push(opts.service); }
    for (const field of ["model", "note"] as const) {
      if (opts[field] !== undefined) { where.push(field + " IS ?"); args.push(opts[field]); }
    }
    if (opts.errorsOnly) where.push("ok = 0");
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 10000);
    return this.sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM api_calls WHERE ${where.join(" AND ")} ORDER BY ts DESC, id DESC LIMIT ${limit}`, ...args)
      .toArray().map(rowToCall);
  }

  /// 按服务汇总（同一类别、服务名、模型、用途一行）
  summary(since: number) {
    type Row = { kind: string; service: string; model: string | null; note: string | null; calls: number; errors: number; p95: number; avg_ms: number; avg_ttfb: number;
      bytes_in: number; bytes_out: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; last_ts: number };
    // 同一窗口排序一次。保留原来的零基下标 floor(n * 0.95)，只把汇总行送回 JS。
    const rows = this.sql.exec<Row>(`WITH ranked AS (
        SELECT kind, service, model, note, ok, duration_ms, ttfb_ms, bytes_in, bytes_out,
          input_tokens, output_tokens, cache_read_tokens, ts,
          ROW_NUMBER() OVER by_duration AS pos,
          COUNT(*) OVER (by_duration ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS n
        FROM api_calls WHERE ts >= ?
        WINDOW by_duration AS (PARTITION BY kind, service, model, note ORDER BY duration_ms)
      )
      SELECT kind, service, model, note, MAX(CASE WHEN pos = 1 + n * 95 / 100 THEN duration_ms END) AS p95, COUNT(*) AS calls, SUM(1 - ok) AS errors, AVG(duration_ms) AS avg_ms, AVG(ttfb_ms) AS avg_ttfb,
        SUM(bytes_in) AS bytes_in, SUM(bytes_out) AS bytes_out, COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens, MAX(ts) AS last_ts
      FROM ranked GROUP BY kind, service, model, note ORDER BY calls DESC`, since).toArray();
    return rows.map((r) => {
      const kind = r.kind as ApiKind;
      return {
        kind, service: safeService(r.service, kind), model: r.model, note: r.note, calls: r.calls, errors: r.errors,
        avgMs: Math.round(r.avg_ms), p95Ms: r.p95, avgTtfbMs: Math.round(r.avg_ttfb),
        bytesIn: r.bytes_in, bytesOut: r.bytes_out, inputTokens: r.input_tokens, outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens, lastAt: r.last_ts,
      };
    });
  }
}

function rowToCall(r: Record<string, SqlStorageValue>): ApiCall & { id: number } {
  const kind = String(r.kind) as ApiKind;
  return {
    id: Number(r.id), ts: Number(r.ts), kind, service: safeService(String(r.service), kind), model: (r.model as string) ?? null,
    method: String(r.method), host: safeHost(String(r.host)), path: route(String(r.path), String(r.kind)), status: Number(r.status), ok: Number(r.ok) === 1,
    ttfbMs: Number(r.ttfb_ms), durationMs: Number(r.duration_ms), bytesIn: Number(r.bytes_in), bytesOut: Number(r.bytes_out),
    error: safeError((r.error as string) ?? null, Number(r.status)), inputTokens: r.input_tokens == null ? null : Number(r.input_tokens),
    outputTokens: r.output_tokens == null ? null : Number(r.output_tokens),
    cacheReadTokens: r.cache_read_tokens == null ? null : Number(r.cache_read_tokens), note: (r.note as string) ?? null,
  };
}
