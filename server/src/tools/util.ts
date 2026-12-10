// 服务端工具共用的小函数：对应 iOS 端 TextUtil / HTTPUtil / HTTPTools / DateParse / AppStore.activeService
import { ToolError, truncate, parseHeaderLines, type ToolContext } from "../tool";
import type { ServiceCategory, ServiceConfig, UserConfig } from "../types";
import { serviceCategory } from "../types";
import { safeFetch } from "../netguard";

// MARK: 服务选择（与 AppStore.servicesOf / activeService 一致）

export function servicesOf(config: UserConfig, c: ServiceCategory): ServiceConfig[] {
  return (config.services || []).filter((s) => serviceCategory[s.kind] === c);
}

/// activeServiceIDs[category] 对应的服务，否则取该类别第一个
export function activeService(config: UserConfig, c: ServiceCategory): ServiceConfig | undefined {
  const list = servicesOf(config, c);
  const id = (config.activeServiceIDs || {})[c];
  return list.find((s) => s.id === id) ?? list[0];
}

/// 按名字选服务（模型传了 engine 参数时），找不到用当前选中的
export function pickService(config: UserConfig, c: ServiceCategory, engine?: string): ServiceConfig | undefined {
  return servicesOf(config, c).find((s) => s.name === engine) ?? activeService(config, c);
}

/// 服务地址：baseURL 为空或只有 "https://" 时用默认值；去掉末尾的 /
export function baseOf(cfg: ServiceConfig | undefined, fallback: string): string {
  let b = (cfg?.baseURL || "").trim();
  if (!b || b === "https://" || b === "http://" || !/^https?:\/\//i.test(b)) b = fallback;
  return b.replace(/\/+$/, "");
}

/// 读取密钥；没有保存或读取失败时返回空字符串
export async function getSecret(ctx: Pick<ToolContext, "secret">, key: string): Promise<string> {
  try {
    return ((await ctx.secret(key)) ?? "").trim(); // 粘贴时常带换行
  } catch {
    return "";
  }
}

// MARK: 文本

export function htmlToText(html: string): string {
  let s = html;
  for (const pat of [/<script[\s\S]*?<\/script>/gi, /<style[\s\S]*?<\/style>/gi, /<noscript[\s\S]*?<\/noscript>/gi,
    /<svg[\s\S]*?<\/svg>/gi, /<!--[\s\S]*?-->/g]) {
    s = s.replace(pat, " ");
  }
  s = s.replace(/<(br|p|div|li|h[1-6]|tr|section|article)[^>]*>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  // &amp; 放最后，避免 "&amp;lt;" 被解码两次
  const entities: [string, string][] = [["&nbsp;", " "], ["&lt;", "<"], ["&gt;", ">"], ["&quot;", "\""],
    ["&#39;", "'"], ["&apos;", "'"], ["&amp;", "&"]];
  for (const [k, v] of entities) s = s.split(k).join(v);
  s = s.replace(/[ \t\r]+/g, " ");
  s = s.replace(/\n[ \n]*\n/g, "\n\n");
  return s.trim();
}

/// 任意参数值 → 字符串（字符串原样，数字/布尔转文字，其他转 JSON）
export function stringify(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/// 字符串放进 JSON 字符串字面量里时的转义（不含两边引号）
export function jsonEscape(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) o[k] = sortKeys((v as Record<string, unknown>)[k]);
    return o;
  }
  return v;
}

export function prettyJSON(text: string): string {
  try {
    return JSON.stringify(sortKeys(JSON.parse(text)), null, 2);
  } catch {
    return text;
  }
}

/// URL 占位符严格编码：只保留 A-Z a-z 0-9 - . _ ~
export function encodeStrict(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

// MARK: HTTP

/// 用户中止 + 超时
export function fetchSignal(signal: AbortSignal | undefined, ms = 60_000): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

export function applyHeaderLines(h: Headers, text: string) {
  for (const [k, v] of parseHeaderLines(text)) {
    try { h.set(k, v); } catch { /* 非法请求头忽略 */ }
  }
}

/// 从错误响应里尽量取出可读信息（与 LLMError.extractMessage 一致）
export function extractMessage(body: string): string {
  try {
    const obj = JSON.parse(body);
    if (obj && typeof obj === "object") {
      if (obj.error && typeof obj.error.message === "string") return obj.error.message;
      if (typeof obj.message === "string") return obj.message;
    }
  } catch { /* 不是 JSON */ }
  return body.slice(0, 500);
}

/// fetch 抛出的错误换成中文说明
export function describeFetchError(e: unknown): string {
  if (e instanceof ToolError) return e.message;
  const err = e as { name?: string; message?: string };
  if (err?.name === "TimeoutError") return "请求超时";
  if (err?.name === "AbortError") return "请求已取消";
  return `网络请求失败：${err?.message ?? String(e)}`;
}

/// 读完响应体，超过 maxBytes 就中断（对方返回超大或无限长的内容时不把内存耗尽）
export async function readCapped(resp: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(resp.headers.get("Content-Length") ?? 0);
  if (declared > maxBytes) {
    try { await resp.body?.cancel(); } catch { /* 忽略 */ }
    throw new ToolError(`响应太大（${Math.round(declared / 1e6)} MB），超过 ${Math.round(maxBytes / 1e6)} MB 上限`);
  }
  if (!resp.body) return new Uint8Array(0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ToolError(`响应太大，超过 ${Math.round(maxBytes / 1e6)} MB 上限`);
      }
      chunks.push(value);
    }
  } catch (e) {
    throw e instanceof ToolError ? e : new ToolError(describeFetchError(e));
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/// 工具发出的普通请求最多读多少字节
export const MAX_RESPONSE_BYTES = 10_000_000;

export async function doFetch(url: string | URL, init: RequestInit): Promise<Response> {
  try {
    return await safeFetch(url, init);
  } catch (e) {
    throw new ToolError(describeFetchError(e));
  }
}

/// 发请求并要求返回 JSON 对象（HTTPUtil.sendJSON）
export async function sendJSON(url: string | URL, init: RequestInit): Promise<Record<string, any>> {
  const resp = await doFetch(url, init);
  const text = new TextDecoder().decode(await readCapped(resp, MAX_RESPONSE_BYTES));
  if (resp.status < 200 || resp.status >= 300) throw new ToolError(`HTTP ${resp.status}：${extractMessage(text)}`);
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new ToolError(`无法解析响应：${text.slice(0, 300)}`);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new ToolError(`无法解析响应：${text.slice(0, 300)}`);
  return obj as Record<string, any>;
}

/// 执行请求并把结果整理成适合模型阅读的文本（HTTPTools.perform）
export async function performHTTP(url: string | URL, init: RequestInit, asText = false): Promise<string> {
  const resp = await doFetch(url, init);
  const data = await readCapped(resp, MAX_RESPONSE_BYTES);
  const ctype = resp.headers.get("Content-Type") ?? "";
  let body: string;
  try {
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
    body = s;
    if (asText || ctype.includes("html")) body = htmlToText(s);
    else if (ctype.includes("json")) body = prettyJSON(s);
  } catch {
    body = `<二进制内容 ${data.length} 字节，类型 ${ctype}>`;
  }
  return truncate(`HTTP ${resp.status}\nContent-Type: ${ctype}\n\n${body}`);
}

// MARK: 日期（DateParse）

/// 某时区在某时刻相对 UTC 的偏移（分钟）
export function tzOffsetMinutes(d: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUTC - Math.floor(d.getTime() / 1000) * 1000) / 60000);
}

