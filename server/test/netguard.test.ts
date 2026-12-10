import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPublicURL, configureNetGuard, privateHostReason, safeFetch, sameSite } from "../src/netguard";

test("内网和本机地址被挡住", () => {
  configureNetGuard({});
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

test("ALLOW_PRIVATE_HOSTS 放行", () => {
  configureNetGuard({ ALLOW_PRIVATE_HOSTS: "ollama, 10.0.0.0/8 *.corp.example.com,[::1]" });
  assert.equal(privateHostReason("ollama"), null);
  assert.equal(privateHostReason("10.9.8.7"), null);
  assert.equal(privateHostReason("mcp.corp.example.com"), null);
  assert.equal(privateHostReason("[::1]"), null);
  assert.ok(privateHostReason("127.0.0.1"));
  assert.ok(privateHostReason("192.168.0.1"));
  configureNetGuard({ ALLOW_PRIVATE_HOSTS: "*" });
  assert.equal(privateHostReason("127.0.0.1"), null);
  configureNetGuard({});
});

test("同站判断", () => {
  assert.ok(sameSite("caldav.icloud.com", "p52-caldav.icloud.com"));
  assert.ok(!sameSite("a.example.com", "evil.com"));
  assert.ok(!sameSite("a.example.co.uk", "b.other.co.uk"));
  assert.ok(sameSite("a.example.co.uk", "b.example.co.uk"));
});

test("重定向每一跳都检查；跨站去掉 Authorization", async () => {
  configureNetGuard({});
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
