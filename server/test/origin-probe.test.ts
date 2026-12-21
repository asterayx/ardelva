import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { probeProof } from "../src/originCheck";
// @ts-expect-error 私有化部署脚本是 .mjs，没有类型
import { probeOrigin } from "../selfhost/origin-probe.mjs";

/// 一个假的 Ardelva：/api/health?probe= 按自己的密钥返回 proof；redirect 时跳转
function serve(key: string | null, opts: { redirect?: string; foreign?: boolean } = {}) {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (opts.redirect) { res.writeHead(301, { location: opts.redirect }).end(); return; }
    if (opts.foreign) { res.writeHead(200, { "content-type": "text/html" }).end("<html></html>"); return; }
    const proof = key ? await probeProof({ MASTER_KEY: key }, u.searchParams.get("probe")) : null;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, service: "ardelva-agent", origin: "https://agent.example.com", ...(proof ? { proof } : {}) }));
  });
  return new Promise<{ url: string; close: () => void }>((ok) => server.listen(0, "127.0.0.1", () =>
    ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() })));
}

test("启动脚本的对外地址验证：同一台、另一台、不是 Ardelva、跳转、访问不到", async () => {
  const local = await serve("k1"), same = await serve("k1"), other = await serve("k2");
  const foreign = await serve(null, { foreign: true }), redirect = await serve(null, { redirect: "https://www.example.com/" }), nokey = await serve(null);
  try {
    assert.equal((await probeOrigin(local.url, same.url)).result, "ok");
    const o = await probeOrigin(local.url, other.url);
    assert.equal(o.result, "other");
    assert.match(o.message, /另一台 Ardelva/);
    assert.equal((await probeOrigin(local.url, foreign.url)).result, "foreign");
    const r = await probeOrigin(local.url, redirect.url);
    assert.equal(r.result, "redirect");
    assert.match(r.message, /https:\/\/www\.example\.com\//);
    assert.equal((await probeOrigin(nokey.url, nokey.url)).result, "unknown");
    const down = await probeOrigin(local.url, "http://127.0.0.1:1");
    assert.equal(down.result, "unreachable");
    assert.match(down.message, /不一定是配错/);
    assert.equal((await probeOrigin(local.url, "nope")).result, "unreachable");
  } finally {
    for (const s of [local, same, other, foreign, redirect, nokey]) s.close();
  }
});
