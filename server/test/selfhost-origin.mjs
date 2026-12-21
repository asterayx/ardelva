// 私有化部署放在反向代理或 Cloudflare Tunnel 后面时，浏览器会话的同源检查：
// 请求的 Host 是公网域名（和 PUBLIC_URL 一样），Origin 是 https://<域名>。
// wrangler 的开发代理曾把 Origin 改写成 http://<域名>，结果网页的写操作和 WebSocket 全部 403。
// 用法：npm run build && SANDBOX=off npm run selfhost:prepare && node test/selfhost-origin.mjs
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./embed/host.mjs";

const PORT = 18970;
const PUBLIC = "https://agent.example.test";
const HOST = new URL(PUBLIC).host;
const TOKEN = "selfhost-origin-token";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const root = fileURLToPath(new URL("..", import.meta.url));

/// Node 的 fetch 不让改 Host，用 http.request。upgrade 为真时发 WebSocket 握手，返回状态码
function send({ method = "GET", path, headers = {}, body, upgrade = false }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, method, path, headers: {
      host: HOST, ...headers,
      ...(upgrade ? { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } : {}),
    } });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, headers: res.headers, text: "" }); });
    req.on("response", (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

for (const runtime of ["wrangler", "miniflare"]) {
  const dir = mkdtempSync(join(tmpdir(), "ardelva-origin-"));
  writeFileSync(join(dir, "ardelva.env"),
    `MASTER_KEY=${Buffer.alloc(32, 7).toString("base64")}\nPUBLIC_URL=${PUBLIC}\nAUTH_TOKENS={"${TOKEN}":"owner"}\nPERSONAL_STORAGE=sync\nDEFAULT_SEARCH_MCP=off\n`,
    { mode: 0o600 });
  let out = "";
  const proc = spawn(process.execPath, [join(root, "selfhost/server.mjs")], {
    cwd: root,
    env: { ...process.env, DATA_DIR: dir, ENV_FILE: join(dir, "ardelva.env"), PORT: String(PORT), INTERNAL_PORT: String(PORT + 1),
      HOST: "127.0.0.1", SANDBOX: "off", SELFHOST_RUNTIME: runtime, WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (c) => (out = (out + c).slice(-3000)));
  try {
    let up = false;
    for (let i = 0; i < 150 && !up && proc.exitCode === null; i++) {
      await wait(300);
      up = await send({ path: "/api/health" }).then((r) => r.status === 200, () => false);
    }
    assert.ok(up, `${runtime} 没有启动：${out}`);

    // 令牌换浏览器会话（同源 fetch 带 Origin 时也要通过）
    const exchange = await send({ path: "/api/me", headers: { authorization: "Bearer " + TOKEN, "x-ardelva-browser": "1", origin: PUBLIC } });
    assert.equal(exchange.status, 200, `${runtime} 换会话：${exchange.text}`);
    const cookie = [].concat(exchange.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith("ardelva_session="));
    assert.ok(cookie, `${runtime} 没有发会话 Cookie`);

    const write = (origin, extra = { "x-ardelva": "1" }, path = "probe.md") => send({
      method: "PUT", path: "/api/notes/file",
      headers: { cookie, origin, "content-type": "application/json", ...extra },
      body: JSON.stringify({ baseRev: 0, path, content: "# probe" }),
    });
    const socket = (origin) => send({ path: "/api/ws?client=web&expectedUser=owner", headers: { cookie, origin }, upgrade: true });

    assert.equal((await write(PUBLIC)).status, 200, `${runtime} 同源写操作`);
    assert.equal((await socket(PUBLIC)).status, 101, `${runtime} 同源 WebSocket`);
    // 同源检查仍然有效
    assert.equal((await write("https://evil.example", undefined, "a.md")).status, 403, `${runtime} 跨站写操作`);
    assert.equal((await write("http://" + HOST, undefined, "b.md")).status, 403, `${runtime} http 来源的写操作`);
    assert.equal((await write(PUBLIC, {}, "c.md")).status, 403, `${runtime} 缺少 x-ardelva 的写操作`);
    assert.equal((await socket("https://evil.example")).status, 403, `${runtime} 跨站 WebSocket`);
    const crossExchange = await send({ path: "/api/me", headers: { authorization: "Bearer " + TOKEN, "x-ardelva-browser": "1", origin: "https://evil.example" } });
    assert.equal(crossExchange.status, 403, `${runtime} 跨站换会话`);
    // 配错 PUBLIC_URL 时能看出来：健康检查报对外地址；日志写明拒绝的来源和对外地址
    assert.equal(JSON.parse((await send({ path: "/api/health" })).text).origin, PUBLIC, `${runtime} 健康检查的 origin`);
    for (let i = 0; i < 20 && !out.includes("拒绝来自 https://evil.example"); i++) await wait(100);
    assert.match(out, /拒绝来自 https:\/\/evil\.example 的浏览器写操作或实时连接：服务器的对外地址是 https:\/\/agent\.example\.test/, `${runtime} 日志说明来源不一致`);
    // 浏览器从 http://127.0.0.1:<端口> 打开（和 PUBLIC_URL 不一致）：页面顶部说明原因，给出对外地址
    if (runtime === "wrangler") {
      const browser = await launchBrowser();
      try {
        const page = await browser.newPage({ locale: "zh-CN" });
        await page.goto(`http://127.0.0.1:${PORT}/notes`);
        const notice = page.locator(".origin-notice");
        await notice.waitFor();
        assert.match(await notice.innerText(), new RegExp(`当前访问地址 http://127\\.0\\.0\\.1:${PORT} 和服务器配置的对外地址 https://agent\\.example\\.test 不一致`));
        assert.equal(await notice.getByRole("link", { name: "用对外地址打开" }).getAttribute("href"), PUBLIC + "/notes");
      } finally { await browser.close(); }
    }
    console.log(`PASS ${runtime}: 公网 Host 下浏览器会话的写操作和 WebSocket 通过，跨站请求仍被拒绝，配错地址时有提示`);
  } finally {
    try { process.kill(-proc.pid, "SIGTERM"); } catch { /* 已退出 */ }
    await wait(1500);
    try { process.kill(-proc.pid, "SIGKILL"); } catch { /* 已退出 */ }
    rmSync(dir, { recursive: true, force: true });
  }
}
