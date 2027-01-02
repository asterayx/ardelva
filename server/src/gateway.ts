import { forward } from "./platform/objects";
import { forwardOutbound } from "./mail/outbound";
import { limitedBody } from "./requestLimit";
import { limitPublic, tooLarge } from "./limits";
import type { Proof } from "./linkAccess";
import { openShare, openShareOg, openShareOgImage, validShareKey } from "./shares";
import { openSiteOg, openSiteOgImage, openSiteRead } from "./sites";
import { isSiteKind, SITE_DEFS, type SiteKind } from "./siteContent";
import { injectOgMeta, type OgMeta } from "./ogCard";
import { SecretBox } from "./secure";
import { LegacyTokens } from "./legacyTokens";
import { isDemoVisitor } from "./org/demoRead";
import { DEMO_ORG_ID } from "./org/demoRoster";
import { ORG_ID } from "./org/model";
import { call, callerHeaders, directoryStub, orgStub, type Caller } from "./org/stubs";
import { imEnabled, imRoomStub, orgHubStub } from "./im/stubs";
import type { ResolvedRtcConfig } from "./rtc/adapter";
import { createRtcAdapter } from "./rtc/livekit";
import { demoProbe } from "./demoProbe";
import type { Env } from "./types";
import { configureNetGuard } from "./netguard";
import { PREVIEW_SHELL } from "./previewShell";
import { probeProof } from "./originCheck";
import { discover, exchangeCode, oidcEnabled, openState, randomToken, sealState, sha256, b64url, userIdFor } from "./oidc";
import { trError, type Lang } from "./i18n";
import { langFromAcceptLanguage } from "./notes/lang";

export function reqLang(req: Request): Lang {
  const hdr = req.headers.get("x-ardelva-lang")?.trim().toLowerCase();
  if (hdr === "en" || hdr?.startsWith("en-")) return "en";
  if (hdr === "zh" || hdr?.startsWith("zh-")) return "zh";
  return langFromAcceptLanguage(req.headers.get("accept-language")) === "en" ? "en" : "zh";
}

export const SHARE_HTML_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https: wss:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

async function renderSpaWithOg(req: Request, env: Env, url: URL, meta: OgMeta): Promise<Response> {
  let html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8" /><title>Ardelva</title></head><body><div id="root"></div></body></html>`;
  let baseHeaders: Headers | null = null;
  if (env.ASSETS) {
    const assetRes = await env.ASSETS.fetch(new Request(new URL("/", url.origin), { method: "GET" }));
    if (assetRes.ok) {
      html = await assetRes.text();
      baseHeaders = assetRes.headers;
    }
  }
  const out = injectOgMeta(html, meta);
  const headers = new Headers();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "private, no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  const isViteDev = html.includes("/@vite/client");
  const csp = baseHeaders?.get("content-security-policy") || (isViteDev ? "" : SHARE_HTML_CSP);
  if (csp) headers.set("content-security-policy", csp);
  headers.set("permissions-policy", baseHeaders?.get("permissions-policy") || "geolocation=(self), microphone=(self), camera=(self)");
  return new Response(req.method === "HEAD" ? null : out, { status: 200, headers });
}

