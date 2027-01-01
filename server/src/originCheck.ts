// 对外地址（PUBLIC_URL）验证：真的从对外地址访问一次，确认打到的是这台服务器。
//
// 做法：/api/health?probe=<随机数> 返回 proof = HMAC(服务器密钥, 随机数) 的前 16 字节。
// 服务器自己算一遍，再去对外地址要一遍，两个一样就说明对外地址后面是同一套部署（同一份密钥）；
// 打到别的 Ardelva（同一个地址指错了机器）时 proof 对不上。密钥本身不出现在任何响应里。
// 私有化部署的启动脚本、selfhost/check.mjs 用同一个接口：本机地址和对外地址各要一次 proof 再比（selfhost/origin-probe.mjs）。

const enc = new TextEncoder();
export const PROBE_NONCE = /^[A-Za-z0-9_-]{16,64}$/;

type KeyEnv = { MASTER_KEY?: string; AUTH_TOKENS?: string; AUTH_TOKEN_DIGESTS?: string; OIDC_CLIENT_SECRET?: string };

/// 健康检查里的 proof。没有任何服务器密钥（只有开发环境会这样）或随机数不合格时返回 null
export async function probeProof(env: KeyEnv, nonce: string | null): Promise<string | null> {
  const secret = env.MASTER_KEY || env.AUTH_TOKENS || env.OIDC_CLIENT_SECRET;
  if (!secret || !nonce || !PROBE_NONCE.test(nonce)) return null;
  const key = await crypto.subtle.importKey("raw", enc.encode("ardelva-origin-probe:" + secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(nonce)));
  return [...sig.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/// none：没有配置 PUBLIC_URL（云端按请求的域名，不需要验证）
/// ok：对外地址打到的就是这台服务器
/// other：对外地址能打开，是另一台 Ardelva（同一个地址指错了机器）
/// foreign：对外地址能打开，但不是 Ardelva
/// redirect：对外地址跳转到了别处（常见是 http 跳 https，或者反向代理配置不对）
/// unreachable：服务器访问不到自己的对外地址（内网、隧道常见，不一定是配错；以浏览器的检查为准）
/// unknown：没有服务器密钥，无法确认是不是同一台
export type OriginResult = "none" | "ok" | "other" | "foreign" | "redirect" | "unreachable" | "unknown";
export interface OriginCheck {
  configured: string | null;
  result: OriginResult;
  /// 原始值，不是给人看的句子（网页按 result 拼说明）：redirect 跳转到的地址；other 对方的对外地址；
  /// unreachable 是 "timeout"、"invalid"（PUBLIC_URL 写错）、"HTTP 502" 或网络错误
  detail?: string;
  checkedAt: number;
}

const TTL = 60_000;
let cached: OriginCheck | null = null;
let running: Promise<OriginCheck> | null = null;

/// 结果缓存一分钟，「重新验证」时 force。同一时间只跑一次（反复点按钮不会叠请求）
export function checkOrigin(env: KeyEnv & { PUBLIC_URL?: string }, opts: { force?: boolean; fetcher?: typeof fetch; now?: () => number } = {}): Promise<OriginCheck> {
  const now = opts.now ?? Date.now;
  if (!opts.force && cached && now() - cached.checkedAt < TTL && cached.configured === (env.PUBLIC_URL || null)) return Promise.resolve(cached);
  running ??= run(env, opts.fetcher ?? fetch, now).then((r) => (cached = r)).finally(() => { running = null; });
  return running;
}

/// 测试用
export function resetOriginCheck() { cached = null; running = null; }

function sanitizeRedirectTarget(location: string | null, status: number): string {
  if (!location) return String(status);
  try {
    const u = new URL(location);
    return u.origin + u.pathname;
  } catch {
    return location.split(/[?#]/)[0] || String(status);
  }
}

async function run(env: KeyEnv & { PUBLIC_URL?: string }, fetcher: typeof fetch, now: () => number): Promise<OriginCheck> {
  const configured = env.PUBLIC_URL?.trim() || null;
  const done = (result: OriginResult, detail?: string): OriginCheck => ({ configured, result, ...(detail ? { detail: detail.slice(0, 200) } : {}), checkedAt: now() });
  if (!configured) return done("none");
  let origin: string;
  try { origin = new URL(configured).origin; } catch { return done("unreachable", "invalid"); }
  const nonce = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const expected = await probeProof(env, nonce);
  let res: Response;
  try {
    res = await fetcher(`${origin}/api/health?probe=${nonce}`, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
  } catch (e) {
    return done("unreachable", (e as Error).name === "TimeoutError" ? "timeout" : String((e as Error).message || e));
  }
  if (res.status >= 300 && res.status < 400) return done("redirect", sanitizeRedirectTarget(res.headers.get("location"), res.status));
  if (!res.ok) return done("unreachable", "HTTP " + res.status);
  const body = await res.json().catch(() => null) as { service?: string; origin?: string; proof?: string } | null;
  if (body?.service !== "ardelva-agent") return done("foreign");
  if (!expected) return done("unknown");
  if (body.proof !== expected) return done("other", body.origin);
  return done("ok");
}
