// npm run build 后运行。在生产资源上走真实的本地鉴权，固定两组大数据，输出实验室指标。
// Web Vitals 数字只描述这次短交互，不能代替生产真实用户的分位数。
// PERF_CHECK=1 时按清单「性能指标」的目标检查（首屏 LCP 桌面 ≤1.5 s、手机 ≤2.5 s，交互 ≤200 ms），超过就失败（CI 用）。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const root = resolve(process.env.WEB_DIST || "dist/client");
assert.ok(existsSync(root + "/index.html"), "请先运行 npm run build");
const id = crypto.randomUUID().toUpperCase();
const notes = Array.from({ length: 10000 }, (_, i) => ({
  id: crypto.randomUUID().toUpperCase(), path: "资料" + (10000 - i) + ".md", kind: "md",
  mtime: Date.now() + i, seq: i + 1, rev: 1, size: 30,
}));
const messages = Array.from({ length: 2000 }, (_, i) => ({
  id: crypto.randomUUID().toUpperCase(), role: i % 2 ? "assistant" : "user", toolCalls: [],
  text: "第 " + i + " 条消息" + (i % 2 ? "\n\n**进度** 已完成。" : ""), createdAt: Date.now() + i,
}));
// This rendering fixture supplies metadata only. The sync adapter would
// require 10,000 matching document bodies. Exercise replication separately
// with real documents in ssot-recovery.mjs and recovery-e2e.mjs.
const dev = await startDevServer(18773,"embed-test-token",{},"PERSONAL_STORAGE=server\n");
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 768 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.addInitScript(() => {
    const metric = window.metric = { lcp: 0, cls: 0, maxInteraction: 0, maxTask: 0 };
    let start = 0, last = 0, total = 0;
    for (const type of ["largest-contentful-paint", "layout-shift", "event", "longtask"]) {
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          if (type === "largest-contentful-paint") metric.lcp = e.startTime;
          if (type === "event" && e.interactionId) metric.maxInteraction = Math.max(metric.maxInteraction, e.duration);
          if (type === "longtask") metric.maxTask = Math.max(metric.maxTask, e.duration);
          if (type === "layout-shift" && !e.hadRecentInput) {
            if (e.startTime - last >= 1000 || e.startTime - start >= 5000) { total = 0; start = e.startTime; }
            last = e.startTime;
            total += e.value;
            metric.cls = Math.max(metric.cls, total);
          }
        }
      }).observe({ type, buffered: true, durationThreshold: 16 });
    }
  });
  // 生产包会注册 App Shell Service Worker（public/sw.js）。它接管页面后，页面的请求由它发出，
  // page.route 拦不到（会直接打到 vite 开发服务器，测到的是开发版）；context.route 在 Chromium 里连 Service Worker 的请求也拦。
  await page.context().route(dev.base + "/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    // Service Worker 转发的导航（以及安装时缓存的 "/"）在这里不算导航请求，按页面地址认
    const shell = req.isNavigationRequest() || (req.serviceWorker() && !path.startsWith("/api/") && !/\.\w+$/.test(path));
    if (shell) return route.fulfill({ path: root + "/index.html" });
    if (path.startsWith("/assets/")) return route.fulfill({ path: root + path });
    if (path === "/api/notes") {
      const since = Number(url.searchParams.get("since"));
      const seq = Math.min(notes.length, since + Number(url.searchParams.get("limit") || 256));
      return route.fulfill({ json: { changes: notes.slice(since, seq), more: seq < notes.length, seq } });
    }
    if (path === "/api/conversations/" + id) return route.fulfill({ json: {
      conversation: { id, title: "历史对话", createdAt: Date.now(), updatedAt: Date.now() }, messages, run: null,
    } });
    return route.continue();
  });
  await page.goto(dev.base + "/chat");
  // 先等这一页确认没登录、显示登录页再写令牌：它的 /api/me 401 晚于写入回来时会 auth.clear() 把令牌删掉，后面全停在登录页
  await page.locator(".login-card").waitFor();
  await page.evaluate(token => localStorage.setItem("ardelva.token", token), dev.token);
  // 等 Service Worker 装好并接管（skipWaiting + clients.claim）再测：否则第几次打开页面时接管、
  // 走不走缓存都看时机。之后每次测量都和老用户再次打开一样：页面走网络、静态资源走缓存
  await page.waitForFunction(() => navigator.serviceWorker?.controller, null, { timeout: 30000 });
  const frame = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(performance.now())))));
  const measured = {};
  const report = async (name, ready) => {
    const m = await page.evaluate(ready => ({
      ...window.metric, ready: Math.round(ready), nodes: document.getElementsByTagName("*").length,
      rows: document.querySelectorAll(".tree-row,.bubble").length, heapMB: Math.round(performance.memory.usedJSHeapSize / 1048576),
    }), ready);
    measured[name] = m;
    console.log(name, m);
  };
  for (const [width, height] of [[390,844], [1366,768]]) {
    await page.setViewportSize({ width, height });
    await page.goto(dev.base + "/chat");
    await page.locator(".starters button").first().waitFor();
    const ready = await frame();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(500);
    await page.locator(".starters button").first().click();
    await page.locator(".composer textarea").fill("测试输入");
    await page.waitForTimeout(300);
    await report("chat-" + width, ready);
  }
  await page.goto(dev.base + "/notes");
  await page.locator(".recent-doc").filter({ hasText: "资料1" }).first().waitFor({ timeout: 90000 });
  const treeReady = await frame();
  await report("10000 notes", treeReady);
  if (!process.env.WEB_DIST) {
    assert.equal(await page.locator(".library-tabs:visible").count(), 1);
    assert.equal(await page.locator(".notes-home .library-section-title").innerText(), "最近编辑");
    const library = page.locator(".sidebar .library-nav");
    await library.getByRole("tab",{name:"标签"}).click();
    await library.getByText("未归档",{exact:true}).click();
    const tree = library.locator(".personal-tree .library-children");
    assert.ok(await tree.locator(".tree-row").count() <= 150);
    const hit = await tree.locator(".row-menu button.icon-btn").first().boundingBox();
    assert.ok(hit && Math.min(hit.width, hit.height) >= 28);
    await tree.locator(".more-rows").click();
    assert.equal(await tree.locator(".tree-row").count(), 300);
    await library.getByRole("tab",{name:"文件"}).click();
  }
  const filterStart = await frame();
  const filter = page.getByPlaceholder("按名字筛选").first();
  await filter.fill("资料9999");
  await page.locator(".side-tree .tree-row").filter({ hasText: "资料9999" }).first().waitFor();
  const filterMs = Math.round(await frame() - filterStart);
  console.log("filter ms", filterMs);
  if (!process.env.WEB_DIST) {
    await page.setViewportSize({width:390,height:844});
    const mobile = page.locator(".notes-home .library-tabs");
    await mobile.waitFor();
    await mobile.getByRole("tab",{name:"标签"}).click();
    // Mobile shares the folder state opened on desktop.
    const folder = page.locator(".notes-home .library-folder > button").filter({hasText:"未归档"}).first();
    assert.equal(await folder.getAttribute("aria-expanded"), "true");
    const hit = await page.locator(".notes-home .tree-row:has(.row-menu)").first().boundingBox();
    assert.ok(hit && Math.min(hit.width, hit.height) >= 40);
    await page.setViewportSize({width:1366,height:768});
  }
  await page.goto(dev.base + "/c/" + id);
  await page.getByText("第 1999 条消息", { exact: false }).first().waitFor({ timeout: 60000 });
  await report("2000 messages", await frame());
  if (!process.env.WEB_DIST) {
    const chat = page.locator(".convs-main .chat");
    const earlier = chat.locator(".more-rows");
    assert.equal(await chat.locator(".bubble").count(), 32);
    await earlier.scrollIntoViewIfNeeded();
    await frame();
    const row = page.getByText("第 1936 条消息", { exact: true });
    const y = (await row.boundingBox()).y;
    await earlier.click();
    await frame();
    assert.equal(await chat.locator(".bubble").count(), 112);
    assert.ok(Math.abs((await row.boundingBox()).y - y) < 3, "翻页后阅读位置变化");
    while (await earlier.count()) await earlier.click();
    assert.equal(await chat.locator(".bubble").count(), 1000);
    await page.getByText("第 0 条消息", { exact: true }).waitFor();
  }
  // 在同一标签页往返，采样每轮回到相同页面后的活动节点和回收后的 JS 堆。
  const rounds = Number(process.env.WEB_NAV_ROUNDS || 0);
  if (rounds > 0) {
    const cdp = await page.context().newCDPSession(page);
    for (let round = 1; round <= rounds; round++) {
      for (const [route, selector] of [["memory", ".memory-tabs"], ["tasks", ".task-list"], ["settings", "#settings-appearance"]]) {
        await page.locator('.sidebar a[href="/' + route + '"]').click();
        await page.locator(selector).waitFor();
      }
      if (round === 1 || round % 5 === 0 || round === rounds) {
        await page.waitForLoadState("networkidle");
        await cdp.send("HeapProfiler.collectGarbage");
        const { usedSize } = await cdp.send("Runtime.getHeapUsage");
        console.log("navigation", round * 3, "heap MiB", (usedSize / 1048576).toFixed(1),
          "nodes", await page.locator("*").count());
      }
    }
  }
  assert.deepEqual(errors, []);
  if (process.env.PERF_CHECK) {
    // 每次测量都是新开的页面：LCP 从这一页导航开始算；metric 里的交互、长任务是整个标签页累计的最大值
    const over = [];
    const gate = (label, value, limit) => { if (!(value <= limit)) over.push(`${label}：${Math.round(value)} > ${limit}`); };
    gate("手机聊天页 LCP", measured["chat-390"].lcp, 2500);
    for (const name of ["chat-1366", "10000 notes", "2000 messages"]) gate(name + " LCP", measured[name].lcp, 1500);
    for (const [name, m] of Object.entries(measured)) {
      gate(name + " 交互", m.maxInteraction, 200);
      gate(name + " CLS", m.cls, 0.1);
    }
    gate("1 万篇按名字筛选（ms）", filterMs, 300);
    assert.deepEqual(over, [], "超过性能门槛");
    console.log("性能门槛全部通过");
  }
} finally { await browser?.close(); dev.stop(); }