async function serveSharePage(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
  const ogImg = /^\/l\/og\/([^/?#]+)\.png$/.exec(url.pathname);
  if (ogImg) {
    const res = await openShareOgImage(env, ogImg[1], url.host);
    return req.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
  }
  const keyMatch = /^\/l\/([^/?#]+)$/.exec(url.pathname);
  const key = keyMatch?.[1] ?? "";
  let meta: OgMeta = {
    title: "Ardelva",
    description: "",
    url: url.origin + url.pathname,
    article: false,
  };
  if (validShareKey(key)) {
    const ogRes = await openShareOg(env, key, url.origin);
    if (ogRes.ok) {
      const data = await ogRes.json<{
        title?: string;
        description?: string;
        author?: string | null;
        image?: string;
        imageWidth?: number;
        imageHeight?: number;
      }>().catch(() => null);
      if (data?.title) {
        meta = {
          title: data.title,
          description: data.description ?? "",
          url: `${url.origin}/l/${key}`,
          image: data.image,
          imageWidth: data.imageWidth,
          imageHeight: data.imageHeight,
          author: data.author,
          article: true,
        };
      }
    }
  }
  return renderSpaWithOg(req, env, url, meta);
}

function matchSiteKind(pathname: string): SiteKind | null {
  for (const def of Object.values(SITE_DEFS)) {
    if (pathname === def.routePrefix || pathname.startsWith(def.routePrefix + "/")) return def.kind;
  }
  return null;
}

async function serveSitePage(req: Request, env: Env, url: URL, kind: SiteKind): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
  const prefix = SITE_DEFS[kind].routePrefix;
  const rest = url.pathname.slice(prefix.length).replace(/^\/+/, "");
  const parts = rest.split("/").filter(Boolean);
  if (parts[0] === "og" && parts.length >= 2) {
    const rawHandle = parts[1];
    const handle = parts.length === 2 ? rawHandle.replace(/\.png$/i, "") : rawHandle;
    const slug = parts.length >= 3 ? decodeURIComponent(parts[2].replace(/\.png$/i, "")) : undefined;
    const res = await openSiteOgImage(env, kind, decodeURIComponent(handle), slug, url.host);
    return req.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
  }
  let meta: OgMeta = {
    title: "Ardelva",
    description: "",
    url: url.origin + url.pathname,
    article: false,
  };
  if (parts.length >= 1 && parts.length <= 2) {
    const handle = decodeURIComponent(parts[0]);
    const slug = parts[1] ? decodeURIComponent(parts[1]) : undefined;
    const ogRes = await openSiteOg(env, kind, handle, slug, url.origin);
    if (ogRes.ok) {
      const data = await ogRes.json<{
        redirect?: string;
        title?: string;
        description?: string;
        author?: string | null;
        url?: string;
        image?: string;
        imageWidth?: number;
        imageHeight?: number;
        article?: boolean;
      }>().catch(() => null);
      if (data?.redirect) {
        return new Response(null, {
          status: 301,
          headers: { location: data.redirect, "cache-control": "no-cache" },
        });
      }
      if (data?.title) {
        meta = {
          title: data.title,
          description: data.description ?? "",
          url: data.url || (url.origin + url.pathname),
          image: data.image,
          imageWidth: data.imageWidth,
          imageHeight: data.imageHeight,
          author: data.author,
          article: data.article,
        };
      }
    }
  }
  return renderSpaWithOg(req, env, url, meta);
}

/// 入口：
/// - /auth/*：登录（OIDC）、iOS 兑换会话、退出
/// - /l/*：公开分享页（注入 Open Graph 元标签与动态卡片 PNG）
/// - /b/*：个人博客发布页（未来可扩展 /d/* 文档站）
/// - /api/*：校验会话后转给该用户的 Durable Object
/// - 其余路径由静态资源（网页）处理，不会进到这里
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    configureNetGuard(env);
    const url = publicURL(req, env);
    // Anonymous calendar and share reads are authorized by the owner's UserAgent.
    if (env.DEMO_SSO==="on" && (url.pathname==="/api/demo" || (url.pathname.startsWith("/auth/") &&
      !["/auth/login","/auth/callback","/auth/logout","/auth/google/callback","/auth/redeem","/auth/handoff"].includes(url.pathname)))) return new Response(null,{status:404});
    if (url.pathname === "/l" || url.pathname.startsWith("/l/")) return serveSharePage(req, env, url);
    const siteKind = matchSiteKind(url.pathname);
    if (siteKind) return serveSitePage(req, env, url, siteKind);
    const outbound = /^\/api\/outbound\/([a-f0-9]{64})\/(open|unsubscribe|events)\/([a-f0-9-]{36}|ses|smartlead)$/.exec(url.pathname);
    if (outbound) return forwardOutbound(req, env, outbound[1], outbound[2], outbound[3]);
    if (url.pathname === "/api/health") {
      const demo = env.DEMO_SSO === "on";
      // Only the release check reads the fixed Demo organization's readiness bit.
      const check = demo && env.ORG_SINGLE === "on" && env.ORG && env.DEMO_REVISION
        && req.method === "GET" && url.searchParams.get("release") === env.DEMO_REVISION;
      const status = check ? await call<{ready:boolean}>(orgStub(env, DEMO_ORG_ID), "/internal/demo-search-status", {}) : null;
      // origin：服务器认的对外地址（PUBLIC_URL）。网页拿它和地址栏比，对不上时提示改地址或改配置
      // proof：对外地址验证用（originCheck.ts），带 ?probe=<随机数> 时才有
      const proof = await probeProof(env, url.searchParams.get("probe"));
      return Response.json({ ok: true, service: "ardelva-agent", login: oidcEnabled(env) ? "oidc" : "token", ...(env.SERVER_ADMIN?.label ? {ssoLabel:env.SERVER_ADMIN.label} : {}), origin: url.origin, ...(proof ? { proof } : {}),
        ...(demo ? {demoSSO:true,revision:env.DEMO_REVISION} : {}), ...(status ? {parallelSearch:status.ready} : {}) });
    }
    // 请求头声明的大小超限：读进内存之前就拒绝
    const big = tooLarge(req, env);
    if (big) return big;
    if (req.method === "GET" && /^\/auth\/org\/(google|logto)\/callback$/.test(url.pathname)) {
      // Static callback, no interpolation of query values and no session creation.
      return new Response(`<!doctype html><meta charset="utf-8"><title>Ardelva</title>
      <p>请返回原页面查看验证结果，可以关闭此窗口。</p>
      <p>Return to the original page for the verification result. You can close this window.</p><script>
        const q = new URLSearchParams(location.search), state = q.get("state");
        history.replaceState(null,"",location.pathname);
        if (state && /^[A-Za-z0-9_-]{43}$/.test(state)) {
          const channel = new BroadcastChannel("org-auth:"+state);
          channel.postMessage({state,authorizationCode:q.get("code"),path:location.pathname});
          channel.close();
        }
        window.close();
      </script>`, {headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store",
        "referrer-policy":"no-referrer","content-security-policy":"default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'"}});
    }
    if (url.pathname === "/auth/google/callback") return googleCallback(env, url);
    // 不用登录就能调、又值得猜的接口（兑换码、跳转码、分享链接、公开站点、公开收集表单）：按来源限速
    if (req.method === "POST" && (url.pathname.startsWith("/auth/") || url.pathname === "/api/link/read" || url.pathname === "/api/site/read" || url.pathname === "/api/form/read" || url.pathname === "/api/form/submit")) {
      const limited = limitPublic(req, env, url.pathname);
      if (limited) return limited;
    }
    if (url.pathname.startsWith("/auth/")) return handleAuth(req, env, url).catch((e) => authError((e as Error).message));
    // 手动添加 CalDAV 账户时日历 App 只知道服务器地址：用户名填设置里显示的账户 ID，转到这个用户的日历
    if (url.pathname === "/.well-known/caldav") {
      let user = "";
      try { user = atob((req.headers.get("authorization") ?? "").replace(/^Basic\s+/i, "")).split(":")[0]; } catch {}
      if (!/^[0-9a-f]{64}$/.test(user))
        return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Ardelva", charset="UTF-8"' } });
      return new Response(null, { status: 301, headers: { Location: "/api/dav/" + user + "/" } });
    }
    if (!url.pathname.startsWith("/api/")) return new Response("Ardelva agent", { status: 404 });
    if (url.pathname === "/api/link/read" && req.method === "POST") {
      const bytes = await limitedBody(req, 64 * 1024);
      if (!bytes) return new Response(null, { status: 413 });
      const body = await new Response(bytes).json<Proof & { key?: string }>().catch(() => null);
      const proof: Proof = { ...(body ?? {}) };
      if (!proof.visitor) {
        const ip = (req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0] ?? "").trim();
        const ua = (req.headers.get("user-agent") ?? "").trim();
        if (ip || ua) proof.visitor = await sha256(`req:${ip}|${ua}`);
      }
      return openShare(env, body?.key, undefined, proof);
    }
    if (url.pathname === "/api/site/read" && req.method === "POST") {
      const bytes = await limitedBody(req, 32 * 1024);
      if (!bytes) return new Response(null, { status: 413 });
      const body = await new Response(bytes).json<{ kind?: unknown; handle?: unknown; slug?: unknown; visitor?: unknown }>().catch(() => null);
      if (!body || !isSiteKind(body.kind) || typeof body.handle !== "string" || !body.handle.trim()) {
        return Response.json({ error: "页面不存在或未公开" }, { status: 404 });
      }
      let visitor = typeof body.visitor === "string" && body.visitor.trim().length >= 8 ? body.visitor.trim() : undefined;
      if (!visitor) {
        const ip = (req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0] ?? "").trim();
        const ua = (req.headers.get("user-agent") ?? "").trim();
        if (ip || ua) visitor = await sha256(`req:${ip}|${ua}`);
      }
      const slug = typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : undefined;
      return openSiteRead(env, body.kind, body.handle, slug, url.origin, visitor);
    }
    if ((url.pathname === "/api/form/read" || url.pathname === "/api/form/submit") && req.method === "POST") {
      const bytes = await limitedBody(req, 256 * 1024);
      if (!bytes) return new Response(null, { status: 413 });
      const body = await new Response(bytes).json<{ key?: unknown; values?: Record<string, unknown>; requestId?: unknown }>().catch(() => null);
      const key = typeof body?.key === "string" ? body.key : "";
      if (!/^[0-9a-f]{64}\.[A-Za-z0-9_-]{43}$/.test(key)) {
        return Response.json({ error: "表单不存在或已关闭" }, { status: 404 });
      }
      const [address, token] = key.split(".");
      let doId: DurableObjectId;
      try { doId = env.USER.idFromString(address); } catch { return Response.json({ error: "表单不存在或已关闭" }, { status: 404 }); }
      const digest = await sha256(token);
      const internalPath = url.pathname === "/api/form/read" ? "/internal/form-read" : "/internal/form-submit";
      const requestId = typeof body?.requestId === "string" ? body.requestId.trim().slice(0, 128) : undefined;
      return env.USER.get(doId).fetch(`https://do${internalPath}`, {
        method: "POST",
        body: JSON.stringify({
          digest,
          ...(body?.values ? { values: body.values } : {}),
          ...(requestId ? { requestId } : {}),
        }),
      });
    }
    if (url.pathname === "/api/preview" && req.method === "GET") return previewShell();

    // 待办的日历订阅地址：/api/cal/<用户的 Durable Object ID>/<令牌>.ics（日历 App 订阅时带不了登录信息，凭令牌）
    const cal = /^\/api\/cal\/([0-9a-f]{64})\/([A-Za-z0-9_-]{16,64})\.ics$/.exec(url.pathname);
    if (cal && (req.method === "GET" || req.method === "HEAD")) {
      let stub: DurableObjectStub;
      try { stub = env.USER.get(env.USER.idFromString(cal[1])); } catch { return new Response("Not found", { status: 404 }); }
      return stub.fetch("https://do/internal/tasks-feed", { method: "POST", body: JSON.stringify({ token: cal[2] }) });
    }

    // 系统日历（CalDAV）：/api/dav/<用户的 Durable Object ID>/…（日历 App 用设备密码认证，由用户的 Durable Object 校验）
    const dav = /^\/api\/dav\/([0-9a-f]{64})\/(.*)$/.exec(url.pathname);
    if (dav) {
      let stub: DurableObjectStub;
      try { stub = env.USER.get(env.USER.idFromString(dav[1])); } catch { return new Response("Not found", { status: 404 }); }
      const headers = new Headers();
      for (const k of ["authorization", "depth", "if-match", "if-none-match", "content-type"]) {
        const v = req.headers.get(k);
        if (v) headers.set(k, v);
      }
      headers.set("x-dav-base", "/api/dav/" + dav[1] + "/");
      const body = ["GET", "HEAD", "OPTIONS", "DELETE"].includes(req.method) ? null : await limitedBody(req, 1024 * 1024);
      if (body === null && !["GET", "HEAD", "OPTIONS", "DELETE"].includes(req.method)) return new Response(null, { status: 413 });
      return stub.fetch("https://do/internal/dav/" + dav[2], { method: req.method, headers, body });
    }

    // LiveKit Webhook 回调（签名 + SHA-256 摘要校验，不走用户 Cookie）
    const rtcWebhook = /^\/api\/rtc\/webhook\/([^/]+)$/.exec(url.pathname);
    if (rtcWebhook && req.method === "POST") {
      if (!imEnabled(env)) return Response.json({ error: "团队通信未启用" }, { status: 404 });
      const orgId = decodeURIComponent(rtcWebhook[1]);
      if (!ORG_ID.test(orgId)) return Response.json({ error: "组织不存在" }, { status: 404 });
      const bytes = await limitedBody(req, 256 * 1024);
      if (!bytes) return new Response(null, { status: 413 });
      const rawBody = new TextDecoder().decode(bytes);
      const { config } = await call<{ config: ResolvedRtcConfig | null }>(orgStub(env, orgId), "/internal/rtc-config", {})
        .catch(() => ({ config: null }));
      if (!config) return Response.json({ error: "未配置音视频服务" }, { status: 404 });
      const event = await createRtcAdapter(config).verifyWebhook(rawBody, req.headers.get("authorization"));
      if (!event) return Response.json({ error: "Webhook 验签失败" }, { status: 401 });
      const colon = event.roomName.indexOf(":");
      const eventOrg = colon > 0 ? event.roomName.slice(0, colon) : "";
      const meetingId = colon > 0 ? event.roomName.slice(colon + 1) : "";
      if (eventOrg !== orgId || !meetingId) return Response.json({ error: "房间归属不匹配" }, { status: 403 });
      let channelId = "";
      if (event.roomMetadata) {
        try {
          const parsed = JSON.parse(event.roomMetadata) as { channelId?: unknown };
          if (typeof parsed.channelId === "string") channelId = parsed.channelId;
        } catch { /* 忽略非 JSON 元数据 */ }
      }
      if (!channelId) {
        try {
          const resolved = await call<{ channelId: string | null }>(
            orgHubStub(env, orgId),
            "/internal/resolve-meeting-channel",
            { meetingId },
          );
          channelId = resolved.channelId ?? "";
        } catch (e) {
          console.error("[rtc-webhook] resolve-meeting-channel failed", e);
          return Response.json({ error: "会议频道解析暂不可用" }, { status: 503 });
        }
      }
      if (channelId) {
        try {
          await call(imRoomStub(env, orgId, channelId), "/internal/rtc-webhook", {
            eventId: event.eventId ?? null,
            event: event.event,
            meetingId,
            roomSid: event.roomSid ?? null,
            participantIdentity: event.participantIdentity ?? null,
            participantSid: event.participantSid ?? null,
            createdAt: event.createdAt ?? null,
          });
        } catch (e) {
          console.error("[rtc-webhook] forward to ImRoom failed", e);
          return Response.json({ error: "会议状态同步暂不可用" }, { status: 503 });
        }
      }
      return Response.json({ ok: true });
    }

    const lang = reqLang(req);
    const exchange = url.pathname === "/api/me" && req.method === "GET" && req.headers.get("x-ardelva-browser") === "1";
    if (exchange && (!req.headers.get("authorization")?.startsWith("Bearer ") ||
        (req.headers.has("origin") && req.headers.get("origin") !== url.origin) ||
        (req.headers.has("sec-fetch-site") && req.headers.get("sec-fetch-site") !== "same-origin")))
      return Response.json({ error: trError(lang, "登录请求无效") }, { status: 403 });
    const auth = await authenticate(req, env, url);
    if ("error" in auth) return Response.json({ error: trError(lang, auth.error) }, { status: auth.status });

    if (env.SERVER_ADMIN?.blocked(auth.userId,auth.sessionId===LEGACY_SESSION))
      return Response.json({error:"无权限"},{status:403});
    // 浏览器在其他标签页切换 cookie 会话后，旧页面不能把写操作投递给新账号。
    const expected = req.headers.get("x-ardelva-user");
    const socketOwner = req.headers.get("upgrade")?.toLowerCase() === "websocket" ? url.searchParams.get("expectedUser") : null;
    if ((expected !== null && expected !== encodeURIComponent(auth.userId)) || (socketOwner !== null && socketOwner !== auth.userId)) {
      return Response.json({ error: trError(lang, "登录账号已切换") }, { status: 401 });
    }
    const headers = new Headers(req.headers);
    headers.delete("x-demo-read");
    headers.delete("x-ardelva-session-platform");
    headers.delete("x-ardelva-session-family");
    headers.delete("authorization");
    headers.delete("cookie");
    headers.set("x-user-id", auth.userId);
    headers.set("x-session-id", auth.sessionId);
    headers.set("x-session-secret", auth.secret);
    url.searchParams.delete("token");
    // 团队 IM：/api/o/<orgId>/ws（统一长连）和 /api/o/<orgId>/im/*（会话目录/消息/附件/管理）
    // 先向 UserAgent 校验会话未被撤销并取回可信 Caller 资料，再直连 OrgHub 或 ImRoom（WS 不经 UserAgent 代理）。
    const imWs = /^\/api\/o\/([^/]+)\/ws$/.exec(url.pathname);
    const imApi = /^\/api\/o\/([^/]+)\/im(?:\/(.*))?$/.exec(url.pathname);
    if (imWs || imApi) {
      if (!imEnabled(env)) return Response.json({ error: trError(lang, "团队通信未启用") }, { status: 404 });
      const orgId = decodeURIComponent((imWs ?? imApi)![1]);
      if (!ORG_ID.test(orgId)) return Response.json({ error: trError(lang, "组织不存在") }, { status: 404 });
      const verified = await call<{
        ok: boolean;
        caller: Caller;
        demoVisitor?: boolean;
        sessionPlatform?: "mobile" | "desktop" | "web";
        sessionFamilyId?: string;
      }>(
        userStub(env, auth.userId),
        "/internal/verify-session",
        { userId: auth.userId, sessionId: auth.sessionId, secret: auth.secret }
      ).catch(() => null);
      if (!verified?.ok || !verified.caller?.userId) {
        return Response.json({ error: trError(lang, "登录已失效，请重新登录") }, { status: 401 });
      }
      if (verified.demoVisitor) {
        const ensured = await call<{ id: string; joined: boolean }>(
          directoryStub(env),
          "/internal/ensure-demo-member",
          { user: verified.caller },
        ).catch(() => null);
        if (!ensured?.joined || ensured.id !== orgId) {
          return Response.json({ error: trError(lang, "组织不存在或无权访问") }, { status: 403 });
        }
      }
      const fwd = new Headers(headers);
      for (const [k, v] of Object.entries(callerHeaders(verified.caller))) fwd.set(k, v);
      fwd.set("x-ardelva-session-platform", verified.sessionPlatform ?? "mobile");
      if (verified.sessionFamilyId) fwd.set("x-ardelva-session-family", verified.sessionFamilyId);
      if (imWs) {
        return orgHubStub(env, orgId).fetch(new Request(url.toString(), { method: req.method, headers: fwd }));
      }
      const imRest = (imApi![2] ?? "").split("/").filter(Boolean).map(decodeURIComponent);
      // /api/o/:orgId/im/channels/:chId/... -> 路由到指定 ImRoom；其余（/channels 列表与创建、/admin/...）-> OrgHub
      if (imRest[0] === "channels" && imRest.length >= 2) {
        const chId = imRest[1];
        return imRoomStub(env, orgId, chId).fetch(forward(url.toString(), { method: req.method, headers: fwd, body: req.body, redirect: "manual" }));
      }
      return orgHubStub(env, orgId).fetch(forward(url.toString(), { method: req.method, headers: fwd, body: req.body, redirect: "manual" }));
    }
    // During a rolling deployment an active user object can still serve the old
    // build. Enforce the storage boundary before forwarding any private body.
    const local = env.PERSONAL_STORAGE === "local";
    if (local && /^\/api\/(notes|tables)(?:\/|$)/.test(url.pathname)) {
      return Response.json({ error: trError(lang, "请使用本机个人知识库") }, {
        status:403, headers:{"cache-control":"private, no-store"},
      });
    }
    const response = await userStub(env, auth.userId).fetch(forward(url.toString(), { method: req.method, headers, body: req.body, redirect: "manual" }));
    if ((exchange || local || env.PERSONAL_STORAGE === "sync") && url.pathname === "/api/me" && req.method === "GET" && response.ok) {
      const me = await response.json<Record<string,unknown>>();
      const out = new Headers({"cache-control":"private, no-store"});
      if (exchange) {
        const token = req.headers.get("authorization")!.slice(7).trim();
        // Only after /me has validated the credential. A fixed key stays
        // revocable by config rotation and is never a plaintext browser cookie.
        const legacy = auth.sessionId === LEGACY_SESSION;
        const value = legacy ? await fixedSession(env, token) : token;
        if (encodeURIComponent(value).length > 3800) return Response.json({error:"令牌过长"},{status:400});
        out.set("set-cookie", setCookie(url, COOKIE, value, legacy ? 43200 : 180 * 86400));
      }
      return Response.json({...me,...(local ? {personalStorage:"local"} : {})}, {headers:out});
    }
    return response;
  },
} satisfies ExportedHandler<Env>;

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
      // 只赋 host 时，省略端口的公网地址会保留反向代理的内部端口。
      url.hostname = pub.hostname;
      url.port = pub.port;
    } catch { /* 配置错误：按原地址处理 */ }
  }
  return url;
}

