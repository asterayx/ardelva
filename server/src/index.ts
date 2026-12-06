import type { Env } from "./types";
import { discover, exchangeCode, oidcEnabled, openState, randomToken, sealState, sha256, b64url, userIdFor } from "./oidc";
export { UserAgent } from "./agent";
export { Sandbox } from "./tools/sandbox-do";

/// 入口：
/// - /auth/*：登录（OIDC）、iOS 兑换会话、退出
/// - /api/*：校验会话后转给该用户的 Durable Object
/// - 其余路径由静态资源（网页）处理，不会进到这里
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = publicURL(req, env);
    if (url.pathname === "/api/health") return Response.json({ ok: true, service: "ardelva-agent", login: oidcEnabled(env) ? "oidc" : "token" });
    if (url.pathname === "/auth/google/callback") return googleCallback(env, url);
    if (url.pathname.startsWith("/auth/")) return handleAuth(req, env, url).catch((e) => authError((e as Error).message));
    if (!url.pathname.startsWith("/api/")) return new Response("Ardelva agent", { status: 404 });
    if (url.pathname === "/api/preview" && req.method === "GET") return previewShell();

    // 待办的日历订阅地址：/api/cal/<用户的 Durable Object ID>/<令牌>.ics（日历 App 订阅时带不了登录信息，凭令牌）
    const cal = /^\/api\/cal\/([0-9a-f]{64})\/([A-Za-z0-9_-]{16,64})\.ics$/.exec(url.pathname);
    if (cal && (req.method === "GET" || req.method === "HEAD")) {
      let stub: DurableObjectStub;
      try { stub = env.USER.get(env.USER.idFromString(cal[1])); } catch { return new Response("Not found", { status: 404 }); }
      return stub.fetch("https://do/internal/tasks-feed", { method: "POST", body: JSON.stringify({ token: cal[2] }) });
    }

    const auth = await authenticate(req, env, url);
    if ("error" in auth) return Response.json({ error: auth.error }, { status: auth.status });

    const headers = new Headers(req.headers);
    headers.delete("authorization");
    headers.delete("cookie");
    headers.set("x-user-id", auth.userId);
    headers.set("x-session-id", auth.sessionId);
    headers.set("x-session-secret", auth.secret);
    url.searchParams.delete("token");
    return userStub(env, auth.userId).fetch(new Request(url.toString(), { method: req.method, headers, body: req.body, redirect: "manual" }));
  },
} satisfies ExportedHandler<Env>;

