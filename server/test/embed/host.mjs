// 测试用的「假 App」：顶替 iOS / Mac App 里装内置网页的那一层（Ardelva/Design/Markdown/WebEmbed.swift）。
// - 从构建产物目录（Ardelva/Resources/WebEmbed）提供网页文件，和 App 的 ardelva-embed:// 一样只有本机文件
// - 网页 → App 的消息（webkit.messageHandlers.ardelva.postMessage）记在 messages 里
// - 网页的 /api/… 请求（type: "api"）交给 opts.api 回答，再调 window.ardelva.apiReply 送回去
// 这样内置网页不需要 Mac、模拟器就能在 Linux 上用浏览器测。
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

export const EMBED_DIR = fileURLToPath(new URL("../../../Ardelva/Resources/WebEmbed/", import.meta.url));

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".wasm": "application/wasm",
};

/// 提供内置网页文件的本机服务器。files：额外的文件（路径 → 内容），比如笔记里的附件 /api/notes/raw?id=…
export async function startEmbedServer(files = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const extra = files[url.pathname + url.search] ?? files[url.pathname];
    if (extra) { res.writeHead(200, { "content-type": extra.type ?? "application/octet-stream" }); res.end(extra.body); return; }
    const path = normalize(join(EMBED_DIR, decodeURIComponent(url.pathname)));
    if (!path.startsWith(EMBED_DIR) || !existsSync(path) || url.pathname.endsWith("/")) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "content-type": MIME[extname(path)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(readFileSync(path));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

/// 浏览器：playwright 装的 Chromium（CI 里 npx playwright install chromium）
export const launchBrowser = () => chromium.launch();

/// 打开一页内置网页。返回 { page, messages, wait(type), call(name, ...args), errors }
/// opts.api(method, path, body, base64) → { status, body }（body 是对象，这里转成 JSON）或 undefined（404）
export async function openEmbed(browser, origin, name, opts = {}) {
  // 界面语言跟浏览器走：固定成中文，测试里按中文找文字
  const context = await browser.newContext({ viewport: opts.viewport ?? { width: 390, height: 844 }, deviceScaleFactor: 1, locale: opts.locale ?? "zh-CN" });
  const page = await context.newPage();
  const messages = [];
  const waiters = [];
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });

  await page.exposeBinding("__ardelvaApp", async (_src, m) => {
    messages.push(m);
    for (const w of [...waiters]) if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    if (m.type !== "api") return;
    let reply;
    try { reply = await opts.api?.(m.method, m.path, m.body === undefined ? undefined : safeJSON(m.body), m.base64); }
    catch (e) { reply = { status: 500, body: { error: String(e?.message ?? e) } }; }
    reply ??= { status: 404, body: { error: "not found" } };
    await page.evaluate(([id, status, body]) => window.ardelva.apiReply(id, status, body), [m.id, reply.status ?? 200, JSON.stringify(reply.body ?? {})]).catch(() => undefined);
  });
  await page.addInitScript(() => {
    window.webkit = { messageHandlers: { ardelva: { postMessage: (m) => { window.__ardelvaApp(JSON.parse(JSON.stringify(m))); } } } };
  });

  /// 等网页发来某种消息（已经收到过的也算，from 之后的）
  function wait(type, pred = () => true, { timeout = 10_000, from = 0 } = {}) {
    const match = (m) => m.type === type && pred(m);
    const had = messages.slice(from).find(match);
    if (had) return Promise.resolve(had);
    return new Promise((resolve, reject) => {
      const w = { match, resolve };
      waiters.push(w);
      setTimeout(() => { if (waiters.includes(w)) { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`没等到网页的「${type}」消息；收到过：${messages.map((x) => x.type).join(", ")}`)); } }, timeout);
    });
  }

  await page.goto(`${origin}/${name}.html`);
  await wait("ready");
  /// App → 网页：调 window.ardelva 上的方法
  const call = (fn, ...args) => page.evaluate(([f, a]) => window.ardelva[f](...a), [fn, args]);
  return { page, context, messages, wait, call, errors, close: () => context.close() };
}

function safeJSON(s) { try { return JSON.parse(s); } catch { return s; } }
