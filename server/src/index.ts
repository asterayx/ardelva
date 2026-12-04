import type { Env } from "./types";
export { UserAgent } from "./agent";
export { Sandbox } from "./tools/sandbox-do";

/// 入口：鉴权后把请求转给该用户的 Durable Object
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/api/health") return Response.json({ ok: true, service: "ardelva-agent" });
    if (!url.pathname.startsWith("/api/")) return new Response("Ardelva agent", { status: 404 });

    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : (url.searchParams.get("token") ?? "");
    const userId = await resolveUser(env, token);
    if (!userId) return Response.json({ error: "未授权：令牌无效" }, { status: 401 });

    const stub = env.USER.get(env.USER.idFromName(userId));
    const headers = new Headers(req.headers);
    headers.set("x-user-id", userId);
    headers.delete("authorization");
    url.searchParams.delete("token");
    return stub.fetch(new Request(url.toString(), { method: req.method, headers, body: req.body, redirect: "manual" }));
  },
} satisfies ExportedHandler<Env>;

let tokens: { raw: string; map: Map<string, string> } | undefined;

async function resolveUser(env: Env, token: string): Promise<string | null> {
  if (!token) return null;
  if (!tokens || tokens.raw !== env.AUTH_TOKENS) {
    const map = new Map<string, string>();
    try {
      for (const [k, v] of Object.entries(JSON.parse(env.AUTH_TOKENS || "{}") as Record<string, string>)) {
        if (k && typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v)) map.set(k, v);
      }
    } catch { /* 配置错误：没有任何有效令牌 */ }
    tokens = { raw: env.AUTH_TOKENS, map };
  }
  // 常量时间比较，避免按耗时猜令牌
  for (const [k, v] of tokens.map) if (await safeEqual(k, token)) return v;
  return null;
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
