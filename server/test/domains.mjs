// Exercise the actual built Worker locally. No DNS, production credentials or model calls.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

async function cloudWorker(t, { googleToken, publicURL } = {}) {
  const root = resolve("dist/ardelva_agent");
  const cfg = JSON.parse(readFileSync(join(root, "wrangler.json")));
  const main = join(root, cfg.main);
  const chunks = readdirSync(root, { recursive: true }).filter(f => /\.(?:m?js|wasm)$/.test(f) && f !== cfg.main);
  const issuer = "https://login.example.test/oidc";
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: cfg.name, compatibilityDate: cfg.compatibility_date, compatibilityFlags: cfg.compatibility_flags,
    modulesRoot: root, modules: [main, ...chunks.map(f => join(root, f))].map(path => ({ type: path.endsWith(".wasm") ? "CompiledWasm" : "ESModule", path })),
    host: "127.0.0.1", cf: false,
    bindings: { ...cfg.vars, OIDC_ISSUER: issuer, OIDC_CLIENT_SECRET: "test", MASTER_KEY: "test",
      ...(publicURL && { PUBLIC_URL: publicURL }),
      GOOGLE_CLIENT_ID: "mock-google", GOOGLE_CLIENT_SECRET: "test",
      AUTH_TOKENS: JSON.stringify({ test: "alice" }) },
    durableObjects: Object.fromEntries(cfg.durable_objects.bindings.filter(b => b.name !== "SANDBOX")
      .map(b => [b.name, { className: b.class_name, useSQLite: true }])),
    r2Buckets: ["FILES"],
    outboundService(req) {
      if (googleToken && req.url === "https://oauth2.googleapis.com/token") return googleToken(req);
      if (googleToken && req.method === "GET") {
        if (req.url.startsWith("https://gmail.googleapis.com/gmail/v1/")) return Response.json({ messages: [] });
        if (req.url.startsWith("https://www.googleapis.com/calendar/v3/")) return Response.json({ items: [] });
      }
      if (req.url !== issuer + "/.well-known/openid-configuration") return new Response(null, { status: 403 });
      return Response.json({ issuer, authorization_endpoint: issuer + "/authorize" });
    },
  }));
  t.after(() => mf.dispose());
  return { mf, origins: cfg.routes.map(r => "https://" + r.pattern) };
}

test("两个云端入口共用账号数据，OIDC 回调和 Cookie 各自同源", async (t) => {
  const { mf, origins } = await cloudWorker(t);
  let provider;
  for (const origin of origins) {
    const login = await mf.dispatchFetch(origin + "/auth/login", { redirect: "manual" });
    assert.equal(login.status, 302);
    const target = new URL(login.headers.get("location"));
    assert.equal(target.searchParams.get("redirect_uri"), origin + "/auth/callback");
    assert.match(login.headers.get("set-cookie"), /HttpOnly; SameSite=Lax;.*Secure/);
    assert.doesNotMatch(login.headers.get("set-cookie"), /domain=/i);
    const res = await mf.dispatchFetch(origin + "/api/config", { headers: { authorization: "Bearer test" } });
    assert.equal(res.status, 200);
    const { config } = await res.json();
    assert.ok(config.providers[0].id);
    if (provider) assert.equal(config.providers[0].id, provider);
    provider = config.providers[0].id;
    assert.equal(config.providers.length, 1);
    assert.equal(config.providers[0].baseURL, "https://tg.ardelva.ai/v1");
    const endpoints = config.services.filter(s => s.baseURL);
    assert.deepEqual(endpoints.map(s => s.kind).sort(),
      ["jinaReader", "openaiEmbedding", "openaiTranscription", "rerankAPI"]);
    for (const s of endpoints) {
      assert.equal(s.baseURL, s.kind === "jinaReader" ? "https://r.jina.ai" : "https://tg.ardelva.ai/v1");
    }
    assert.deepEqual(config.services.filter(s => ["parallelExtract", "jinaReader"].includes(s.kind)).map(s => s.kind),
      ["parallelExtract", "jinaReader"]);
    assert.deepEqual(config.mcpServers.filter(s => s.defaultSearch).map(s => new URL(s.url).hostname),
      ["search.parallel.ai", "mcp.exa.ai"]);
    const other = origins.find(o => o !== origin);
    const blocked = await mf.dispatchFetch(origin + "/api/conversations", {
      method: "POST", headers: { cookie: "ardelva_session=alice~device~secret",
        origin: other, "x-ardelva": "1" },
    });
    assert.equal(blocked.status, 403);
  }
});

