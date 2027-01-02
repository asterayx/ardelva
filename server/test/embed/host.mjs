import { testWorkspace, spawnTestServer } from "../workspace.mjs";
// 测试用的「假 App」：顶替 iOS / Mac App 里装内置网页的那一层（Ardelva/Design/Markdown/WebEmbed.swift）。
// - 从构建产物目录（Ardelva/Resources/WebEmbed）提供网页文件，和 App 的 ardelva-embed:// 一样只有本机文件
// - 网页 → App 的消息（webkit.messageHandlers.ardelva.postMessage）记在 messages 里
// - 网页的 /api/… 请求（type: "api"）交给 opts.api 回答，再调 window.ardelva.apiReply 送回去
// 这样内置网页不需要 Mac、模拟器就能在 Linux 上用浏览器测。
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const SERVER_DIR = fileURLToPath(new URL("../../", import.meta.url));
export const EMBED_DIR = fileURLToPath(new URL("../../../Ardelva/Resources/WebEmbed/", import.meta.url));

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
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
export const launchBrowser = () => chromium.launch({ executablePath: process.env.CHROMIUM_PATH });

/// 等页面里的异步条件成立。page.waitForFunction 不等 async 函数：返回的 Promise 本身是真值，
/// 条件还没成立就通过了，所以要 await 的条件（import、fetch、navigator.locks.query）都用这个。
export async function waitUntil(page, predicate, arg, timeout = 30000) {
  const end = Date.now() + timeout;
  for (;;) {
    let value, failure;
    try { value = await page.evaluate(predicate, arg); }
    catch (e) {
      // 页面正在跳转时上下文会被销毁，等新页面再试；别的错误留到超时一起报
      if (page.isClosed()) throw e;
      failure = e;
    }
    if (value) return value;
    if (Date.now() > end) throw new Error("waitUntil 超时：" + String(predicate).replace(/\s+/g, " ").slice(0, 200) + (failure ? "\n" + failure.message : ""));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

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
    // 剪贴板由 App 读写（opts.clipboard 是 App 的剪贴板里的文字）
    if (m.type === "paste") { await page.evaluate((t) => window.ardelva.clipboardText(t), opts.clipboard ?? "").catch(() => undefined); return; }
    if (m.type !== "api") return;
    let reply;
    try { reply = await opts.api?.(m.method, m.path, m.body === undefined ? undefined : safeJSON(m.body), m.base64, m.contentType, m); }
    catch (e) { reply = { status: 500, body: { error: String(e?.message ?? e) } }; }
    reply ??= { status: 404, body: { error: "not found" } };
    // 流式（网页要了 stream，回答给了 chunks）：和 App 一样 apiStart → apiChunk… → apiEnd，每段之间隔 gap 毫秒
    if (m.stream && reply.chunks) {
      await page.evaluate(([id, status]) => window.ardelva.apiStart(id, status), [m.id, reply.status ?? 200]).catch(() => undefined);
      for await (const c of reply.chunks) {
        await new Promise((r) => setTimeout(r, reply.gap ?? 0));
        await page.evaluate(([id, text]) => window.ardelva.apiChunk(id, text), [m.id, c]).catch(() => undefined);
      }
      await page.evaluate((id) => window.ardelva.apiEnd(id), m.id).catch(() => undefined);
      return;
    }
    // 二进制内容（reply.base64）原样用 base64 送回去，和 App 一样
    const text = reply.base64 || typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    await page.evaluate(([id, status, body, b64]) => window.ardelva.apiReply(id, status, body, b64), [m.id, reply.status ?? 200, text, !!reply.base64]).catch(() => undefined);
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

/// 把网页的 /api/… 请求转给一台真的服务器（本机的开发服务器），带上访问令牌：
/// 和 App 的 CloudBridge.forward 做的一样。用作 openEmbed 的 opts.api
export function forwardApi(base, token) {
  return async (method, path, body, base64, contentType) => {
    const headers = { authorization: `Bearer ${token}` };
    let payload;
    if (base64 !== undefined) { payload = Buffer.from(base64, "base64"); headers["content-type"] = contentType ?? "application/octet-stream"; }
    else if (body !== undefined) { payload = typeof body === "string" ? body : JSON.stringify(body); headers["content-type"] = "application/json"; }
    const res = await fetch(`${base}/api${path}`, { method, headers, body: payload });
    const buf = Buffer.from(await res.arrayBuffer());
    // 和 CloudBridge.send 一样：是文字就当文字（JSON），不是就 base64
    const text = buf.toString("utf8");
    if (Buffer.from(text, "utf8").equals(buf)) return { status: res.status, body: safeJSON(text) };
    return { status: res.status, body: buf.toString("base64"), base64: true };
  };
}

/// 起一台本机的开发服务器（vite + workerd，和 test/e2e.mjs 一样），返回 { base, token, api, stop }
/// 测试脚本（或它引用的本目录的辅助文件）有没有在页面里直接取应用的源码模块，例如 import("/web/lib/api.ts")。
/// 这只有 Vite 开发服务器能提供，构建产物里没有。
function usesSourceModules(entry, seen = new Set()) {
  if (!entry || seen.has(entry) || !existsSync(entry)) return false;
  seen.add(entry);
  const text = readFileSync(entry, "utf8");
  if (/["'`]\/(web|src|core|node_modules|@vite|@fs)\//.test(text)) return true;
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+\.mjs)["']/g)]
    .some(([, file]) => !file.endsWith("embed/host.mjs") && usesSourceModules(resolve(dirname(entry), file), seen));
}

/// 启动测试用的本机服务器（workerd + 网页），数据在临时目录里。
/// 默认是 Vite 开发服务器（改了代码不用构建）。TEST_SERVER=built 时用已经构建好的产物（npm run build 之后的
/// server/dist，CI 这样跑）：不用现场转换几百个源码模块，每个脚本快两三倍，机器忙时也不容易超时；
/// 页面里要取源码模块的脚本自动退回开发服务器，其他离不开开发服务器的传 { source: true }。
export async function startDevServer(port, token = "embed-test-token", extraUsers = {}, settings = "", { defaultSearch = false, source = false } = {}) {
  const { spawn } = await import("node:child_process");
  const built = process.env.TEST_SERVER === "built" && !source && !usesSourceModules(process.argv[1]);
  if (built && !existsSync(join(SERVER_DIR, "dist/client/index.html"))) throw new Error("TEST_SERVER=built 需要先 npm run build");
  const cwd = testWorkspace(settings + `AUTH_TOKENS=${JSON.stringify({ ...extraUsers, [token]: "tester" })}\nMASTER_KEY=local-master-key\nDEFAULT_LLM_BASE_URL=\nDEFAULT_SEARCH_MCP=${defaultSearch ? "on" : "off"}\nALLOW_PRIVATE_HOSTS=127.0.0.1\n`, { built });
  let out = "";
  const p = process.env.ARDELVA_TEST_RUNTIME === "node" ? spawnTestServer(cwd,port) : spawn("npx", ["vite", ...(built ? ["preview"] : []), "--port", String(port), "--host", "127.0.0.1", "--strictPort"], { cwd, env:{...process.env,ARDELVA_TEST_NO_INSPECTOR:"1"}, stdio: ["ignore", "pipe", "pipe"], detached: true });
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const base = `http://127.0.0.1:${port}`;
  // wrangler 会再拉起 workerd 子进程，要整个进程组一起结束
  const stop = () => { try { process.kill(-p.pid, "SIGTERM"); } catch { /* 已退出 */ } };
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + "/api/health")).ok) break; } catch { /* 还没启动 */ }
    if (i >= 360) { stop(); throw new Error("开发服务器没有启动：\n" + out.slice(-2000)); }
    await new Promise((r) => setTimeout(r, 250));
  }
  const api = async (method, path, body) => {
    const res = await fetch(`${base}/api${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`);
    return safeJSON(text);
  };
  return { base, token, api, stop, output: () => out };
}

