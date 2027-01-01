import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPublicHost, assertPublicResolvedHost, assertPublicURL, configureNetGuard, privateHostReason, safeFetch, sameSite } from "../src/netguard";
// @ts-expect-error mjs helper without d.ts
import { startDnsGuard } from "../selfhost/dns-guard.mjs";

test("内网和本机地址被挡住", () => {
  configureNetGuard({}, null);
  for (const h of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "[::1]", "::", "[fd00::1]", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::",
    "localhost", "foo.localhost", "printer.local", "metadata.google.internal", "searxng", "ollama", "localhost."]) {
    assert.ok(privateHostReason(h), h);
  }
  for (const h of ["example.com", "8.8.8.8", "1.1.1.1", "[2606:4700::1111]", "api.openai.com", "172.32.0.1"]) {
    assert.equal(privateHostReason(h), null, h);
  }
  // URL 解析会把十进制 / 十六进制写法规范成点分十进制
  assert.throws(() => assertPublicURL("http://2130706433/"));
  assert.throws(() => assertPublicURL("http://0x7f.1/"));
  assert.throws(() => assertPublicURL("http://127.1:8788/cdn-cgi/"));
  assert.throws(() => assertPublicURL("file:///etc/passwd"));
  assert.ok(assertPublicURL("https://example.com/a"));
});

test("非标准 IP 字面量（八进制、混合十六进制、Zone ID、SIIT、Teredo）在 URL 与主机名检查中均被拦截", () => {
  configureNetGuard({}, null);
  for (const h of [
    "012.0.0.1", "0177.0.0.1", "127.0.0.0x1", "0x7f.0.0.1", "127.1", "2130706433", "019.0.0.1",
    "::1%lo", "[::1%25lo]", "::ffff:127.0.0.1%lo", "[::ffff:127.0.0.1%25eth0]",
    "::ffff:0:127.0.0.1", "64:ff9b:1::1", "2001:0:4136:e378:8000:63bf:80ff:fffe",
  ]) {
    assert.ok(privateHostReason(h), `privateHostReason should block ${h}`);
    assert.throws(() => assertPublicHost(h), `assertPublicHost should block ${h}`);
  }
  // Teredo 嵌入公网 IPv4（~8.8.8.8 = f7f7:f7f7）不误拦
  assert.equal(privateHostReason("2001:0:4136:e378:8000:63bf:f7f7:f7f7"), null);
});

test("本地调试接口 /cdn-cgi/local 与 /cdn-cgi/mf 始终拦截，MF-* 请求头自动剥离", async () => {
  configureNetGuard({ ALLOW_PRIVATE_HOSTS: "*" }, null);
  try {
    assert.throws(() => assertPublicURL("http://127.0.0.1:8788/cdn-cgi/local/explorer/api/r2/buckets"), /本地调试接口/);
    assert.throws(() => assertPublicURL("http://127.0.0.1:8788/%63dn-cgi//mf/reload"), /本地调试接口/);
    const orig = globalThis.fetch;
    let seenHeaders: Headers | null = null;
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      seenHeaders = new Headers(init.headers);
      return new Response("ok");
    }) as typeof fetch;
    try {
      await safeFetch("https://example.com/api", { headers: { "MF-Route-Override": "internal", "X-Normal": "1" } });
      assert.equal(seenHeaders!.get("mf-route-override"), null);
      assert.equal(seenHeaders!.get("x-normal"), "1");
    } finally {
      globalThis.fetch = orig;
    }
  } finally {
    configureNetGuard({}, null);
  }
});

test("私有化部署 DNS 解析护栏拦截 127.0.0.1.nip.io 与重定向 DNS 重绑定，尊重 ALLOW_PRIVATE_HOSTS 网段", async () => {
  const table: Record<string, string[]> = {
    "127.0.0.1.nip.io": ["127.0.0.1"],
    "rebind.attacker.example": ["93.184.216.34", "169.254.169.254"],
    "corp-api.example.com": ["10.20.30.40"],
    "public.example.com": ["93.184.216.34"],
  };
  const guard = await startDnsGuard(async (host: string) => {
    const ips = table[host];
    if (!ips) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return ips.map((address) => ({ address }));
  });
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: string, init?: RequestInit) => {
    if (u.startsWith(guard.url)) return orig(u, init);
    if (u === "https://public.example.com/go") {
      return new Response(null, { status: 302, headers: { location: "https://rebind.attacker.example/secret" } });
    }
    if (u === "https://public.example.com/ok" || u === "https://corp-api.example.com/v1") {
      return new Response("ok");
    }
    throw new Error("unexpected outbound fetch to " + u);
  }) as typeof fetch;
  try {
    configureNetGuard({ SELFHOST_DNS_GUARD: guard.url }, null);
    await assert.rejects(assertPublicResolvedHost("127.0.0.1.nip.io"), /127\.0\.0\.1/);
    await assert.rejects(safeFetch("http://127.0.0.1.nip.io:8788/api/me"), /127\.0\.0\.1/);
    await assert.rejects(safeFetch("https://public.example.com/go"), /169\.254\.169\.254/);
    await assert.rejects(safeFetch("https://corp-api.example.com/v1"), /10\.20\.30\.40/);
    await assert.rejects(safeFetch("https://nxdomain.example.com/"), /无法解析/);
    assert.equal(await (await safeFetch("https://public.example.com/ok")).text(), "ok");

    configureNetGuard({ ALLOW_PRIVATE_HOSTS: "10.0.0.0/8", SELFHOST_DNS_GUARD: guard.url }, null);
    assert.equal(await (await safeFetch("https://corp-api.example.com/v1")).text(), "ok");
    await assert.rejects(safeFetch("http://127.0.0.1.nip.io:8788/api/me"), /127\.0\.0\.1/);
  } finally {
    globalThis.fetch = orig;
    configureNetGuard({}, null);
    await guard.close();
  }
});