/// 浏览器会话的来源和对外地址对不上：多半是 PUBLIC_URL 配错（端口、http/https、用了局域网地址），
/// 在日志里写清两个地址。每个来源只写一次，最多记 20 个，跨站探测刷不满日志。
const warnedOrigins = new Set<string>();
function warnOrigin(origin: string, expected: string) {
  if (warnedOrigins.has(origin) || warnedOrigins.size >= 20) return;
  warnedOrigins.add(origin);
  console.warn(`[ardelva] 拒绝来自 ${origin.slice(0, 200)} 的浏览器写操作或实时连接：服务器的对外地址是 ${expected}。` +
    `如果这是你们自己的访问地址，把 PUBLIC_URL 改成浏览器地址栏里的地址（协议、主机名、端口都要一致）。`);
}

const userStub = (env: Env, userId: string) => env.USER.get(env.USER.idFromName(userId));

// MARK: 会话

const COOKIE = "ardelva_session";
const STATE_COOKIE = "ardelva_oidc";
const HANDOFF_COOKIE = "ardelva_handoff";
/// 会话令牌：<用户ID>~<会话ID>~<密钥>。服务端只保存密钥的哈希
const legacyTokens = new LegacyTokens();
const LEGACY_SESSION = "legacy";
export const parseToken = (t: string) => {
  const [userId, sessionId, secret] = t.split("~");
  if (!userId || !sessionId || !secret || !/^[A-Za-z0-9_.-]{1,64}$/.test(userId)) return null;
  // legacy 是 Worker 校验过 AUTH_TOKENS 固定令牌后才给的标记（Durable Object 见到它不再校验会话），令牌里不能自己带
  if (sessionId === LEGACY_SESSION) return null;
  return { userId, sessionId, secret };
};