for (const publicURL of ["https://private.example.test", "https://private.example.test:8443"]) {
  test("反向代理后的登录回调使用完整外部地址 " + publicURL, async (t) => {
    const { mf } = await cloudWorker(t, { publicURL });
    const login = await mf.dispatchFetch("http://127.0.0.1:19474/auth/login", { redirect: "manual" });
    assert.equal(login.status, 302);
    const target = new URL(login.headers.get("location"));
    assert.equal(target.searchParams.get("redirect_uri"), publicURL + "/auth/callback");
    assert.match(login.headers.get("set-cookie"), /; Secure/);
  });
}

test("新旧入口同时连接 Google 日历与邮件，按各自的来源换取授权并返回原设置页", async (t) => {
  const exchanges = [];
  const googleToken = async req => {
    const body = new URLSearchParams(await req.text());
    if (body.get("grant_type") === "refresh_token")
      return Response.json({ access_token: "test", expires_in: 3600 });
    exchanges.push([body.get("code"), body.get("redirect_uri")]);
    const claims = Buffer.from(JSON.stringify({ email: "alice@example.test" })).toString("base64url");
    return Response.json({ id_token: "mock." + claims + ".mock", refresh_token: "test" });
  };
  const { mf, origins } = await cloudWorker(t, { googleToken });
  const pending = [];
  for (const origin of origins) {
    for (const section of ["calendar", "mail"]) {
      const start = await mf.dispatchFetch(origin + "/api/" + section + "/google", {
        method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" }, body: "{}",
      });
      assert.equal(start.status, 200);
      const target = new URL((await start.json()).url);
      assert.equal(target.origin, "https://accounts.google.com");
      const redirect = origin + "/auth/google/callback";
      assert.equal(target.searchParams.get("redirect_uri"), redirect);
      const code = "mock-" + pending.length;
      const query = new URLSearchParams({ state: target.searchParams.get("state"), code });
      pending.push({ origin, section, redirect, code, url: redirect + "?" + query });
    }
  }
  // A user can finish the last tab first. Each callback must still refer to the correct tab.
  for (const { origin, section, redirect, code, url } of pending.reverse()) {
    const response = await mf.dispatchFetch(url, { redirect: "manual" });
    assert.equal(response.status, 302);
    assert.deepEqual(exchanges.at(-1), [code, redirect]);
    const back = new URL(response.headers.get("location"));
    assert.equal(back.origin + back.pathname, origin + "/settings");
    assert.equal(back.hash, "#" + section);
    assert.equal(back.searchParams.get("google"), "ok");
    assert.equal((await mf.dispatchFetch(url, { redirect: "manual" })).status, 400);
  }
  assert.equal(exchanges.length, pending.length);
});

test("线上检查拒绝跳转、缺失的模型、错误的回调及跨子域 Cookie", async () => {
  const { checkDomains } = await import("../scripts/check-domains.mjs");
  const mock = (bad = "") => async (url, options) => {
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers, undefined);
    const { origin, pathname } = new URL(url);
    if (pathname === "/v1/models") {
      if (bad === "redirect") return Response.redirect("https://example.test/");
      const ids = ["inkling-2-small", "Qwen3-Embedding-8B", "Qwen3-Reranker-4B", "Qwen3-ASR-1.7B"];
      if (bad === "models") ids.pop();
      return Response.json({ data: ids.map(id => ({ id })) });
    }
    if (pathname === "/api/health") return Response.json({ ok: true, service: "ardelva-agent", login: "oidc" });
    const target = new URL("https://auth.asteraix.com/oidc/auth");
    target.searchParams.set("redirect_uri", (bad === "callback" ? "https://example.test" : origin) + "/auth/callback");
    return new Response(null, { status: 302, headers: { location: target.href,
      "set-cookie": "state=test; Secure" + (bad === "cookie" ? "; Domain=ardelva.com" : "") } });
  };
  await checkDomains(false, mock());
  for (const bad of ["redirect", "models", "callback", "cookie"]) await assert.rejects(checkDomains(false, mock(bad)));
});