test("ALLOW_PRIVATE_HOSTS 放行", () => {
  configureNetGuard({ ALLOW_PRIVATE_HOSTS: "ollama, 10.0.0.0/8 *.corp.example.com,[::1]" }, null);
  assert.equal(privateHostReason("ollama"), null);
  assert.equal(privateHostReason("10.9.8.7"), null);
  assert.equal(privateHostReason("mcp.corp.example.com"), null);
  assert.equal(privateHostReason("[::1]"), null);
  assert.ok(privateHostReason("127.0.0.1"));
  assert.ok(privateHostReason("192.168.0.1"));
  configureNetGuard({ ALLOW_PRIVATE_HOSTS: "*" }, null);
  assert.equal(privateHostReason("127.0.0.1"), null);
  configureNetGuard({}, null);
});

test("同站判断", () => {
  assert.ok(sameSite("caldav.icloud.com", "p52-caldav.icloud.com"));
  assert.ok(!sameSite("a.example.com", "evil.com"));
  assert.ok(!sameSite("a.example.co.uk", "b.other.co.uk"));
  assert.ok(sameSite("a.example.co.uk", "b.example.co.uk"));
});

test("重定向每一跳都检查；跨站去掉 Authorization", async () => {
  configureNetGuard({}, null);
  const orig = globalThis.fetch;
  const seen: { url: string; auth: string | null; method: string }[] = [];
  globalThis.fetch = (async (u: string, i: RequestInit) => {
    const h = new Headers(i.headers);
    seen.push({ url: u, auth: h.get("authorization"), method: String(i.method) });
    if (u === "https://a.example.com/start") return new Response(null, { status: 302, headers: { location: "https://b.example.com/next" } });
    if (u === "https://b.example.com/next") return new Response(null, { status: 307, headers: { location: "https://other.org/x" } });
    if (u === "https://other.org/x") return new Response("ok");
    if (u === "https://evil.org/") return new Response(null, { status: 301, headers: { location: "http://169.254.169.254/latest" } });
    throw new Error("unexpected " + u);
  }) as typeof fetch;
  try {
    const r = await safeFetch("https://a.example.com/start", { method: "POST", body: "x", headers: { authorization: "Bearer k" } });
    assert.equal(await r.text(), "ok");
    assert.deepEqual(seen.map((s) => [s.url, s.auth, s.method]), [
      ["https://a.example.com/start", "Bearer k", "POST"],
      ["https://b.example.com/next", "Bearer k", "GET"],
      ["https://other.org/x", null, "GET"],
    ]);
    await assert.rejects(safeFetch("https://evil.org/"), /169\.254/);
    await assert.rejects(safeFetch("http://localhost:8788/cdn-cgi/x"), /localhost/);
  } finally {
    globalThis.fetch = orig;
  }
});

// workerd（兼容日期早于 2026-12-22、且没开 fetch_redirect_error 时，以及本地开发用的旧版）不接受 redirect: "error"，
// 会直接抛 TypeError；Node 里的测试测不出来。服务器代码一律用 redirect: "manual" 再检查状态码。
test("服务器代码不用 redirect: \"error\"", async () => {
  const { readFileSync, readdirSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const src = new URL("../src", import.meta.url).pathname;
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
  const bad = walk(src).filter((p) => /redirect:\s*["']error["']/.test(readFileSync(p, "utf8")));
  assert.deepEqual(bad.map((p) => p.slice(src.length + 1)), []);
});

test("DNS 守卫返回跳转时按失败处理，不跟随", async () => {
  const http = await import("node:http");
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    res.writeHead(302, { location: "/elsewhere" }).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  try {
    configureNetGuard({ SELFHOST_DNS_GUARD: `http://127.0.0.1:${port}/token` }, null);
    await assert.rejects(assertPublicResolvedHost("api.example.com"), /HTTP 302/);
    assert.equal(hits, 1);
  } finally {
    configureNetGuard({}, null);
    srv.close();
  }
});