function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      const raw = part.slice(i + 1).trim();
      try { out[part.slice(0, i).trim()] = decodeURIComponent(raw); } catch { out[part.slice(0, i).trim()] = raw; }
    }
  }
  return out;
}

const secure = (url: URL) => url.protocol === "https:";
const setCookie = (url: URL, name: string, value: string, maxAge: number, sameSite = "Lax") =>
  `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${secure(url) ? "; Secure" : ""}`;

type Auth = { userId: string; sessionId: string; secret: string } | { error: string; status: number };

function sessionBox(env: Env) {
  const key = env.MASTER_KEY || env.AUTH_TOKENS;
  return key ? new SecretBox(key, { domain: "ardelva-browser-v1", strict: true }) : null;
}

async function fixedSession(env: Env, token: string) {
  const box = sessionBox(env);
  if (!box) throw Error("登录配置不可用");
  return box.seal(JSON.stringify({token, expires: Date.now() + 43200_000}));
}

async function browserSession(env: Env, raw: string) {
  if (!raw.startsWith("g:")) return parseToken(raw);
  try {
    const data = JSON.parse(await sessionBox(env)?.open(raw) || "null");
    if (!data || !(data.expires > Date.now()) || typeof data.token !== "string") return null;
    const userId = await legacyTokens.resolve(env.AUTH_TOKENS, data.token)
      ?? await LegacyTokens.verified(env.AUTH_TOKEN_DIGESTS, data.token);
    return userId ? {userId, sessionId: LEGACY_SESSION, secret:""} : null;
  } catch { return null; }
}

