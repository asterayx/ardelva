// http_request：发送任意 HTTP 请求（非 GET 始终确认，GET 遵循全局确认开关）
import { Schema, ToolError, argString, type AgentToolDef } from "../tool";
import { fetchSignal, performHTTP, stringify } from "./util";

const methodOf = (args: Record<string, unknown>) => (argString(args, "method") || "GET").toUpperCase();

export const httpTool: AgentToolDef = {
  name: "http_request",
  description: "发送任意 HTTP 请求调用第三方 API，返回状态码和响应体。看网页、图片用 fetch_webpage，不要用这个工具。",
  schema: Schema.object({
    method: Schema.enumString(["GET", "POST", "PUT", "PATCH", "DELETE"], "HTTP 方法"),
    url: Schema.string("完整 URL，含查询参数"),
    headers: { type: "object", description: "请求头键值对", additionalProperties: { type: "string" } },
    body: Schema.string("请求体（通常为 JSON 字符串）"),
  }, ["method", "url"]),
  where: "server",
  untrusted: true,
  sideEffect: true,
  external: true,
  needsApproval: args => methodOf(args) !== "GET",
  async run(args, ctx) {
    let url: URL;
    try {
      url = new URL(argString(args, "url") ?? "");
      if (!/^https?:$/.test(url.protocol)) throw new Error();
    } catch {
      throw new ToolError("url 无效");
    }
    const method = methodOf(args);
    const headers = new Headers();
    const h = args.headers;
    if (h && typeof h === "object" && !Array.isArray(h)) {
      for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
        try { headers.set(k, stringify(v)); } catch { throw new ToolError(`请求头无效：${k}`); }
      }
    }
    let body: string | undefined;
    const b = argString(args, "body");
    if (b && method !== "GET" && method !== "HEAD") {
      body = b;
      if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    }
    return { text: await performHTTP(url, { method, headers, body, signal: fetchSignal(ctx.signal, 60_000) }) };
  },
};

// Resolve a redundant metadata lookup locally. No headers, redirected routes, query strings
// or arbitrary hostnames are accepted. Only a complete gallery from this run can match.
export function galleryMetadata(args: Record<string, unknown>, api?: string, drafts?: Record<string,string>) {
  if (!drafts || !api || typeof args.url !== "string" || methodOf(args) !== "GET" ||
      Object.keys(args).some(key => key !== "method" && key !== "url")) return;
  let base: URL, target: URL;
  try {
    base = new URL(api.trim());
    target = new URL(args.url);
  } catch {
    return;
  }
  if (target.origin !== base.origin || target.search || target.hash || target.username || target.password) return;
  const basePath = base.pathname.replace(/\/+$/, "") + "/";
  if (!target.pathname.startsWith(basePath)) return;
  const match = /^([a-zA-Z0-9_]{1,15}|i\/web)\/status(?:es)?\/(\d{1,25})\/?$/i.exec(target.pathname.slice(basePath.length));
  if (!match) return;
  const [, rawAccount, id] = match;
  const account = rawAccount.toLowerCase();
  const prefix = `gallery:${id}:`;
  const key = account === "2" || account === "i" || account === "i/web"
    ? Object.keys(drafts).find(k => k.toLowerCase().startsWith(prefix))
    : Object.keys(drafts).find(k => {
        const lower = k.toLowerCase();
        return lower === `${prefix}${account}` || lower === `${prefix}i`;
      });
  if (key && Object.hasOwn(drafts, key)) return drafts[key];
}