/// 网页预览的外壳页：网页把助理生成的 HTML 用 postMessage 发进来，这里 document.write 显示。
/// 它自己的 CSP 带 sandbox：页面处在独立的空白来源里，读不到本站的 cookie、localStorage 和接口；
/// 同时放开脚本、外部库、图片、字体（不受主页面 CSP 的限制，模型生成的图表页才能跑）。不需要登录。
/// snapshot: true 时（存到笔记要预览截图）在页面后面加上截图脚本（本站静态文件 /vendor/html-to-image.js，不用 iframe，沙盒里能用），
/// 等页面画好后截成 PNG，postMessage { type: "ardelva-snapshot", png } 发回去。
const SNAPSHOT_SCRIPT = `<script src="/vendor/html-to-image.js"><\/script><script>(function () {
  function done(m) { parent.postMessage(Object.assign({ type: "ardelva-snapshot" }, m), "*"); }
  // 等页面画完：加载后先等 1.2 秒，再每 0.4 秒看一次页面和画布有没有变化，连续两次没变（最多 8 秒）就截
  function sig() {
    var s = document.body ? document.body.innerHTML.length : 0;
    var cs = document.querySelectorAll("canvas");
    for (var i = 0; i < cs.length && i < 6; i++) { try { s += ":" + cs[i].toDataURL().length; } catch (e) { s += ":x"; } }
    return String(s);
  }
  function go() {
    var t0 = Date.now(), last = null, same = 0;
    setTimeout(function poll() {
      var cur = sig();
      same = cur === last ? same + 1 : 0;
      last = cur;
      if (same >= 2 || Date.now() - t0 > 8000) shot(); else setTimeout(poll, 400);
    }, 1200);
  }
  function shot() {
    var el = document.documentElement, b = document.body;
    // 按内容实际高度截（页面内容比窗口矮时不留大片空白）
    var bottom = 0; if (b) for (var i = 0; i < b.children.length; i++) { var r = b.children[i].getBoundingClientRect(); if (r.height) bottom = Math.max(bottom, r.bottom + scrollY); }
    var h = Math.min(Math.max(bottom ? Math.ceil(bottom + 16) : el.scrollHeight, 120), 1600);
    if (!window.htmlToImage) return done({ error: "截图脚本没有加载" });
    var opts = { width: innerWidth, height: h, pixelRatio: 2, backgroundColor: getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)" ? getComputedStyle(el).backgroundColor : "#ffffff", skipFonts: true };
    // Safari 第一次画时嵌进去的图片（包括 three.js、图表这些画布转成的图片）常常还没解码，画出来是空白：先空跑一次
    htmlToImage.toCanvas(b || el, opts).catch(function () {})
      .then(function () { return htmlToImage.toPng(b || el, opts); })
      .then(function (png) { done({ png: png }); }, function (e) { done({ error: String(e && e.message || e) }); });
  }
  if (document.readyState === "complete") go(); else addEventListener("load", go);
})();<\/script>`;
// 沙盒页面是空白来源，读 localStorage / sessionStorage 会直接报错，生成的页面常常因此整段脚本跑不起来：
// 换成只在内存里的版本（关掉就没了）。document.open 不会换掉 window，所以在写入页面前装好就行
const STORAGE_SHIM = `(function(){function S(){var d=Object.create(null);return{getItem:function(k){k=String(k);return k in d?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d=Object.create(null)},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}["localStorage","sessionStorage"].forEach(function(n){try{window[n].length}catch(e){try{Object.defineProperty(window,n,{value:S(),configurable:true})}catch(_){}}})})();`;
const PREVIEW_SHELL = `<!doctype html><meta charset="utf-8"><script>
${STORAGE_SHIM}
// 截图时 WebGL 画布要保留画好的内容（默认画完一帧就清空，截出来是空白）
function keepWebGL() {
  var get = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, o) {
    if (/^(webgl2?|experimental-webgl)$/.test(t)) o = Object.assign({}, o, { preserveDrawingBuffer: true });
    return get.call(this, t, o);
  };
}
var SNAP = ${JSON.stringify(SNAPSHOT_SCRIPT).replace(/<\//g, "<\\/")};
addEventListener("message", function (e) {
  if (e.source !== parent || typeof e.data !== "object" || !e.data || e.data.type !== "ardelva-preview") return;
  if (e.data.snapshot) keepWebGL();
  document.open(); document.write(String(e.data.html) + (e.data.snapshot ? SNAP : "")); document.close();
}, { once: false });
parent.postMessage({ type: "ardelva-preview-ready" }, "*");
</script>`;
function previewShell(): Response {
  return new Response(PREVIEW_SHELL, { headers: {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'self'",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "public, max-age=3600",
  } });
}

/// Google 授权回来（日历、Gmail）：state = <用户的 Durable Object ID>.<一次性随机串>，转给那个用户的 DO 换 refresh token，再跳回网页
async function googleCallback(env: Env, url: URL): Promise<Response> {
  const m = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{8,64})$/.exec(url.searchParams.get("state") ?? "");
  const code = url.searchParams.get("code");
  if (!m) return authError("授权链接无效");
  if (!code) return authError(`Google 没有完成授权：${url.searchParams.get("error") ?? "已取消"}`);
  let stub: DurableObjectStub;
  try { stub = env.USER.get(env.USER.idFromString(m[1])); } catch { return authError("授权链接无效"); }
  const r = await stub.fetch("https://do/internal/google-callback", { method: "POST", body: JSON.stringify({ nonce: m[2], code }) });
  const j = await r.json().catch(() => ({ ok: false, message: "授权失败", origin: "" })) as { ok: boolean; message: string; origin: string; section?: string };
  if (!j.ok && !j.origin) return authError(j.message);
  const back = new URL("/settings", j.origin || url.origin);
  // 回到设置页里发起连接的那一节（日历 / 邮件），带上结果说明
  back.searchParams.set("google", j.ok ? "ok" : "error");
  back.searchParams.set("msg", j.message);
  if (j.section === "mail" || j.section === "calendar") back.hash = j.section;
  return new Response(null, { status: 302, headers: { location: back.toString() } });
}

