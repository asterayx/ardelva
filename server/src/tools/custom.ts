// 用户自定义的第三方 API 工具（对应 iOS CustomHTTPTool）
import { Schema, ToolError, parseHeaderLines, type AgentToolDef } from "../tool";
import type { CustomToolDef } from "../types";
import { encodeStrict, fetchSignal, getSecret, jsonEscape, performHTTP, stringify } from "./util";

type Mode = "url" | "json" | "raw";

/// 替换 {{SECRET}} 和 {{参数名}}；URL 里严格编码，请求体里按 JSON 字符串转义，请求头原样
export function fillTemplate(def: CustomToolDef, template: string, args: Record<string, unknown>, secret: string, mode: Mode): string {
  let out = template.split("{{SECRET}}").join(secret);
  for (const p of def.params) {
    if (!p.name) continue;
    const raw = stringify(args[p.name]);
    const value = mode === "url" ? encodeStrict(raw) : mode === "json" ? jsonEscape(raw) : raw.replace(/[\r\n\0]+/g, " ");
    out = out.split(`{{${p.name}}}`).join(value);
  }
  return out;
}

export function customTool(def: CustomToolDef): AgentToolDef {
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of def.params) {
    if (!p.name) continue;
    props[p.name] = { type: p.type || "string", description: p.description };
    if (p.required) required.push(p.name);
  }
  const method = (def.method || "GET").toUpperCase();
  return {
    name: def.name,
    description: def.description || `调用 ${def.urlTemplate}`,
    schema: Schema.object(props, required),
    where: "server",
    untrusted: true,
    external: true,
    sideEffect: method !== "GET",
    needsApproval: () => def.requiresApproval,
    async run(args, ctx) {
      const secret = await getSecret(ctx, `tool.${def.id}`);
      const urlString = fillTemplate(def, def.urlTemplate, args, secret, "url");
      let url: URL;
      try {
        url = new URL(urlString);
        if (!/^https?:$/.test(url.protocol)) throw new Error();
      } catch {
        throw new ToolError("URL 无效");
      }
      const headers = new Headers();
      for (const [k, v] of parseHeaderLines(fillTemplate(def, def.headers, args, secret, "raw"))) {
        try { headers.set(k, v); } catch { /* 非法请求头忽略 */ }
      }
      let body: string | undefined;
      if (def.bodyTemplate && method !== "GET" && method !== "HEAD") {
        body = fillTemplate(def, def.bodyTemplate, args, secret, "json");
        if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      }
      return { text: await performHTTP(url, { method, headers, body, signal: fetchSignal(ctx.signal, 60_000) }) };
    },
  };
}
