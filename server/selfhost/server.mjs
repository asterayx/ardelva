// 私有化部署的启动器：在本机运行和云端完全相同的 Worker（workerd + 本地持久化），
// 对外只开放应用自己的路径。
//
// - 在 127.0.0.1 的内部端口启动 workerd（数据库、文件都持久化到 DATA_DIR/state）
// - 对外端口做一层转发：挡掉 /cdn-cgi/（wrangler 的本地调试接口，可以不登录读写所有存储），
//   其余请求和 WebSocket 原样转给 Worker
// - Worker 异常退出时自动重启
//
// 环境变量：
//   DATA_DIR   数据目录，默认 ./data（state/ 是数据库和文件，ardelva.env 是运行时配置）
//   HOST       对外监听地址，默认 127.0.0.1（前面放 Caddy 等反向代理做 HTTPS）
//   PORT       对外端口，默认 8787
//   ENV_FILE   运行时配置文件，默认 DATA_DIR/ardelva.env
//   SELFHOST_RUNTIME  无沙盒默认 miniflare，可切回 wrangler。提供 SELFHOST_SANDBOX_IMAGE 时可用 Miniflare 同时启用分析表与 Docker。
//   SANDBOX_PLATFORM  沙盒镜像的架构 linux/amd64 或 linux/arm64，默认和宿主机 Docker 一样
import http from "node:http";
import { knowledgeManager } from "./knowledge/manager.mjs";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { probeOrigin } from "./origin-probe.mjs";
import { buildForwardHeaders } from "./proxy-headers.mjs";
import { startDnsGuard } from "./dns-guard.mjs";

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

const cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
const containers = cfg.dev?.enable_containers !== false || !!cfg.containers?.length;
const localImage = containers && process.env.SELFHOST_SANDBOX_IMAGE;
const runtime = process.env.SELFHOST_RUNTIME || (localImage ? "miniflare" :
  containers || process.env.X_LOCAL_OBSERVABILITY === "true" ? "wrangler" : "miniflare");
if (!["wrangler", "miniflare"].includes(runtime) || (containers && runtime === "miniflare" && !localImage)) {
  console.error("SELFHOST_RUNTIME 仅支持 wrangler 或 miniflare，Miniflare 启用 Docker 需指定本地 SELFHOST_SANDBOX_IMAGE");
  process.exit(1);
}
if (runtime === "wrangler" && parseEnv(readFileSync(ENV_FILE, "utf8")).ANALYTICAL_TABLES === "on") {
  console.error("分析表需要 Miniflare。请设置 SELFHOST_SANDBOX_IMAGE 指向本地镜像，或用 SANDBOX=off 重新生成配置。");
  process.exit(1);
}
let worker = null;
let stopping = false;
let restarts = 0;