/// 请求的对外地址。私有化部署放在反向代理（Caddy 等）后面时，Worker 收到的是内网地址，
/// 用 PUBLIC_URL（例如 https://agent.example.com）换成用户实际访问的地址：登录回调、Cookie 的 Secure、同源检查都靠它
function publicURL(req: Request, env: Env): URL {
  const url = new URL(req.url);
  if (env.PUBLIC_URL) {
    try {
      const pub = new URL(env.PUBLIC_URL);
      url.protocol = pub.protocol;
      url.host = pub.host;
    } catch { /* 配置错误：按原地址处理 */ }
  }
  return url;
}

const userStub = (env: Env, userId: string) => env.USER.get(env.USER.idFromName(userId));

// MARK: 会话

const COOKIE = "ardelva_session";
const STATE_COOKIE = "ardelva_oidc";
/// 会话令牌：<用户ID>~<会话ID>~<密钥>。服务端只保存密钥的哈希
export const parseToken = (t: string) => {
  const [userId, sessionId, secret] = t.split("~");
  if (!userId || !sessionId || !secret || !/^[A-Za-z0-9_.-]{1,64}$/.test(userId)) return null;
  return { userId, sessionId, secret };
};

function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const secure = (url: URL) => url.protocol === "https:";
const setCookie = (url: URL, name: string, value: string, maxAge: number, sameSite = "Lax") =>
  `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${secure(url) ? "; Secure" : ""}`;

type Auth = { userId: string; sessionId: string; secret: string } | { error: string; status: number };

async function authenticate(req: Request, env: Env, url: URL): Promise<Auth> {
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : (url.searchParams.get("token") ?? "");
  const cookie = cookies(req)[COOKIE];

  if (bearer) {
    const t = parseToken(bearer);
    if (t) return t;
    // 旧版：AUTH_TOKENS 里配置的固定令牌
    const legacy = await resolveLegacy(env, bearer);
    if (legacy) return { userId: legacy, sessionId: "legacy", secret: "" };
    return { error: "未授权：令牌无效", status: 401 };
  }
  if (cookie) {
    const t = parseToken(cookie);
    if (!t) return { error: "未登录", status: 401 };
    // 浏览器会话：防跨站请求。写操作必须带自定义头（跨站页面不经预检带不了），WebSocket 必须同源
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin) return { error: "跨站请求被拒绝", status: 403 };
    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (upgrade && !origin) return { error: "跨站请求被拒绝", status: 403 };
    if (!upgrade && !["GET", "HEAD"].includes(req.method) && req.headers.get("x-ardelva") !== "1") {
      return { error: "缺少请求头 x-ardelva", status: 403 };
    }
    return t;
  }
  return { error: "未登录", status: 401 };
}

// MARK: /auth

