// http_request：发送任意 HTTP 请求（GET 以外需要确认）
import { Schema, ToolError, argString, type AgentToolDef } from "../tool";
import { fetchSignal, performHTTP, stringify } from "./util";

const methodOf = (args: Record<string, unknown>) => (argString(args, "method") || "GET").toUpperCase();

export const httpTool: AgentToolDef = {
  name: "http_request",
  description: "发送任意 HTTP 请求调用第三方 API，返回状态码和响应体。GET 以外的方法会先请求用户确认。",
  schema: Schema.object({
    method: Schema.enumString(["GET", "POST", "PUT", "PATCH", "DELETE"], "HTTP 方法"),
    url: Schema.string("完整 URL，含查询参数"),
    headers: { type: "object", description: "请求头键值对", additionalProperties: { type: "string" } },
    body: Schema.string("请求体（通常为 JSON 字符串）"),
  }, ["method", "url"]),
  where: "server",
  untrusted: true,
  // 是否有副作用按方法判断：flag 本身标 true，由 needsApproval 区分 GET
  sideEffect: true,
  needsApproval: (args) => methodOf(args) !== "GET",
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
