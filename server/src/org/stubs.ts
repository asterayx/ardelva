// Durable Object 之间的内部调用（路径都以 /internal/ 开头：Worker 只转发 /api/*，外部到不了）
import type { Env } from "../types";

export const directoryStub = (env: Env) => env.DIRECTORY!.get(env.DIRECTORY!.idFromName("directory"));
export const orgStub = (env: Env, orgId: string) => env.ORG!.get(env.ORG!.idFromName(orgId));
export const userAgentStub = (env: Env, userId: string) => env.USER.get(env.USER.idFromName(userId));

/// 组织功能是否可用（wrangler 配置里有 ORG 和 DIRECTORY 两个绑定）
export const orgsEnabled = (env: Env) => !!env.ORG && !!env.DIRECTORY;

export class InternalError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

/// 发一个内部请求，返回 JSON；出错时抛出 InternalError（带对方返回的 error）
export async function call<T = any>(
  stub: DurableObjectStub,
  path: string,
  body: unknown,
  headers?: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  const r = await stub.fetch(`https://do${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body ?? {}),
    ...(signal ? { signal } : {}),
  });
  const j = await r.json<any>().catch(() => ({}));
  if (!r.ok) throw new InternalError(j?.error ?? `HTTP ${r.status}`, r.status);
  return j as T;
}

/// 当前用户（UserAgent 转发组织请求时带上，来自登录时 IdP 给的资料，客户端改不了）
export interface Caller { userId: string; email: string | null; emailVerified: boolean; name: string | null }

export const callerHeaders = (c: Caller): Record<string, string> => ({
  "x-user-id": c.userId,
  "x-user-email": c.email ? encodeURIComponent(c.email) : "",
  "x-user-email-verified": c.emailVerified ? "1" : "",
  "x-user-name": c.name ? encodeURIComponent(c.name) : "",
});

export function callerFrom(req: Request): Caller {
  const h = req.headers;
  const dec = (s: string | null) => { try { return s ? decodeURIComponent(s) : null; } catch { return null; } };
  return { userId: h.get("x-user-id") ?? "", email: dec(h.get("x-user-email")), emailVerified: h.get("x-user-email-verified") === "1", name: dec(h.get("x-user-name")) };
}

export const normEmail = (e: string | null | undefined) => (e ?? "").trim().toLowerCase();

export function randomId(prefix: string, n = 20): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  const b = crypto.getRandomValues(new Uint8Array(n));
  return prefix + Array.from(b, (x) => abc[x % abc.length]).join("");
}
