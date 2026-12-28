// 出站请求的地址检查（防 SSRF）：助理工具、自定义工具、MCP、模型服务、日历订阅等用户或模型给的地址，
// 不能指向本机、内网、链路本地（云元数据）等地址。私有化部署时 Worker 跑在客户机器上，
// 本机端口上还有 wrangler 的调试接口（/cdn-cgi/，可以读写所有存储），必须挡住。
//
// 只检查地址本身（IP 字面量和明显的内网域名），每一跳重定向都重新检查；不做 DNS 解析，
// 指向内网 IP 的公网域名挡不住，私有化部署时建议再在网络层限制出站。
//
// 私有化部署要访问内网服务（本机模型、内网 MCP、内网 CalDAV 等）时，在 ALLOW_PRIVATE_HOSTS 里列出：
//   ALLOW_PRIVATE_HOSTS=ollama.internal,10.0.0.0/8,*.corp.example.com
// 写 * 表示关闭检查（只建议单人使用的私有化部署）。

export class NetGuardError extends Error {}

export type HostResolver = (host: string) => Promise<string[]>;

let allowAll = false;
let allowNames: string[] = [];
let allowSuffixes: string[] = [];
let allowCIDRs: [number, number][] = [];
let dnsGuardURL = "";
let customResolver: HostResolver | null = null;

/// 从环境变量读允许的内网地址（Worker 和 Durable Object 启动时各调用一次）
export function configureNetGuard(env: { ALLOW_PRIVATE_HOSTS?: string; SELFHOST_DNS_GUARD?: string }, resolver?: HostResolver | null) {
  const items = String(env.ALLOW_PRIVATE_HOSTS ?? "").split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  allowAll = items.includes("*");
  allowNames = [];
  allowSuffixes = [];
  allowCIDRs = [];
  dnsGuardURL = String(env.SELFHOST_DNS_GUARD ?? "").trim();
  if (resolver !== undefined) customResolver = resolver;
  for (const it of items) {
    const cidr = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(it);
    if (cidr) {
      const ip = ipv4(cidr[1]);
      const bits = Number(cidr[2]);
      if (ip !== null && bits <= 32) allowCIDRs.push([ip, bits]);
    } else if (it.startsWith("*.")) allowSuffixes.push(it.slice(1));
    else if (it !== "*") {
      const raw = it.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
      allowNames.push(raw);
      const c = canonicalizeHost(raw);
      if (!c.invalid && c.host !== raw) allowNames.push(c.host);
    }
  }
}

function ipv4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1);
  // 禁止前导零（如 012.0.0.1 在 POSIX getaddrinfo 中按八进制解析为 10.0.0.1）
  if (parts.some((part) => part.length > 1 && part.startsWith("0"))) return null;
  const p = parts.map(Number);
  if (p.some((n) => n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

const inCIDR = (ip: number, base: number, bits: number) => bits === 0 || (ip >>> (32 - bits)) === (base >>> (32 - bits));

const PRIVATE_V4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function privateV4(ip: number): boolean {
  return PRIVATE_V4.some(([b, bits]) => inCIDR(ip, ipv4(b)!, bits));
}

/// IPv6 地址展开成 8 段；不是合法无 Zone ID 的 IPv6 返回 null
function ipv6Groups(s: string): number[] | null {
  if (!s.includes(":") || s.includes("%")) return null;
  let tail: number[] = [];
  let head = s;
  // 末尾是 IPv4 写法（::ffff:1.2.3.4）
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const n = ipv4(v4[1]);
    if (n === null) return null;
    tail = [n >>> 16, n & 0xffff];
    head = s.slice(0, -v4[1].length).replace(/:$/, "") || ":";
    if (head.endsWith(":") && !head.endsWith("::")) head = head.slice(0, -1);
  }
  const parts = head.split("::");
  if (parts.length > 2) return null;
  const parse = (x: string): number[] | null => {
    if (!x) return [];
    const segs = x.split(":");
    if (segs.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
    return segs.map((g) => parseInt(g, 16));
  };
  const a = parse(parts[0]), b = parts.length === 2 ? parse(parts[1]) : [];
  if (!a || !b) return null;
  const fill = 8 - tail.length - a.length - b.length;
  if (parts.length === 1 && fill !== 0) return null;
  if (fill < 0 || [...a, ...b].some((g) => !Number.isFinite(g) || g < 0 || g > 0xffff)) return null;
  return [...a, ...Array(parts.length === 2 ? fill : 0).fill(0), ...b, ...tail];
}

function privateV6(g: number[]): boolean {
  const v4 = (hi: number, lo: number) => privateV4(((hi << 16) >>> 0) + lo);
  if (g.every((x) => x === 0)) return true;                                     // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;            // ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return v4(g[6], g[7]); // ::ffff:a.b.c.d / ::a.b.c.d
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return v4(g[6], g[7]);   // ::ffff:0:a.b.c.d (SIIT)
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0) return v4(g[6], g[7]);     // 64:ff9b::/96 NAT64
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;              // 64:ff9b:1::/48 本地 NAT64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;   // 100::/64 丢弃前缀
  if (g[0] === 0x2001 && g[1] === 0) return v4(g[2], g[3]) || v4(g[6] ^ 0xffff, g[7] ^ 0xffff); // 2001::/32 Teredo
  if (g[0] === 0x2002) return v4(g[1], g[2]);                                    // 2002::/16 6to4
  if ((g[0] & 0xfe00) === 0xfc00) return true;                                   // fc00::/7 唯一本地
  if ((g[0] & 0xffc0) === 0xfe80) return true;                                   // fe80::/10 链路本地
  if ((g[0] & 0xff00) === 0xff00) return true;                                   // ff00::/8 组播
  return false;
}

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".intranet", ".corp", ".localdomain"];

