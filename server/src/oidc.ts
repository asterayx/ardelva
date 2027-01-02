// 用 OIDC（Logto）登录。Worker 是 IdP 唯一的客户端（Logto 里建一个「传统网页应用」）：
// 网页和 iOS 都先跳到 /auth/login，由 Worker 完成授权码换取、校验 ID Token，
// 然后在用户的 Durable Object 里创建 Ardelva 自己的设备会话。
import type { Env } from "./types";

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64url = (s: string) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
export const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
export const sha256 = async (s: string) => b64url(await crypto.subtle.digest("SHA-256", enc.encode(s)));

export function oidcEnabled(env: Env): boolean {
  return !!(env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET);
}

let discovery: { at: number; issuer: string; doc: Discovery } | undefined;
let jwks: { at: number; uri: string; keys: JsonWebKey[] } | undefined;

export async function discover(env: Env): Promise<Discovery> {
  if (env.SSO_DOCUMENT) return env.SSO_DOCUMENT;
  const issuer = env.OIDC_ISSUER!.replace(/\/+$/, "");
  if (discovery && discovery.issuer === issuer && Date.now() - discovery.at < 3600_000) return discovery.doc;
  const r = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`读取 OIDC 配置失败（${r.status}）`);
  const doc = await r.json<Discovery>();
  discovery = { at: Date.now(), issuer, doc };
  return doc;
}

async function signingKeys(uri: string, force = false): Promise<JsonWebKey[]> {
  if (!force && jwks && jwks.uri === uri && Date.now() - jwks.at < 3600_000) return jwks.keys;
  const r = await fetch(uri, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`读取 JWKS 失败（${r.status}）`);
  const keys = (await r.json<{ keys: JsonWebKey[] }>()).keys ?? [];
  jwks = { at: Date.now(), uri, keys };
  return keys;
}

// MARK: 带签名的短期 cookie（保存 state、PKCE verifier、nonce）

async function hmacKey(env: Env): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`ardelva-oidc-state:${env.OIDC_CLIENT_SECRET}`));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function sealState(env: Env, data: unknown): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(data)));
  const sig = b64url(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body)));
  return `${body}.${sig}`;
}

export async function openState<T>(env: Env, sealed: string | undefined): Promise<T | null> {
  if (!sealed) return null;
  const [body, sig] = sealed.split(".");
  if (!body || !sig) return null;
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64url(sig), enc.encode(body));
  if (!ok) return null;
  try { return JSON.parse(dec.decode(unb64url(body))) as T; } catch { return null; }
}

// MARK: 授权码换 token、校验 ID Token

export interface IdClaims { sub: string; email?: string; email_verified?: boolean; name?: string; username?: string; nonce?: string }

export async function exchangeCode(env: Env, code: string, verifier: string, redirectURI: string): Promise<IdClaims & { nonce?: string }> {
  const d = await discover(env);
  const r = await fetch(d.token_endpoint, {
    // Keep credentials on the advertised token endpoint in both workerd and Node.
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(env.SSO_POST ? {} : {authorization: "Basic " + btoa(`${encodeURIComponent(env.OIDC_CLIENT_ID!)}:${encodeURIComponent(env.OIDC_CLIENT_SECRET!)}`)}),
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectURI, code_verifier: verifier, client_id: env.OIDC_CLIENT_ID!, ...(env.SSO_POST ? {client_secret:env.OIDC_CLIENT_SECRET!} : {}) }),
  });
  if (r.status >= 300 && r.status < 400) throw new Error("登录失败：令牌端点不允许重定向");
  const body = await r.json<{ id_token?: string; error?: string; error_description?: string }>().catch(() => ({} as { id_token?: string; error?: string; error_description?: string }));
  if (!r.ok || !body.id_token) throw new Error(`登录失败：${body.error_description ?? body.error ?? r.status}`);
  return verifyIdToken(env, d, body.id_token);
}

type Alg = { name: string; hash?: string; namedCurve?: string };
const algs: Record<string, { import: Alg; verify: Alg }> = {
  RS256: { import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  RS384: { import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  RS512: { import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  ES256: { import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
  ES384: { import: { name: "ECDSA", namedCurve: "P-384" }, verify: { name: "ECDSA", hash: "SHA-384" } },
  ES512: { import: { name: "ECDSA", namedCurve: "P-521" }, verify: { name: "ECDSA", hash: "SHA-512" } },
};

export async function verifyIdToken(env: Env, d: Discovery, token: string): Promise<IdClaims> {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new Error("ID Token 格式错误");
  const header = JSON.parse(dec.decode(unb64url(h))) as { alg: string; kid?: string };
  const alg = algs[header.alg];
  if (!alg) throw new Error(`不支持的签名算法 ${header.alg}`);
  let keys = await signingKeys(d.jwks_uri);
  let jwk = keys.find((k) => (k as { kid?: string }).kid === header.kid) ?? (header.kid ? undefined : keys[0]);
  if (!jwk) {
    keys = await signingKeys(d.jwks_uri, true); // 密钥轮换
    jwk = keys.find((k) => (k as { kid?: string }).kid === header.kid);
  }
  if (!jwk) throw new Error("找不到签名密钥");
  const key = await crypto.subtle.importKey("jwk", jwk, alg.import, false, ["verify"]);
  const ok = await crypto.subtle.verify(alg.verify, key, unb64url(s), enc.encode(`${h}.${p}`));
  if (!ok) throw new Error("ID Token 签名无效");
  const c = JSON.parse(dec.decode(unb64url(p))) as IdClaims & { iss: string; aud: string | string[]; azp?: string; exp: number; iat?: number };
  const now = Date.now() / 1000;
  if (c.iss !== d.issuer) throw new Error("ID Token 签发者不匹配");
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (aud.length > 1 && c.azp !== env.OIDC_CLIENT_ID!) throw new Error("ID Token 授权方不匹配");
  if (!aud.includes(env.OIDC_CLIENT_ID!)) throw new Error("ID Token 受众不匹配");
  if (!c.exp || c.exp < now - 60) throw new Error("ID Token 已过期");
  if (typeof c.sub !== "string" || !c.sub.trim()) throw new Error("ID Token 缺少 sub");
  return c;
}

/// IdP 用户 → Ardelva 用户 ID（Durable Object 的名字）。USER_ALIASES 可以把某个 IdP 用户接到已有的用户上（迁移旧数据）
export async function userIdFor(env: Env, sub: string): Promise<string> {
  try {
    const aliases = JSON.parse(env.USER_ALIASES || "{}") as Record<string, string>;
    const a = aliases[sub];
    if (typeof a === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(a)) return a;
  } catch { /* 配置错误时忽略 */ }
  const clean = sub.replace(/[^A-Za-z0-9_.-]/g, "_");
  if (sub.length <= 61) return "lt-" + clean;
  const digest = (await sha256(sub)).slice(0, 17);
  return `lt-${clean.slice(0, 43)}-${digest}`;
}
