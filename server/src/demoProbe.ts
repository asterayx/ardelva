import type { Env } from "./types";
import { LegacyTokens } from "./legacyTokens";
import { b64url, unb64url } from "./oidc";

type ProbeEnv = Pick<Env, "DEMO_PROBE" | "DEMO_REVISION" | "DEMO_SSO">;

// A tagged Demo release can install one smoke verifier or 50 concurrent
// verifiers. All share the same expiry. No user ID comes from the caller.
export async function demoProbe(req: Request, env: ProbeEnv, bearer: string, now = Date.now()) {
  if (!env.DEMO_PROBE) return null;
  const url = new URL(req.url);
  if (url.origin !== "https://demo.ardelva.com" || req.headers.has("upgrade") ||
      req.headers.has("cookie") || req.headers.has("origin") || req.headers.has("x-ardelva-browser") ||
      req.headers.get("authorization") !== "Bearer " + bearer) return null;
  const memory = /^\/api\/memory\/[a-f0-9]{8}$/.test(url.pathname);
  if (url.search && !(memory && req.method === "DELETE" && /^\?updated=\d+$/.test(url.search))) return null;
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
  // A tagged live run may use a second independent set of six-minute
  // credentials. Slot order is fixed by the release, never by the client.
  const fields = env.DEMO_PROBE.split(".");
  if ((fields.length !== 3 && fields.length !== 4) || fields[0] !== env.DEMO_REVISION ||
      !/^[a-f0-9]{40}$/.test(fields[0]) || !/^\d{13}$/.test(fields[1])) return null;
  const age = now - Number(fields[1]);
  const initial = fields[2].split(",");
  const next = fields.length === 4 ? fields[3].split(",") : [];
  if (!Number.isFinite(age) || age < 0 || age >= (next.length ? 600_000 : 360_000)) return null;
  if (initial.length !== 1 && initial.length !== 50) return null;
  if (next.length && (initial.length !== 50 || next.length !== 50)) return null;
  const all = [...initial,...next];
  if (new Set(all).size !== all.length ||
      !all.every(s => /^[A-Za-z0-9_-]{43}$/.test(s) && b64url(unb64url(s)) === s)) return null;
  const users: Record<string,string> = {};
  const ids = new Set<string>();
  for (const [slot,digest] of initial.entries()) {
    const bytes = unb64url(digest);
    const id = "mrag-smoke-" + Array.from(bytes.slice(0, 10), n => n.toString(16).padStart(2, "0")).join("");
    if (ids.has(id)) return null;
    ids.add(id);
    if (age < 360_000) users[digest] = id;
    if (next.length && age >= 240_000) users[next[slot]] = id;
  }
  return users;
}