/// 统一把各种非标准 IP 写法（012.0.0.1 八进制、127.0.0.0x1 十六进制、127.1 简写、2130706433 整数、IPv6 等）规范化，并拒绝 % Zone ID
function canonicalizeHost(hostname: string): { host: string; raw: string; invalid: boolean } {
  const raw = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!raw || /[%/?#@\s\\]/.test(raw)) return { host: raw, raw, invalid: true };
  if (ipv4(raw) !== null || ipv6Groups(raw) !== null) return { host: raw, raw, invalid: false };
  try {
    const u = new URL(raw.includes(":") ? `http://[${raw}]/` : `http://${raw}/`);
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!host || host.includes("%")) return { host, raw, invalid: true };
    return { host, raw, invalid: false };
  } catch {
    return { host: raw, raw, invalid: true };
  }
}

function allowed(host: string, raw = host): boolean {
  if (allowAll) return true;
  if (allowNames.includes(host) || allowNames.includes(raw)) return true;
  if (allowSuffixes.some((s) => host.endsWith(s) || raw.endsWith(s))) return true;
  const ip = ipv4(host);
  return ip !== null && allowCIDRs.some(([b, bits]) => inCIDR(ip, b, bits));
}

/// 主机名指向本机 / 内网时返回原因，否则 null
export function privateHostReason(hostname: string): string | null {
  const c = canonicalizeHost(hostname);
  if (c.invalid) return "地址格式不支持";
  if (allowed(c.host, c.raw)) return null;
  return intrinsicHostReason(c.host);
}