/// 沙盒镜像的架构：默认跟宿主机 Docker 一样（ARM 服务器、Apple 芯片的 Mac 上是 linux/arm64），SANDBOX_PLATFORM 可以指定。
/// wrangler 自己固定用 linux/amd64，由 selfhost/docker-platform.sh 替换
function sandboxPlatform() {
  if (process.env.SANDBOX_PLATFORM) return process.env.SANDBOX_PLATFORM;
  const docker = process.env.WRANGLER_DOCKER_BIN || "docker";
  const r = spawnSync(docker, ["info", "--format", "{{.Architecture}}"], { encoding: "utf8" });
  const arch = (r.stdout || "").trim();
  return /^(aarch64|arm64)$/.test(arch) ? "linux/arm64" : "linux/amd64";
}
const dockerEnv = {};
let cleanupSandbox;
if (containers && runtime === "miniflare") {
  // Resolve the local tag to an immutable ID. Do not let a worker select an
  // image, trigger a pull, or use a remote Docker daemon.
  const docker = process.env.WRANGLER_DOCKER_BIN || "docker";
  const inspect = (...args) => spawnSync(docker, args, { encoding: "utf8", timeout: 8000 }).stdout?.trim();
  const host = process.env.DOCKER_HOST || inspect("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
  if (!host?.startsWith("unix:///")) throw new Error("Miniflare requires a local Docker socket");
  const id = inspect("--host", host, "image", "inspect", "--format", "{{.Id}}", "--", localImage);
  if (!/^sha256:[a-f0-9]{64}$/.test(id ?? "")) throw new Error("Missing local SELFHOST_SANDBOX_IMAGE");
  dockerEnv.SELFHOST_SANDBOX_IMAGE = id;
  dockerEnv.DOCKER_HOST = host;
  // Miniflare may exit before its async shutdown hook finishes. Reap only
  // containers owned by this launch, including after an unexpected worker exit.
  dockerEnv.SELFHOST_SANDBOX_SESSION = randomUUID();
  cleanupSandbox = () => {
    const filter = "label=ardelva.session=" + dockerEnv.SELFHOST_SANDBOX_SESSION;
    const output = inspect("--host", host, "ps", "-aq", "--no-trunc", "--filter", filter);
    if (output === "") return;
    const ids = output?.split(/\s+/);
    if (!ids?.every(value => /^[a-f0-9]{64}$/.test(value)) ||
        spawnSync(docker, ["--host", host, "rm", "-f", ...ids], { timeout: 8000 }).status !== 0) {
      log("请检查未清理的沙盒容器 " + filter);
    }
  };
  log("Docker sandbox " + id);
} else if (containers) {
  dockerEnv.SANDBOX_PLATFORM = sandboxPlatform();
  if (!["linux/amd64", "linux/arm64"].includes(dockerEnv.SANDBOX_PLATFORM)) {
    console.error("SANDBOX_PLATFORM 只能是 linux/amd64 或 linux/arm64");
    process.exit(1);
  }
  dockerEnv.ARDELVA_DOCKER_BIN = process.env.WRANGLER_DOCKER_BIN || "docker";
  dockerEnv.WRANGLER_DOCKER_BIN = resolve(root, "selfhost/docker-platform.sh");
  log(`沙盒镜像架构 ${dockerEnv.SANDBOX_PLATFORM}`);
}

const dnsGuard = await startDnsGuard();

function startWorker() {
  const direct = runtime === "miniflare";
  const bin = direct ? process.execPath : resolve(root, "node_modules/.bin/wrangler");
  const state = resolve(DATA_DIR, "state");
  worker = spawn(bin, direct ? [
    resolve(root, "selfhost/runtime.mjs"), CONFIG, String(INTERNAL_PORT), state, ENV_FILE,
  ] : [
    "dev", "-c", CONFIG,
    "--ip", "127.0.0.1", "--port", String(INTERNAL_PORT),
    "--persist-to", state,
    "--env-file", ENV_FILE,
    "--var", `SELFHOST_DNS_GUARD:${dnsGuard.url}`,
    "--show-interactive-dev-session=false", "--live-reload=false", "--log-level", process.env.LOG_LEVEL || "info",
  ], { cwd: root, stdio: ["ignore", "inherit", "inherit"], detached: true, env: {
    ...process.env, ...dockerEnv, WRANGLER_SEND_METRICS: "false",
    SELFHOST_DNS_GUARD: dnsGuard.url,
    // wrangler 默认把每个请求的 trace 和日志记到 state/v3/observability 里（本地调试界面用），从不清理：
    // 每个对话轮次约 160 KB，200 人一年能到几百 GB。私有化部署不用这个界面（/cdn-cgi 也不对外），关掉
    X_LOCAL_OBSERVABILITY: process.env.X_LOCAL_OBSERVABILITY ?? "false",
  } });
  log(`Worker 启动中（${runtime}，pid ${worker.pid}，内部端口 ${INTERNAL_PORT}）`);
  worker.on("exit", (code, sig) => {
    worker = null;
    cleanupSandbox?.();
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
function blocked(path, req) {
  // MF-* 只供 Miniflare 进程内部使用，HTTP 与 WebSocket 采用相同规则。
  if (Object.keys(req.headers).some(key => key.startsWith("mf-"))) return true;
  let p = path.split("?")[0];
  for (let i = 0; i < 3; i++) {
    try { const d = decodeURIComponent(p); if (d === p) break; p = d; } catch { return true; }
  }
  p = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
  return p === "/cdn-cgi" || p.startsWith("/cdn-cgi/") || /(^|\/)\.\.?(\/|$)/.test(p);
}

/// 转给 Worker 时 Host 换成内部地址。wrangler 的开发代理会把请求头里所有带本次 Host 的地址
/// 改写成 Worker 的内部地址（http://），浏览器的 Origin: https://<域名> 就成了 http://<域名>，
/// 和 PUBLIC_URL 对不上，写操作和 WebSocket 都被同源检查拒绝。对外地址只看 PUBLIC_URL（checkEnv 要求必填）。
const INTERNAL_HOST = `127.0.0.1:${INTERNAL_PORT}`;

const manage = knowledgeManager(DATA_DIR, "http://" + INTERNAL_HOST);
const server = http.createServer((req, res) => {
  const path = normalize(req.url);
  if (path === null || blocked(path, req)) { res.writeHead(404).end("Not found"); return; }
  const match = /^\/api\/o\/(o-[a-z0-9]{20})\/knowledge\/manager$/.exec(path);
  if (match) {
    void manage(req, res, match[1]);
    return;
  }
  const up = http.request({
    host: "127.0.0.1", port: INTERNAL_PORT, method: req.method, path,
    headers: buildForwardHeaders(req, INTERNAL_HOST),
  }, (r) => {
    const outHeaders = { ...r.headers };
    if (!outHeaders["x-content-type-options"]) outHeaders["x-content-type-options"] = "nosniff";
    if (!outHeaders["referrer-policy"]) outHeaders["referrer-policy"] = "no-referrer";
    if (!path.startsWith("/api/preview") && !outHeaders["content-security-policy"]) {
      outHeaders["content-security-policy"] = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
    }
    res.writeHead(r.statusCode ?? 502, outHeaders);
    r.pipe(res);
  });
  const abortUpstream = () => { if (!up.destroyed) up.destroy(); };
  req.on("aborted", abortUpstream);
  res.on("close", () => { if (!res.writableEnded) abortUpstream(); });
  up.on("error", () => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "服务正在启动，请稍后再试" }));
  });
  req.pipe(up);
});