/// 顶替 App 的本机接口（LocalNotesAPI）：在一个空环境里运行 App 用的那份规则包（Ardelva/Resources/ArdelvaCore.js），
/// 笔记库是内存里的文件（files：路径 → 内容）。返回 { api, files, write, remove }：api 用作 openEmbed 的 opts.api；
/// write / remove 相当于别处（同步、「文件」App）改了文件。now：本机时间；online(method, path, body)：
/// 本机答不了的请求（服务器上才有的）交给它，不给就是没联网（502）
export async function localApp(files, { now, settings = { language: "zh" }, online } = {}) {
  const vm = await import("node:vm");
  const store = new Map(Object.entries(files).map(([p, content]) => [p, { content, mtime: 1000 }]));
  let clock = 1000;
  const fns = {
    "vault.list": () => {
      const out = [], dirs = new Set();
      for (const [path, f] of store) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
        out.push({ path, dir: false, size: Buffer.byteLength(f.content), mtime: f.mtime });
      }
      for (const d of dirs) out.push({ path: d, dir: true, size: 0, mtime: 1000 });
      return out;
    },
    "vault.read": (p) => store.get(p)?.content ?? null,
    "vault.remove": (p)=>{ store.delete(p); return null; },
    "vault.write": (p, content) => { store.set(p, { content, mtime: ++clock }); return null; },
  };
  const ctx = vm.createContext({
    ArdelvaHost: { call: (name, argsJSON) => { try { return JSON.stringify({ ok: fns[name](...JSON.parse(argsJSON)) ?? null }); } catch (e) { return JSON.stringify({ error: String(e) }); } } },
  });
  vm.runInContext(readFileSync(fileURLToPath(new URL("../../../Ardelva/Resources/ArdelvaCore.js", import.meta.url)), "utf8"), ctx);
  const LOCAL = /^(GET \/notes|GET \/notes\/_evidence|GET \/notes\/file|PUT \/notes\/file|POST \/notes\/today|POST \/notes\/journal|GET \/notes\/pages|GET \/notes\/types|POST \/notes\/pages\/query|GET \/notes\/tasks|POST \/notes\/tasks\/(add|toggle|date|undo|organize)|(GET|POST|PATCH|DELETE) \/notes\/_events)$/;
  const api = async (method, path, body) => {
    if (!LOCAL.test(`${method} ${path.split("?")[0]}`)) return online ? online(method, path, body) : { status: 502, body: { error: "offline" } };
    const d = new Date();
    const req = { method, path, body: body === undefined ? null : JSON.stringify(body), settings,
      now: now ?? { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() } };
    const r = JSON.parse(ctx.ArdelvaCore.call("local.request", JSON.stringify([req])));
    if (r.error) return { status: 500, body: { error: r.error } };
    return { status: r.ok.status, body: JSON.parse(r.ok.body) };
  };
  return {
    api, files: store,
    read: (p) => store.get(p)?.content ?? null,
    write: (p, content) => store.set(p, { content, mtime: ++clock }),
    remove: (p) => store.delete(p),
  };
}
