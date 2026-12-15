import type { Env } from "./types";
import { LegacyTokens } from "./legacyTokens";
import { b64url, unb64url } from "./oidc";

type ProbeEnv = Pick<Env, "DEMO_PROBE" | "DEMO_REVISION" | "DEMO_SSO">;

// A tagged Demo release can install one smoke verifier or 50 concurrent
// verifiers. All share the same expiry. No user ID comes from the caller.
export async function demoProbe(req: Request, env: ProbeEnv, bearer: string, now = Date.now()) {
  if (!env.DEMO_PROBE) return null;
  const url = new URL(req.url);
  if (url.origin !== "https://demo.ardelva.com" || url.search || req.headers.has("upgrade") ||
      req.headers.has("cookie") || req.headers.has("origin") || req.headers.has("x-ardelva-browser") ||
      req.headers.get("authorization") !== "Bearer " + bearer) return null;
  const memory = /^\/api\/memory\/[a-f0-9]{8}$/.test(url.pathname);
  const allowed = req.method === "GET" && (memory || ["/api/me", "/api/config", "/api/memory"].includes(url.pathname))
    || req.method === "POST" && ["/api/ask", "/api/memory", "/api/memory/search"].includes(url.pathname)
    || req.method === "DELETE" && memory;
  if (!allowed) return null;
  const users = probeUsers(env, now);
  return users ? LegacyTokens.verified(JSON.stringify(users), bearer) : null;
}

// Only for timing an already authenticated user. Never use instead of
// verifying the bearer on each HTTP request.
export function isDemoProbeUser(env: ProbeEnv, userId: string, now = Date.now()): boolean {
  if (!env.DEMO_PROBE || !userId.startsWith("mrag-smoke-")) return false;
  const users = probeUsers(env, now);
  return users !== null && Object.values(users).includes(userId);
}

function probeUsers(env: ProbeEnv, now: number) {
  if (env.DEMO_SSO !== "on" || !env.DEMO_PROBE || !env.DEMO_REVISION) return null;
  const parts = /^([a-f0-9]{40})\.(\d{13})\.([A-Za-z0-9_-]{43}(?:,[A-Za-z0-9_-]{43}){0,49})$/.exec(env.DEMO_PROBE);
  if (!parts || parts[1] !== env.DEMO_REVISION) return null;
  const age = now - Number(parts[2]);
  if (!Number.isFinite(age) || age < 0 || age >= 360_000) return null;
  const digests = parts[3].split(",");
  if (digests.length !== 1 && digests.length !== 50) return null;
  const users: Record<string,string> = {};
  const ids = new Set<string>();
  for (const digest of digests) {
    const bytes = unb64url(digest);
    if (b64url(bytes) !== digest) return null;
    const id = "mrag-smoke-" + Array.from(bytes.slice(0, 10), n => n.toString(16).padStart(2, "0")).join("");
    // Reject the entire batch if even distinct hashes would share a user DO.
    if (ids.has(id)) return null;
    ids.add(id);
    users[digest] = id;
  }
  return users;
}