const authError = (message: string) => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>登录失败</title>
<body style="font-family:system-ui;max-width:420px;margin:15vh auto;padding:0 20px;color:#1f1f1e">
<h2 style="font-weight:600">登录失败</h2><p style="color:#5c5b57">${message.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p><p><a href="/">返回</a></p></body>`,
  { status: 400, headers: { "content-type": "text/html; charset=utf-8" } },
);

interface LoginState { state: string; verifier: string; nonce: string; client: "web" | "ios" | "mac"; returnTo: string; challenge?: string; name?: string }

async function handleAuth(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;

  // 网页 / iOS / Mac 录音助手发起登录（App 走 PKCE 兑换码）
  if (path === "/auth/login" && req.method === "GET") {
    if (!oidcEnabled(env)) return authError("服务端还没有配置 OIDC（OIDC_ISSUER、OIDC_CLIENT_ID、OIDC_CLIENT_SECRET）。");
    const d = await discover(env);
    const c = url.searchParams.get("client");
    const client = c === "ios" || c === "mac" ? c : "web";
    const ret = url.searchParams.get("return") ?? "/";
    const st: LoginState = {
      state: randomToken(16), verifier: randomToken(32), nonce: randomToken(16), client,
      // 只允许站内路径，防止开放重定向
      returnTo: /^\/(?!\/)/.test(ret) ? ret : "/",
    };
    if (client !== "web") {
      const challenge = url.searchParams.get("challenge") ?? "";
      if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return authError("缺少 PKCE challenge");
      st.challenge = challenge;
      st.name = (url.searchParams.get("device") ?? (client === "mac" ? "Mac" : "iPhone")).slice(0, 60);
    }
    const target = new URL(d.authorization_endpoint);
    target.search = new URLSearchParams({
      client_id: env.OIDC_CLIENT_ID!, response_type: "code", redirect_uri: `${url.origin}/auth/callback`,
      scope: "openid profile email", state: st.state, nonce: st.nonce,
      code_challenge: b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(st.verifier))),
      code_challenge_method: "S256",
    }).toString();
    // 默认沿用 IdP 上已有的登录状态；切换账号时传 prompt=login
    if (url.searchParams.get("prompt") === "login") target.searchParams.set("prompt", "login");
    return new Response(null, {
      status: 302,
      headers: { location: target.toString(), "set-cookie": setCookie(url, STATE_COOKIE, await sealState(env, st), 600) },
    });
  }

  // IdP 回调
  if (path === "/auth/callback" && req.method === "GET") {
    const st = await openState<LoginState>(env, cookies(req)[STATE_COOKIE]);
    if (url.searchParams.get("error")) return authError(url.searchParams.get("error_description") ?? url.searchParams.get("error")!);
    if (!st || st.state !== url.searchParams.get("state")) return authError("登录状态已失效，请重新登录。");
    const claims = await exchangeCode(env, url.searchParams.get("code") ?? "", st.verifier, `${url.origin}/auth/callback`);
    if (claims.nonce !== st.nonce) return authError("登录校验失败（nonce）。");
    const userId = userIdFor(env, claims.sub);
    const stub = userStub(env, userId);
    const profile = { sub: claims.sub, email: claims.email ?? null, name: claims.name ?? claims.username ?? null };
    const clear = setCookie(url, STATE_COOKIE, "", 0);

    if (st.client === "ios" || st.client === "mac") {
      // 一次性兑换码交给 App（ASWebAuthenticationSession 接住 ardelva:// 回调），App 再用 PKCE verifier 兑换会话
      const r = await stub.fetch("https://do/internal/auth-code", {
        method: "POST", headers: { "x-user-id": userId },
        body: JSON.stringify({ challenge: st.challenge, name: st.name, profile }),
      });
      const { code } = await r.json<{ code: string }>();
      const headers = new Headers({ location: `ardelva://auth?code=${encodeURIComponent(code)}` });
      headers.append("set-cookie", clear);
      return new Response(null, { status: 302, headers });
    }

    const r = await stub.fetch("https://do/internal/session", {
      method: "POST", headers: { "x-user-id": userId },
      body: JSON.stringify({ platform: "web", name: browserName(req.headers.get("user-agent") ?? ""), profile }),
    });
    const { token } = await r.json<{ token: string }>();
    const headers = new Headers({ location: st.returnTo });
    headers.append("set-cookie", clear);
    headers.append("set-cookie", setCookie(url, COOKIE, token, 180 * 86400));
    return new Response(null, { status: 302, headers });
  }

  // iOS / Mac：用兑换码 + PKCE verifier 换会话令牌
  if (path === "/auth/redeem" && req.method === "POST") {
    type Redeem = { code?: string; verifier?: string; name?: string; platform?: string };
    const b = await req.json<Redeem>().catch(() => ({} as Redeem));
    const t = parseToken(b.code ?? "");
    if (!t || !b.verifier) return Response.json({ error: "兑换码无效" }, { status: 400 });
    const r = await userStub(env, t.userId).fetch("https://do/internal/redeem", {
      method: "POST", headers: { "x-user-id": t.userId },
      body: JSON.stringify({ codeId: t.sessionId, secret: t.secret, challenge: await sha256(b.verifier).then((x) => x), name: b.name, platform: b.platform === "mac" ? "mac" : "ios" }),
    });
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json; charset=utf-8" } });
  }

  // 退出：吊销当前会话
  if (path === "/auth/logout" && req.method === "POST") {
    const raw = cookies(req)[COOKIE] ?? (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const t = parseToken(raw);
    if (cookies(req)[COOKIE] && req.headers.get("x-ardelva") !== "1") return Response.json({ error: "缺少请求头 x-ardelva" }, { status: 403 });
    if (t) {
      await userStub(env, t.userId).fetch("https://do/internal/logout", {
        method: "POST", headers: { "x-user-id": t.userId }, body: JSON.stringify(t),
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json", "set-cookie": setCookie(url, COOKIE, "", 0) },
    });
  }

  return new Response("Not found", { status: 404 });
}

function browserName(ua: string): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "浏览器";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} · ${os}` : browser;
}

// MARK: 旧版固定令牌

let tokens: { raw: string; map: Map<string, string> } | undefined;

async function resolveLegacy(env: Env, token: string): Promise<string | null> {
  if (!token || !env.AUTH_TOKENS) return null;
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
