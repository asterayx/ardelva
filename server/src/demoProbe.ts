import type { Env } from "./types";
import { LegacyTokens } from "./legacyTokens";
import { unb64url } from "./oidc";

// A Demo release can install one short-lived verifier. The runner never picks
// an existing user ID, receives a session cookie, or accesses organization APIs.
export async function demoProbe(req: Request, env: Pick<Env, "DEMO_PROBE" | "DEMO_REVISION" | "DEMO_SSO">, bearer: string, now = Date.now()) {
  if (env.DEMO_SSO !== "on" || !env.DEMO_PROBE || !env.DEMO_REVISION) return null;
  const url = new URL(req.url);
  if (url.origin !== "https://demo.ardelva.com" || url.search || req.headers.has("upgrade") ||
      req.headers.has("cookie") || req.headers.has("x-ardelva-browser") ||
      req.headers.get("authorization") !== "Bearer " + bearer) return null;
  const memory = /^\/api\/memory\/[a-f0-9]{8}$/.test(url.pathname);
  const allowed = req.method === "GET" && (memory || ["/api/me", "/api/config", "/api/memory"].includes(url.pathname))
    || req.method === "POST" && ["/api/ask", "/api/memory", "/api/memory/search"].includes(url.pathname)
    || req.method === "DELETE" && memory;
  if (!allowed) return null;
  const parts = /^([a-f0-9]{40})\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(env.DEMO_PROBE);
  if (!parts || parts[1] !== env.DEMO_REVISION) return null;
  const age = now - Number(parts[2]);
  if (age < 0 || age >= 360_000) return null;
  const digest = parts[3];
  const id = "mrag-smoke-" + Array.from(unb64url(digest).slice(0, 10), n => n.toString(16).padStart(2, "0")).join("");
  return LegacyTokens.verified(JSON.stringify({ [digest]: id }), bearer);
}