function pad(n: number, w = 2) { return String(Math.abs(n)).padStart(w, "0"); }

/// 时区名无效时退回 Asia/Shanghai
export function safeTimeZone(tz: string | undefined | null): string {
  const z = tz || "Asia/Shanghai";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return z;
  } catch {
    return "Asia/Shanghai";
  }
}

/// 本地时间各字段
function localParts(d: Date, timeZone: string) {
  const local = new Date(d.getTime() + tzOffsetMinutes(d, timeZone) * 60000);
  return {
    y: local.getUTCFullYear(), M: local.getUTCMonth() + 1, d: local.getUTCDate(),
    h: local.getUTCHours(), m: local.getUTCMinutes(), s: local.getUTCSeconds(), wd: local.getUTCDay(),
  };
}

export const DateParse = {
  /// 解析 ISO8601 或 "yyyy-MM-dd HH:mm" 等格式；不带时区的按 timeZone 理解
  parse(s: string | undefined | null, timeZone: string): Date | null {
    const t = (s ?? "").trim();
    if (!t) return null;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i.test(t)) {
      const d = new Date(t);
      return isNaN(d.getTime()) ? null : d;
    }
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(t);
    if (!m) return null;
    const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
    // 先用 naive 时刻的偏移估算，再按估算结果的偏移修正一次（夏令时边界）
    let guess = naive - tzOffsetMinutes(new Date(naive), timeZone) * 60000;
    guess = naive - tzOffsetMinutes(new Date(guess), timeZone) * 60000;
    return new Date(guess);
  },

  /// yyyy-MM-dd HH:mm 周X
  display(d: Date, timeZone: string): string {
    const p = localParts(d, timeZone);
    const week = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][p.wd];
    return `${p.y}-${pad(p.M)}-${pad(p.d)} ${pad(p.h)}:${pad(p.m)} ${week}`;
  },

  /// 带偏移的 ISO8601，例如 2026-12-04T14:30:00+08:00；UTC 用 Z
  iso(d: Date, timeZone: string): string {
    const off = tzOffsetMinutes(d, timeZone);
    const p = localParts(d, timeZone);
    const zone = off === 0 ? "Z" : `${off > 0 ? "+" : "-"}${pad(Math.trunc(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
    return `${p.y}-${pad(p.M)}-${pad(p.d)}T${pad(p.h)}:${pad(p.m)}:${pad(p.s)}${zone}`;
  },
};
