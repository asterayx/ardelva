// 两种部署都能用的入口保护：按来源限速（未登录也能调的接口）、请求体大小上限。
// 都在 Worker 这一层、只用内存：限速按 Worker 实例各算各的（云端多个实例时是近似值，够挡住单个来源的猛刷）；
// 需要更严的限制时在前面的网关 / WAF 上配。
import type { Env } from "./types";

/// 令牌桶：每个来源最多攒 capacity 次，每分钟补回 perMinute 次
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private capacity: number, private perMinute: number, private maxKeys = 20_000) {}

  /// 取一次；返回 false 表示这个来源太快了
  take(key: string, now = Date.now()): boolean {
    let b = this.buckets.get(key);
    if (!b) {
      // 来源太多时先清掉已经攒满的（很久没来的），仍然满则按 FIFO 淘汰最老条目，避免被随机 IP 洪泛清零全局限流状态
      if (this.buckets.size >= this.maxKeys) {
        for (const [k, v] of this.buckets) if (this.refilled(v, now) >= this.capacity) this.buckets.delete(k);
        while (this.buckets.size >= this.maxKeys) {
          const oldest = this.buckets.keys().next().value;
          if (oldest === undefined) break;
          this.buckets.delete(oldest);
        }
      }
      b = { tokens: this.capacity, at: now };
      this.buckets.set(key, b);
    }
    b.tokens = this.refilled(b, now);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private refilled(b: { tokens: number; at: number }, now: number): number {
    return Math.min(this.capacity, b.tokens + Math.max(0, now - b.at) / 60_000 * this.perMinute);
  }
}

/// 请求来自哪里。反向代理 / Cloudflare 会带上真实地址；都没有（直接暴露的私有化部署）时返回 null，不限速——
/// 那时分不出来源，限了会把所有人一起挡住
export function clientAddress(req: Request): string | null {
  const direct = req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip");
  if (direct) return direct.trim();
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || null;
}

/// 未登录也能调的接口每个来源每分钟的次数（PUBLIC_RATE_PER_MIN，默认 60；0 表示不限）
export function publicRate(env: Env): number {
  const n = Number(env.PUBLIC_RATE_PER_MIN ?? "");
  return env.PUBLIC_RATE_PER_MIN !== undefined && env.PUBLIC_RATE_PER_MIN !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 60;
}

let limiter: { rate: number; bucket: RateLimiter } | undefined;

/// 兑换登录码、打开分享链接等不用登录的接口：同一来源太快时返回 429，否则返回 null
export function limitPublic(req: Request, env: Env, scope: string, now = Date.now()): Response | null {
  const rate = publicRate(env);
  if (!rate) return null;
  const from = clientAddress(req);
  if (!from) return null;
  if (!limiter || limiter.rate !== rate) limiter = { rate, bucket: new RateLimiter(rate, rate) };
  if (limiter.bucket.take(scope + " " + from, now)) return null;
  return Response.json({ error: "尝试次数过多，请稍后再试" }, { status: 429, headers: { "retry-after": "30" } });
}

/// 单个请求体的上限（MAX_REQUEST_MB，默认 110：导入 ZIP 最大 100 MiB，再留一点表单开销）。
/// 没设 MAX_REQUEST_MB 时跟着已有的业务上限走：把会议录音导入调大了（MAX_AUDIO_IMPORT_MB）的部署，升级后不用再多配一项
export function maxRequestBytes(env: Env): number {
  const n = Number(env.MAX_REQUEST_MB ?? "");
  if (Number.isFinite(n) && n > 0) return n * 1024 * 1024;
  const audio = Number(env.MAX_AUDIO_IMPORT_MB ?? "");
  return Math.max(110, Number.isFinite(audio) && audio > 0 ? audio + 10 : 0) * 1024 * 1024;
}

/// 请求头里声明的大小已经超限：在读进内存之前就拒绝（各接口自己的上限仍然照查）
export function tooLarge(req: Request, env: Env): Response | null {
  const len = Number(req.headers.get("content-length") ?? "");
  if (!Number.isFinite(len) || len <= maxRequestBytes(env)) return null;
  return Response.json({ error: "上传的内容太大" }, { status: 413 });
}

/// 没有专门处理的异常回给客户端的文字：我们自己写的提示（中文）原样给，
/// 运行环境、依赖库抛出的内部信息（SQL、堆栈片段、上游地址……）只进日志，不回传
export function publicMessage(e: unknown): string {
  const msg = (e as Error)?.message ?? String(e);
  return /\p{Script=Han}/u.test(msg) ? msg : "服务器内部错误，请稍后再试";
}