async function authenticate(req: Request, env: Env, url: URL): Promise<Auth> {
  const header = req.headers.get("authorization") ?? "";
  // 查询参数里的令牌只用于 WebSocket（浏览器建 WebSocket 时加不了请求头）；其他接口放在地址里容易进日志、历史记录
  const query = (url.pathname === "/api/ws" || url.pathname === "/api/speech/stream") ? url.searchParams.get("token") ?? "" : "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : query;
  const cookie = cookies(req)[COOKIE];

  if (bearer) {
    const t = parseToken(bearer);
    if (t) return t;
    // 旧版：AUTH_TOKENS 里配置的固定令牌
    const legacy = await legacyTokens.resolve(env.AUTH_TOKENS, bearer) ?? await LegacyTokens.verified(env.AUTH_TOKEN_DIGESTS, bearer)
      ?? await demoProbe(req, env, bearer);
    if (legacy) return { userId: legacy, sessionId: LEGACY_SESSION, secret: "" };
    return { error: "未授权：令牌无效", status: 401 };
  }
  if (cookie) {
    const t = await browserSession(env, cookie);
    if (!t) return { error: "未登录", status: 401 };
    // 浏览器会话：防跨站请求。写操作必须带自定义头（跨站页面不经预检带不了），WebSocket 必须同源
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin) { warnOrigin(origin, url.origin); return { error: "跨站请求被拒绝", status: 403 }; }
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

const esc = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

/// 从 App 跳到网页前的确认页
function handoffPage(code: string, nonce: string, account: string, otherSignedIn: boolean, en: boolean): string {
  const t = en
    ? { title: "Sign in to Ardelva", body: `Sign in to this browser as <b>${esc(account)}</b>?`, other: "This browser is signed in to another account. Continuing will switch accounts.", hint: "Only continue if you opened this link from your own Ardelva app.", go: "Continue", cancel: "Cancel" }
    : { title: "登录 Ardelva", body: `在这个浏览器登录账号 <b>${esc(account)}</b>？`, other: "这个浏览器已经登录了另一个账号，继续会切换账号。", hint: "只有从你自己的 Ardelva App 打开的链接才继续。", go: "继续", cancel: "取消" };
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${t.title}</title>
<body style="font-family:system-ui;max-width:420px;margin:15vh auto;padding:0 20px;color:#1f1f1e">
<h2 style="font-weight:600">${t.title}</h2><p>${t.body}</p>${otherSignedIn ? `<p style="color:#b4541a">${t.other}</p>` : ""}
<p style="color:#5c5b57;font-size:14px">${t.hint}</p>
<form method="post" action="/auth/handoff"><input type="hidden" name="code" value="${esc(code)}"><input type="hidden" name="nonce" value="${esc(nonce)}">
<button type="submit" style="font:inherit;padding:8px 18px;border-radius:8px;border:0;background:#1f1f1e;color:#fff">${t.go}</button>
<a href="/" style="margin-left:12px;color:#5c5b57">${t.cancel}</a></form></body>`;
}

/// 走 PKCE 兑换码登录的 App：iOS、Mac 录音助手、Windows（Tauri 壳）、Android（预留）
const APP_CLIENTS = ["ios", "mac", "windows", "android"] as const;
type AppClient = typeof APP_CLIENTS[number];
const isAppClient = (c: unknown): c is AppClient => (APP_CLIENTS as readonly unknown[]).includes(c);
const DEFAULT_DEVICE_NAME: Record<AppClient, string> = { ios: "iPhone", mac: "Mac", windows: "Windows", android: "Android" };

function returnPath(origin: string, value: string): string {
  if (!value.startsWith("/") || /[\\\x00-\x1f\x7f]/.test(value)) return "/";
  try {
    const url = new URL(value, origin);
    return url.origin === origin && !url.pathname.startsWith("//") ? url.pathname + url.search + url.hash : "/";
  } catch { return "/"; }
}

interface LoginState { revision?:string; state: string; verifier: string; nonce: string; client: "web" | AppClient; returnTo: string; challenge?: string; name?: string }

async function handleAuth(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const admin=env.SERVER_ADMIN;
  const revision=admin?.revision;
  if (admin && path==="/auth/callback" && req.method==="GET" && url.searchParams.get("state")?.startsWith("verify.")) {
    return admin.callback(url,cookies(req).ardelva_verify);
  }
  // Keep the issuer, keys and login policy consistent throughout a request.
  if (admin && (path==="/auth/login" || path==="/auth/callback")) env={...env};
  // 网页 / iOS / Mac 录音助手 / Windows 发起登录（App 走 PKCE 兑换码）
  if (path === "/auth/login" && req.method === "GET") {
    if (!oidcEnabled(env)) return authError("服务端还没有配置 OIDC（OIDC_ISSUER、OIDC_CLIENT_ID、OIDC_CLIENT_SECRET）。");
    const d = await discover(env);
    const c = url.searchParams.get("client");
    const client = isAppClient(c) ? c : "web";
    const uaLogin = req.headers.get("user-agent") ?? "";
    const chMobileLogin = (req.headers.get("sec-ch-ua-mobile") ?? "").trim();
    const isMobileReq = chMobileLogin === "?1" || /iPhone|iPad|iPod|Android|Mobile|HarmonyOS|Ardelva-Android/i.test(uaLogin);
    if ((client === "mac" || client === "windows") && isMobileReq) {
      return authError("客户端平台与当前移动设备不匹配");
    }
    const ret = url.searchParams.get("return") ?? "/";
    const st: LoginState = {
      revision, state: randomToken(16), verifier: randomToken(32), nonce: randomToken(16), client,
      // 只允许站内路径，防止开放重定向
      returnTo: returnPath(url.origin, ret),
    };
    if (client !== "web") {
      const challenge = url.searchParams.get("challenge") ?? "";
      if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return authError("缺少 PKCE challenge");
      st.challenge = challenge;
      st.name = (url.searchParams.get("device") ?? DEFAULT_DEVICE_NAME[client]).slice(0, 60);
    }
    const target = new URL(d.authorization_endpoint);
    target.search = new URLSearchParams({
      client_id: env.OIDC_CLIENT_ID!, response_type: "code", redirect_uri: `${url.origin}/auth/callback`,
      scope: "openid profile email", state: st.state, nonce: st.nonce,
      code_challenge: b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(st.verifier))),
      code_challenge_method: "S256",
    }).toString();
    // 网页默认沿用 IdP 上已有的登录状态（切换账号时传 prompt=login）。App 登录一律要求重新输入：
    // 否则别人可以把带着自己 PKCE challenge 的登录链接发给你，借你浏览器里的 IdP 登录状态无声地签发兑换码
    if (url.searchParams.get("prompt") === "login" || client !== "web") target.searchParams.set("prompt", "login");
    return new Response(null, {
      status: 302,
      headers: { location: target.toString(), "set-cookie": setCookie(url, STATE_COOKIE, await sealState(env, st), 600) },
    });
  }

  // IdP 回调
  if (path === "/auth/callback" && req.method === "GET") {
    const st = await openState<LoginState>(env, cookies(req)[STATE_COOKIE]);
    if (url.searchParams.get("error")) return authError(url.searchParams.get("error_description") ?? url.searchParams.get("error")!);
    if (!st || st.revision!==revision || st.state !== url.searchParams.get("state")) return authError("登录状态已失效，请重新登录。");
    const claims = await exchangeCode(env, url.searchParams.get("code") ?? "", st.verifier, `${url.origin}/auth/callback`);
    if (claims.nonce !== st.nonce) return authError("登录校验失败（nonce）。");
    const userId = env.DEMO_SSO==="on" ? "visit-"+await sha256(claims.sub)
      : admin ? await admin.identity(claims.sub) : await userIdFor(env, claims.sub);
    if (admin && (revision!==admin.revision || !admin.allowed(userId))) return authError("当前账号未获准登录。");
    // 邮箱是否可信：IdP 确认过（email_verified），或者部署声明信任 IdP 给的邮箱（OIDC_TRUST_EMAIL=1，Azure AD 等不给这个字段）
    const email = typeof claims.email === "string" ? claims.email.trim() : "";
    const emailVerified = /^[^@\s]+@[^@\s]+$/.test(email) && (claims.email_verified === true || (claims.email_verified === undefined && env.OIDC_TRUST_EMAIL === "1"));
    const domains = (env.ALLOWED_EMAIL_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
    if (domains.length && !(emailVerified && domains.includes(email.toLowerCase().split("@")[1]))) {
      return authError(`这个部署只允许以下域名的邮箱登录：${domains.join("、")}`);
    }
    const stub = userStub(env, userId);
    const profile = { sub: claims.sub, email: email || null, name: claims.name ?? claims.username ?? null, emailVerified };
    const clear = setCookie(url, STATE_COOKIE, "", 0);

    if (st.client !== "web") {
      // 一次性兑换码交给 App（ASWebAuthenticationSession 接住 ardelva:// 回调），App 再用 PKCE verifier 兑换会话；
      // R3-P0-04 / R4-P0-03：登录发起时服务端已签名的 st.client 绑定进 auth_code，兑换阶段不可篡改平台。
      const r = await stub.fetch("https://do/internal/auth-code", {
        method: "POST", headers: { "x-user-id": userId },
        body: JSON.stringify({ challenge: st.challenge, name: st.name, platform: st.client, profile }),
      });
      if (!r.ok) return authError("无法确认登录身份，请联系管理员。");
      const { code } = await r.json<{ code: string }>();
      const headers = new Headers({ location: `ardelva://auth?code=${encodeURIComponent(code)}` });
      headers.append("set-cookie", clear);
      return new Response(null, { status: 302, headers });
    }

    const ua = req.headers.get("user-agent") ?? "";
    const chMobile = (req.headers.get("sec-ch-ua-mobile") ?? "").trim();
    const isMobileWeb = chMobile === "?1" || /iPhone|iPad|iPod|Android|Mobile|HarmonyOS|Ardelva-Android/i.test(ua);
    const r = await stub.fetch("https://do/internal/session", {
      method: "POST", headers: { "x-user-id": userId },
      body: JSON.stringify({ platform: isMobileWeb ? "web_mobile" : "web", name: browserName(ua), profile }),
    });
    if (!r.ok) return authError("无法确认登录身份，请联系管理员。");
    const { token } = await r.json<{ token: string }>();
    const headers = new Headers({ location: returnPath(url.origin, st.returnTo) });
    headers.append("set-cookie", clear);
    headers.append("set-cookie", setCookie(url, COOKIE, token, 180 * 86400));
    return new Response(null, { status: 302, headers });
  }

  // App（iOS / Mac / Windows / Android）：用兑换码 + PKCE verifier 换会话令牌
  if (path === "/auth/redeem" && req.method === "POST") {
    type Redeem = { code?: string; verifier?: string; name?: string; platform?: string };
    const b = await req.json<Redeem>().catch(() => ({} as Redeem));
    const t = parseToken(b.code ?? "");
    if (!t || !b.verifier || env.SERVER_ADMIN?.blocked(t.userId,false)) return Response.json({ error: "兑换码无效" }, { status: 400 });
    if (b.platform !== undefined && !isAppClient(b.platform)) {
      return Response.json({ error: "不支持的设备平台" }, { status: 400 });
    }
    const r = await userStub(env, t.userId).fetch("https://do/internal/redeem", {
      method: "POST", headers: { "x-user-id": t.userId },
      body: JSON.stringify({
        codeId: t.sessionId,
        secret: t.secret,
        challenge: await sha256(b.verifier).then((x) => x),
        name: b.name,
        ...(b.platform ? { platform: b.platform } : {}),
      }),
    });
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json; charset=utf-8" } });
  }

  // 从 App 跳到网页：一次性跳转码换成网页会话（cookie），再转到要打开的页面。
  // 浏览器里已经登录同一个账号时直接跳转；否则先显示确认页（写明要登录哪个账号），用户点继续才登录，
  // 防止别人把自己账号的跳转链接发过来，让你的浏览器在不知情时登进他的账号（登录 CSRF）。
  // 确认表单带一次性的 SameSite=Strict cookie，跨站页面自动提交的表单带不上
  if (path === "/auth/handoff" && (req.method === "GET" || req.method === "POST")) {
    const form = req.method === "POST" ? await req.formData().catch(() => null) : null;
    const code = req.method === "POST" ? String(form?.get("code") ?? "") : url.searchParams.get("code") ?? "";
    const t = parseToken(code);
    if (!t || env.SERVER_ADMIN?.blocked(t.userId,false) || (env.DEMO_SSO === "on" && !isDemoVisitor(env, t.userId))) return authError("链接无效");
    const cur = parseToken(cookies(req)[COOKIE] ?? "");
    const same = !!cur && cur.userId === t.userId;
    const en = /^en\b/i.test(req.headers.get("accept-language") ?? "");
    if (!same && req.method === "GET") {
      const r = await userStub(env, t.userId).fetch("https://do/internal/handoff-peek", {
        method: "POST", headers: { "x-user-id": t.userId }, body: JSON.stringify({ codeId: t.sessionId, secret: t.secret }),
      });
      const j = await r.json<{ account?: string; error?: string }>().catch(() => ({ error: "登录失败" } as { account?: string; error?: string }));
      if (!r.ok || !j.account) return authError(j.error ?? "登录失败");
      const nonce = randomToken(16);
      return new Response(handoffPage(code, nonce, j.account, !!cur, en), {
        headers: {
          "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
          "x-frame-options": "DENY",
          "set-cookie": `${HANDOFF_COOKIE}=${nonce}; Path=/auth/handoff; HttpOnly; SameSite=Strict; Max-Age=120${secure(url) ? "; Secure" : ""}`,
        },
      });
    }
    if (req.method === "POST") {
      const nonce = cookies(req)[HANDOFF_COOKIE];
      if (!nonce || nonce !== String(form?.get("nonce") ?? "")) return authError("确认已过期，请回到 App 重新打开");
    }
    const r = await userStub(env, t.userId).fetch("https://do/internal/handoff", {
      method: "POST", headers: { "x-user-id": t.userId },
      body: JSON.stringify({
        codeId: t.sessionId, secret: t.secret, browser: browserName(req.headers.get("user-agent") ?? ""),
        // 浏览器里已经登录了同一个账号：沿用那个会话
        current: same ? { sessionId: cur!.sessionId, secret: cur!.secret } : null,
      }),
    });
    const j = await r.json<{ path?: string; token?: string; error?: string }>().catch(() => ({ error: "登录失败" } as { error: string; path?: string; token?: string }));
    if (!r.ok || !j.path) return authError(j.error ?? "登录失败");
    // POST 之后用 303 转成 GET
    const headers = new Headers({ location: j.path, "cache-control": "no-store", "referrer-policy": "no-referrer" });
    if (j.token) headers.append("set-cookie", setCookie(url, COOKIE, j.token, 180 * 86400));
    if (req.method === "POST") headers.append("set-cookie", `${HANDOFF_COOKIE}=; Path=/auth/handoff; HttpOnly; SameSite=Strict; Max-Age=0${secure(url) ? "; Secure" : ""}`);
    return new Response(null, { status: req.method === "POST" ? 303 : 302, headers });
  }

  // 退出：吊销当前会话
  if (path === "/auth/logout" && req.method === "POST") {
    const lang = reqLang(req);
    const raw = cookies(req)[COOKIE] ?? (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    if (cookies(req)[COOKIE]) {
      if (req.headers.get("x-ardelva") !== "1") return Response.json({ error: trError(lang, "缺少请求头 x-ardelva") }, { status: 403 });
      const origin = req.headers.get("origin");
      if (origin && origin !== url.origin) return Response.json({ error: trError(lang, "跨站请求被拒绝") }, { status: 403 });
    }
    const t = await browserSession(env, raw);
    if (t) {
      const expected = req.headers.get("x-ardelva-user");
      if (expected !== null && expected !== encodeURIComponent(t.userId)) return new Response(null, { status: 401 });
      if (t.sessionId !== LEGACY_SESSION) await userStub(env, t.userId).fetch("https://do/internal/logout", {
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
