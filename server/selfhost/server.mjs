// 私有化部署的启动器：在本机运行和云端完全相同的 Worker（workerd + 本地持久化），
// 对外只开放应用自己的路径。
//
// - 在 127.0.0.1 的内部端口启动 wrangler dev（数据库、文件都持久化到 DATA_DIR/state）
// - 对外端口做一层转发：挡掉 /cdn-cgi/（wrangler 的本地调试接口，可以不登录读写所有存储），
//   其余请求和 WebSocket 原样转给 Worker
// - Worker 异常退出时自动重启
//
// 环境变量：
//   DATA_DIR   数据目录，默认 ./data（state/ 是数据库和文件，ardelva.env 是运行时配置）
//   HOST       对外监听地址，默认 127.0.0.1（前面放 Caddy 等反向代理做 HTTPS）
//   PORT       对外端口，默认 8787
//   ENV_FILE   运行时配置文件，默认 DATA_DIR/ardelva.env
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = resolve(process.env.DATA_DIR || resolve(root, "data"));
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8787);
const INTERNAL_PORT = Number(process.env.INTERNAL_PORT || PORT + 1);
const ENV_FILE = resolve(process.env.ENV_FILE || resolve(DATA_DIR, "ardelva.env"));
const CONFIG = resolve(root, "dist/selfhost/wrangler.json");
const log = (...a) => console.log(new Date().toISOString(), "[ardelva]", ...a);

if (!existsSync(CONFIG)) {
  console.error("找不到 dist/selfhost/wrangler.json：先运行 npm run build && node selfhost/prepare.mjs");
  process.exit(1);
}
if (!existsSync(ENV_FILE)) {
  console.error(`找不到运行时配置 ${ENV_FILE}：参考 selfhost/ardelva.env.example 创建（至少要有 MASTER_KEY）`);
  process.exit(1);
}
mkdirSync(resolve(DATA_DIR, "state"), { recursive: true });

// MARK: Worker 进程

let worker = null;
let stopping = false;
let restarts = 0;

function startWorker() {
  const bin = resolve(root, "node_modules/.bin/wrangler");
  worker = spawn(bin, [
    "dev", "-c", CONFIG,
    "--ip", "127.0.0.1", "--port", String(INTERNAL_PORT),
    "--persist-to", resolve(DATA_DIR, "state"),
    "--env-file", ENV_FILE,
    "--show-interactive-dev-session=false", "--live-reload=false", "--log-level", process.env.LOG_LEVEL || "info",
  ], { cwd: root, stdio: ["ignore", "inherit", "inherit"], detached: true, env: {
    ...process.env, WRANGLER_SEND_METRICS: "false",
    // wrangler 默认把每个请求的 trace 和日志记到 state/v3/observability 里（本地调试界面用），从不清理：
    // 每个对话轮次约 160 KB，200 人一年能到几百 GB。私有化部署不用这个界面（/cdn-cgi 也不对外），关掉
    X_LOCAL_OBSERVABILITY: process.env.X_LOCAL_OBSERVABILITY ?? "false",
  } });
  log(`Worker 启动中（pid ${worker.pid}，内部端口 ${INTERNAL_PORT}）`);
  worker.on("exit", (code, sig) => {
    worker = null;
    if (stopping) return;
    restarts++;
    const wait = Math.min(30, 2 ** Math.min(restarts, 5));
    log(`Worker 退出（${sig ?? code}），${wait} 秒后重启`);
    setTimeout(startWorker, wait * 1000);
  });
}

function stopWorker() {
  stopping = true;
  // wrangler 会再拉起 workerd 和容器代理，要整组结束
  if (worker) try { process.kill(-worker.pid, "SIGTERM"); } catch { /* 已退出 */ }
}

// MARK: 对外转发

/// 请求路径规范化：绝对形式（GET http://host/path）只取路径，合并重复的斜杠；无效的返回 null
function normalize(raw) {
  try {
    const r = raw || "/";
    const u = r.startsWith("/") ? new URL("http://localhost" + r) : new URL(r);
    return u.pathname.replace(/\/{2,}/g, "/") + u.search;
  } catch {
    return null;
  }
}

/// 只放行应用自己的路径；wrangler / Miniflare 的调试接口一律不对外（解码后再判断，挡住 /%63dn-cgi/、//cdn-cgi/ 这类写法）
function blocked(path) {
  let p = path.split("?")[0];
  for (let i = 0; i < 3; i++) {
    try { const d = decodeURIComponent(p); if (d === p) break; p = d; } catch { return true; }
  }
  p = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
  return p === "/cdn-cgi" || p.startsWith("/cdn-cgi/") || /(^|\/)\.\.?(\/|$)/.test(p);
}

const server = http.createServer((req, res) => {
  const path = normalize(req.url);
  if (path === null || blocked(path)) { res.writeHead(404).end("Not found"); return; }
  const up = http.request({
    host: "127.0.0.1", port: INTERNAL_PORT, method: req.method, path,
    headers: { ...req.headers, "x-forwarded-for": req.socket.remoteAddress ?? "" },
  }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", () => {
    if (!res.headersSent) res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "服务正在启动，请稍后再试" }));
  });
  req.pipe(up);
});

// WebSocket：把升级请求原样转给 Worker，之后双向转发字节
server.on("upgrade", (req, socket, head) => {
  const path = normalize(req.url);
  if (path === null || blocked(path)) { socket.end("HTTP/1.1 404 Not Found\r\n\r\n"); return; }
  const up = net.connect(INTERNAL_PORT, "127.0.0.1", () => {
    const lines = [`${req.method} ${path} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    up.write(lines.join("\r\n") + "\r\n\r\n");
    if (head?.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  const close = () => { up.destroy(); socket.destroy(); };
  up.on("error", close);
  socket.on("error", close);
  up.on("close", () => socket.destroy());
  socket.on("close", () => up.destroy());
});

server.listen(PORT, HOST, () => log(`对外地址 http://${HOST}:${PORT}，数据目录 ${DATA_DIR}`));
startWorker();

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    log("正在停止");
    stopWorker();
    server.close();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
