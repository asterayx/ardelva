// 离线冷启动端到端验证（Android 壳 / 手机浏览器 PWA / Windows 壳通用）：
// 1. 连上生产构建服务器（PERSONAL_STORAGE=sync），登录并等待 Service Worker 激活 + 本机 SQLite 副本同步完成
// 2. 彻底断网（context.setOffline(true)）并刷新页面（模拟 App 划掉后在飞行模式冷启动）
// 3. 验证离线状态下直接打开、阅读、编辑本地笔记，且再次离线刷新后本地修改不丢失
// 4. 恢复网络后自动同步回服务器，服务端读到离线修改的内容（SSOT）
// 用法：npm run build && SANDBOX=off npm run selfhost:prepare && node test/offline-cold-start.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, waitUntil } from "./embed/host.mjs";

const PORT = 18976;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = "offline-cold-start-token";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const root = fileURLToPath(new URL("..", import.meta.url));

async function api(method, path, body) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "x-ardelva": "1",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

const dir = mkdtempSync(join(tmpdir(), "ardelva-offline-"));
writeFileSync(
  join(dir, "ardelva.env"),
  `MASTER_KEY=${Buffer.alloc(32, 9).toString("base64")}\nPUBLIC_URL=${BASE}\nAUTH_TOKENS={"${TOKEN}":"owner"}\nPERSONAL_STORAGE=sync\nDEFAULT_SEARCH_MCP=off\n`,
  { mode: 0o600 },
);
let out = "";
const proc = spawn(process.execPath, [join(root, "selfhost/server.mjs")], {
  cwd: root,
  env: {
    ...process.env,
    DATA_DIR: dir,
    ENV_FILE: join(dir, "ardelva.env"),
    PORT: String(PORT),
    INTERNAL_PORT: String(PORT + 1),
    HOST: "127.0.0.1",
    SANDBOX: "off",
    SELFHOST_RUNTIME: "miniflare",
    WRANGLER_SEND_METRICS: "false",
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
for (const s of [proc.stdout, proc.stderr]) s.on("data", (c) => (out = (out + c).slice(-3000)));

let browser;
try {
  let up = false;
  for (let i = 0; i < 150 && !up && proc.exitCode === null; i++) {
    await wait(300);
    up = await fetch(`${BASE}/api/health`).then((r) => r.ok, () => false);
  }
  assert.ok(up, `selfhost 没有启动：${out}`);

  const { note } = await api("PUT", "/notes/file", {
    path: "离线验证/本地笔记.md",
    baseRev: 0,
    content: "# 本地笔记\n\n离线前的内容。",
  });
  assert.ok(note?.id);

  browser = await launchBrowser();
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    serviceWorkers: "allow",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(20000);

  // 1. 在线登录并进入 /notes，等待本机 SQLite 副本同步完成 + Service Worker 激活并预热静态壳
  await page.goto(`${BASE}/notes`);
  await page.getByPlaceholder("访问令牌").fill(TOKEN);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.locator('.topbar .replica-indicator[data-phase="synced"]').waitFor();
  await page.goto(`${BASE}/notes/${note.id}`);
  await page.locator(".cm-content").getByText("离线前的内容。").waitFor();
  await waitUntil(page, async () => {
    if (!("serviceWorker" in navigator)) return false;
    const reg = await navigator.serviceWorker.ready;
    if (!reg.active) return false;
    const cache = await caches.open("ardelva-shell-v1");
    const keys = await cache.keys();
    return keys.some((r) => new URL(r.url).pathname === "/") && keys.some((r) => new URL(r.url).pathname.startsWith("/assets/"));
  });

  // 2. 彻底断网并冷启动刷新（飞行模式重开 App）
  await context.setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".cm-content").getByText("离线前的内容。").waitFor();
  assert.equal(await page.getByText("无法连接服务器").count(), 0, "已有本机同步副本时离线冷启动不应被阻塞在断网页");

  // 3. 离线状态下编辑并保存本地笔记
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.type("\n\n离线新增的一段内容。");
  // 等待自动落盘到本机副本
  await wait(1500);

  // 4. 再次离线冷启动刷新，验证离线修改已持久化在本机 SQLite 副本中
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".cm-content").getByText("离线新增的一段内容。").waitFor();

  // 5. 恢复网络，验证本地修改自动同步回服务器（SSOT）
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  let synced = false;
  for (let i = 0; i < 40; i++) {
    const serverNote = await api("GET", `/notes/file?id=${encodeURIComponent(note.id)}`);
    if (serverNote?.content?.includes("离线新增的一段内容。")) {
      synced = true;
      break;
    }
    await wait(500);
  }
  assert.ok(synced, "恢复网络后离线编辑应自动同步到服务器");
  assert.deepEqual(errors, [], "离线冷启动与重连同步过程不应有未捕获异常");
  console.log("Offline cold start + local edit + reconnect sync OK");
} finally {
  if (browser) await browser.close();
  try { process.kill(-proc.pid, "SIGTERM"); } catch { /* exited */ }
  rmSync(dir, { recursive: true, force: true });
}
