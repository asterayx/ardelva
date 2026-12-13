// Exercise the actual built Worker locally. No DNS, production credentials or model calls.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

test("两个云端入口共用账号数据，OIDC 回调和 Cookie 各自同源", async () => {
  const root = resolve("dist/ardelva_agent");
  const cfg = JSON.parse(readFileSync(join(root, "wrangler.json")));
  const main = join(root, cfg.main);
  const chunks = readdirSync(root, { recursive: true }).filter(f => f.endsWith(".js") && f !== cfg.main);
  const issuer = "https://login.example.test/oidc";
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: cfg.name, compatibilityDate: cfg.compatibility_date, compatibilityFlags: cfg.compatibility_flags,
    modulesRoot: root, modules: [main, ...chunks.map(f => join(root, f))].map(path => ({ type: "ESModule", path })),
    host: "127.0.0.1", cf: false,
    bindings: { ...cfg.vars, OIDC_ISSUER: issuer, OIDC_CLIENT_SECRET: "test", MASTER_KEY: "test",
      AUTH_TOKENS: JSON.stringify({ test: "alice" }) },
    durableObjects: Object.fromEntries(cfg.durable_objects.bindings.filter(b => b.name !== "SANDBOX")
      .map(b => [b.name, { className: b.class_name, useSQLite: true }])),
    r2Buckets: ["FILES"],
    outboundService(req) {
      if (req.url !== issuer + "/.well-known/openid-configuration") return new Response(null, { status: 403 });
      return Response.json({ issuer, authorization_endpoint: issuer + "/authorize" });
    },
  }));
  try {
    let provider;
    for (const { pattern } of cfg.routes) {
      const origin = "https://" + pattern;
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
      const services = [...config.providers, ...config.services.filter(s => s.baseURL)];
      assert.equal(services.length, 4);
      for (const s of services) assert.equal(s.baseURL, "https://tg.ardelva.ai/v1");
      assert.equal(config.mcpServers.filter(s => s.defaultSearch).length, 2);
      const other = cfg.routes.find(r => r.pattern !== pattern);
      const blocked = await mf.dispatchFetch(origin + "/api/conversations", {
        method: "POST", headers: { cookie: "ardelva_session=alice~device~secret",
          origin: "https://" + other.pattern, "x-ardelva": "1" },
      });
      assert.equal(blocked.status, 403);
    }
  } finally {
    await mf.dispose();
  }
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