export function intrinsicHostReason(hostname: string): string | null {
  const c = canonicalizeHost(hostname);
  if (c.invalid) return "地址格式不支持";
  const host = c.host;
  const v4 = ipv4(host);
  if (v4 !== null) return privateV4(v4) ? "内网或本机地址" : null;
  const v6 = ipv6Groups(host);
  if (v6) return privateV6(v6) ? "内网或本机地址" : null;
  const lastLabel = host.split(".").at(-1) ?? "";
  if (/^[\d.]+$/.test(host) || /^0x/i.test(host) || /^(?:\d+|0x[0-9a-f]+)$/i.test(lastLabel)) return "地址格式不支持";
  if (host === "localhost" || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return "内网或本机地址";
  // 不带点的主机名只在内网里能解析（Docker 服务名等）
  if (!host.includes(".")) return "内网或本机地址";
  return null;
}

/// 挡住 wrangler / Miniflare 本地调试接口（即使 ALLOW_PRIVATE_HOSTS 放行了 127.0.0.1 或 * 也绝不允许出站访问）
export function isLocalDebugPath(pathname: string): boolean {
  let p = pathname;
  for (let i = 0; i < 3; i++) {
    try {
      const d = decodeURIComponent(p);
      if (d === p) break;
      p = d;
    } catch {
      return true;
    }
  }
  p = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
  return p === "/cdn-cgi/local" || p.startsWith("/cdn-cgi/local/") || p === "/cdn-cgi/mf" || p.startsWith("/cdn-cgi/mf/");
}

/// 地址必须是 http(s) 且不指向内网，否则抛出 NetGuardError
export function assertPublicURL(input: string | URL): URL {
  let u: URL;
  try {
    u = new URL(String(input));
  } catch {
    throw new NetGuardError("地址无效");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new NetGuardError("只支持 http(s) 地址");
  if (isLocalDebugPath(u.pathname)) throw new NetGuardError("不能访问本地调试接口");
  const reason = privateHostReason(u.hostname);
  if (reason) {
    throw new NetGuardError(`不能访问 ${u.hostname}：${reason}${allowAll ? "" : "（私有化部署可以在 ALLOW_PRIVATE_HOSTS 里允许）"}`);
  }
  return u;
}

/// 主机名（IMAP 等非 HTTP 连接用）
export function assertPublicHost(host: string) {
  const reason = privateHostReason(host);
  if (reason) throw new NetGuardError(`不能连接 ${host}：${reason}${allowAll ? "" : "（私有化部署可以在 ALLOW_PRIVATE_HOSTS 里允许）"}`);
}

async function queryDnsGuard(guardURL: string, host: string, signal?: AbortSignal): Promise<string[]> {
  const ctl = AbortSignal.timeout(5_000);
  const sig = signal ? AbortSignal.any([signal, ctl]) : ctl;
  const sep = guardURL.includes("?") ? "&" : "?";
  const resp = await fetch(`${guardURL}${sep}host=${encodeURIComponent(host)}`, { redirect: "manual", signal: sig });
  if (!resp.ok) throw new NetGuardError(`DNS 安全检查失败（HTTP ${resp.status}）`);
  const data = await resp.json() as { ok?: boolean; addresses?: unknown };
  if (!data?.ok || !Array.isArray(data.addresses)) return [];
  return data.addresses.filter((a): a is string => typeof a === "string" && a.length > 0);
}

/// 判断该主机是否已被 ALLOW_PRIVATE_HOSTS 明确放行（用于私有化部署按主机决定是否强制 DNS 守卫）
export function isPrivateHostAllowed(hostname: string): boolean {
  const c = canonicalizeHost(hostname);
  return !c.invalid && allowed(c.host, c.raw);
}

/// 统一校验邮件出站端口与私有化部署 DNS 守卫：
/// - 仅允许标准加密邮件端口（465/587/993）
/// - 私有化部署（SELFHOSTED="1" 或 PERSONAL_STORAGE="server"）必须配置非空白 SELFHOST_DNS_GUARD（或自定义 resolver），
///   除非当前目标主机已被 ALLOW_PRIVATE_HOSTS 明确放行；
/// - 云端默认部署（PERSONAL_STORAGE="sync" 且非 SELFHOSTED）由平台隔离内网，保持兼容
export function assertMailConnectAllowed(
  host: string,
  port: number,
  env: { SELFHOSTED?: string; PERSONAL_STORAGE?: string; SELFHOST_DNS_GUARD?: string },
): void {
  if (![465, 587, 993].includes(port)) {
    throw new Error("仅允许连接标准加密邮件端口（465/587/993）");
  }
  const selfhost = env.SELFHOSTED === "1" || env.PERSONAL_STORAGE === "server";
  const hasGuard = Boolean(String(env.SELFHOST_DNS_GUARD ?? "").trim()) || Boolean(customResolver);
  if (selfhost && !hasGuard && !isPrivateHostAllowed(host)) {
    throw new Error("私有化部署缺少出站 DNS 安全守卫（SELFHOST_DNS_GUARD）");
  }
}

/// 私有化部署下额外校验域名的 DNS 解析结果，防止 127.0.0.1.nip.io 或 DNS 重绑定绕过主机名检查
export async function assertPublicResolvedHost(hostname: string, signal?: AbortSignal): Promise<void> {
  assertPublicHost(hostname);
  const c = canonicalizeHost(hostname);
  if (c.invalid) throw new NetGuardError(`不能连接 ${hostname}：地址格式不支持`);
  if (allowed(c.host, c.raw) || ipv4(c.host) !== null || ipv6Groups(c.host) !== null) return;
  if (!customResolver && !dnsGuardURL) return;
  let addresses: string[];
  try {
    addresses = customResolver ? await customResolver(c.host) : await queryDnsGuard(dnsGuardURL, c.host, signal);
  } catch (e) {
    if (e instanceof NetGuardError) throw e;
    throw new NetGuardError(`无法解析主机地址 ${hostname}`);
  }
  if (!addresses.length) throw new NetGuardError(`无法解析主机地址 ${hostname}`);
  for (const addr of addresses) {
    const reason = privateHostReason(addr);
    if (reason) {
      throw new NetGuardError(`不能访问 ${hostname}（解析到 ${addr}）：${reason}${allowAll ? "" : "（私有化部署可以在 ALLOW_PRIVATE_HOSTS 里允许）"}`);
    }
  }
}

const MULTI_TENANT_2LABEL = new Set([
  "workers.dev", "pages.dev", "github.io", "gitlab.io", "vercel.app", "netlify.app",
  "fly.dev", "onrender.com", "web.app", "firebaseapp.com", "herokuapp.com",
  "azurewebsites.net", "cloudfront.net", "r2.dev", "ngrok-free.app", "ngrok.io",
  "trycloudflare.com",
]);

const EXACT_HOST_ONLY_SUFFIXES = [".run.app", ".amazonaws.com"];

const CROSS_ORIGIN_SAFE_HEADERS = new Set([
  "accept", "accept-encoding", "accept-language", "cache-control",
  "content-language", "content-length", "content-type",
  "if-match", "if-modified-since", "if-none-match", "if-unmodified-since",
  "pragma", "range", "user-agent",
]);

/// 两个主机是否属于同一个站点（重定向后是否还能带上登录信息；iCloud 会从 caldav.icloud.com 跳到 pXX-caldav.icloud.com）
export function sameSite(a: string, b: string): boolean {
  const ha = a.trim().replace(/\.$/, "").toLowerCase();
  const hb = b.trim().replace(/\.$/, "").toLowerCase();
  if (!ha || !hb) return false;
  if (ha === hb) return true;
  if (ipv4(ha) !== null || ipv4(hb) !== null || ha.includes(":") || hb.includes(":")) return false;
  if (EXACT_HOST_ONLY_SUFFIXES.some((s) => ha.endsWith(s) || hb.endsWith(s))) return false;
  const site = (h: string) => {
    const p = h.split(".");
    if (p.length < 2) return h;
    const tail2 = p.slice(-2).join(".");
    if (MULTI_TENANT_2LABEL.has(tail2)) return p.length >= 3 ? p.slice(-3).join(".") : "";
    // example.co.uk、example.com.cn 这类二级后缀多取一段
    const n = p.length >= 3 && p[p.length - 2].length <= 3 && p[p.length - 1].length === 2 ? 3 : 2;
    return p.slice(-n).join(".");
  };
  const sa = site(ha), sb = site(hb);
  return !!sa && sa === sb;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/// 代替 fetch：每一跳（含重定向）都检查地址与私有化 DNS 解析；跨站或协议降级重定向时仅保留安全标准头，始终剥离 MF-* 内部头
export async function safeFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  let url = assertPublicURL(input);
  if (customResolver || dnsGuardURL) await assertPublicResolvedHost(url.hostname, init.signal ?? undefined);
  const follow = (init.redirect ?? "follow") === "follow";
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  const headers = new Headers(init.headers);
  for (const k of [...headers.keys()]) {
    if (k.toLowerCase().startsWith("mf-")) headers.delete(k);
  }
  for (let hop = 0; ; hop++) {
    init.signal?.throwIfAborted();
    const resp = await fetch(url.toString(), { ...init, method, body, headers, redirect: "manual" });
    const loc = resp.headers.get("location");
    if (!follow || !REDIRECTS.has(resp.status) || !loc) return resp;
    try { await resp.body?.cancel(); } catch { /* 忽略 */ }
    if (hop >= 10) throw new NetGuardError("重定向次数太多");
    let next: URL;
    try {
      next = new URL(loc, url);
    } catch {
      throw new NetGuardError("重定向地址无效");
    }
    next = assertPublicURL(next);
    if (customResolver || dnsGuardURL) await assertPublicResolvedHost(next.hostname, init.signal ?? undefined);
    if (!sameSite(url.hostname, next.hostname) || (url.protocol === "https:" && next.protocol === "http:")) {
      for (const k of [...headers.keys()]) {
        if (!CROSS_ORIGIN_SAFE_HEADERS.has(k.toLowerCase())) headers.delete(k);
      }
    }
    if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === "POST")) {
      if (method !== "HEAD") method = "GET";
      body = undefined;
      headers.delete("content-type");
      headers.delete("content-length");
    }
    url = next;
  }
}
