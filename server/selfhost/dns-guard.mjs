// 私有化部署的本机 DNS 安全解析服务（仅供同机 Worker 内部通过一次性随机令牌调用）：
// 使用宿主机操作系统的 getaddrinfo 解析所有 IPv4 / IPv6 地址，交给 Worker 的 netguard.ts
// 拦截 127.0.0.1.nip.io、169.254.169.254 映射域名或 DNS 重绑定等 SSRF 绕过（同时覆盖 wrangler 和 miniflare 两种运行模式）。
import http from "node:http";
import { lookup as osLookup } from "node:dns/promises";
import { randomBytes } from "node:crypto";

export async function startDnsGuard(lookupFn = (host) => osLookup(host, { all: true, verbatim: true })) {
  const token = randomBytes(24).toString("hex");
  const expectedPath = `/${token}`;
  const srv = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method !== "GET" || u.pathname !== expectedPath) {
        res.writeHead(404).end();
        return;
      }
      const host = (u.searchParams.get("host") || "").trim();
      if (!host || host.length > 255) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, addresses: [] }));
        return;
      }
      const records = await Promise.race([
        lookupFn(host),
        new Promise((_, reject) => setTimeout(() => reject(new Error("dns lookup timeout")), 4500)),
      ]);
      const addresses = [...new Set((Array.isArray(records) ? records : [records]).map((r) => (typeof r === "string" ? r : r?.address)).filter(Boolean))];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, addresses }));
    } catch (e) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, addresses: [], error: e?.code || String(e) }));
    }
  });
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}${expectedPath}`,
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}