// Node 默认要求整个请求（含请求体）5 分钟内收完，否则回 408：网慢时几十 MB 的附件、会议录音传不完。
// 放宽到 1 小时；请求头仍然要在 headersTimeout（默认 60 秒）内到齐，请求体大小由 Worker 的 MAX_REQUEST_MB 管。
server.requestTimeout = 60 * 60 * 1000;

// WebSocket：经 buildForwardHeaders 清理不可信代理头后转给 Worker，之后双向转发字节
server.on("upgrade", (req, socket, head) => {
  const path = normalize(req.url);
  if (path === null || blocked(path, req)) { socket.end("HTTP/1.1 404 Not Found\r\n\r\n"); return; }
  const fwd = buildForwardHeaders(req, INTERNAL_HOST);
  const up = net.connect(INTERNAL_PORT, "127.0.0.1", () => {
    const lines = [`${req.method} ${path} HTTP/1.1`];
    for (const [k, v] of Object.entries(fwd)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) lines.push(`${k}: ${item}`);
      else lines.push(`${k}: ${v}`);
    }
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

server.listen(PORT, HOST, () => { log(`监听 http://${HOST}:${PORT}，数据目录 ${DATA_DIR}`); void verifyPublicURL(); });
startWorker();

/// 服务起来后验证一次对外地址（selfhost/origin-probe.mjs），结果写进日志。网页「设置 → 账号」和管理中心可以随时重新验证
async function verifyPublicURL() {
  let url;
  try { url = parseEnv(readFileSync(ENV_FILE, "utf8")).PUBLIC_URL?.trim(); } catch { return; }
  if (!url) return log("没有配置 PUBLIC_URL：登录回调和同源检查会按请求的地址，放在反向代理后面时请在 ardelva.env 里填写");
  const local = `http://127.0.0.1:${PORT}`;
  // 等 Worker 就绪（第一次启动要准备沙盒镜像，最多等 5 分钟）
  for (let i = 0; i < 150 && !stopping; i++) {
    const ready = await fetch(`${local}/api/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
    if (ready) {
      const { result, message } = await probeOrigin(local, url).catch((e) => ({ result: "unreachable", message: e.message }));
      return result === "ok" || result === "unreachable" ? log(message) : console.warn(new Date().toISOString(), "[ardelva]", message);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/// Miniflare 停止时另起一个脱离的 node 进程，按 dev.workerd.session 标记删掉这次启动的沙盒容器。
/// 启动器先退出的话，容器（或 systemd 的 KillMode=mixed）会把这个进程一起杀掉，沙盒容器就一直留在 Docker 里
function sandboxCleanupRunning() {
  try {
    return readdirSync("/proc").some((pid) => {
      if (!/^\d+$/.test(pid)) return false;
      try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("dev.workerd.session"); } catch { return false; }
    });
  } catch {
    return false; // 不是 Linux：没有 /proc，不等
  }
}

let exiting = false;
async function exitAfterWorker() {
  if (exiting) return;
  exiting = true;
  const deadline = Date.now() + 15000;
  await new Promise((r) => setTimeout(r, 300)); // 清理进程在 wrangler 退出前后才起来
  while (sandboxCleanupRunning() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  process.exit(0);
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    log("正在停止");
    server.close();
    void dnsGuard.close();
    if (!worker) process.exit(0);
    worker.once("exit", exitAfterWorker);
    stopWorker();
    setTimeout(() => process.exit(0), 20000);
  });
}
