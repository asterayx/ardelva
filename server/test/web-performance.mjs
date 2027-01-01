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
  // 不让 /sw.js 接管页面：这里用 page.route 给固定数据测首次打开，Service Worker 接管后它发出的请求绕过 route，
  // 直接打到 Vite 开发服务器（返回开发版页面、拿不到生产资源），测出来的既不是生产页面也不稳定
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 768 }, serviceWorkers: "block" });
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
  await page.route(dev.base + "/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (req.isNavigationRequest()) return route.fulfill({ path: root + "/index.html" });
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
  // 令牌在页面脚本运行前写好：先打开页面再写的话，页面没登录时 /api/me 的 401 会清掉登录状态，
  // 清除要是晚于写入，令牌就被抹掉了，后面打开的都是登录页（偶发）
  await page.addInitScript(token => localStorage.setItem("ardelva.token", token), dev.token);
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
    assert.deepEqual(await page.locator(".notes-home .library-section-title").allTextContents(), ["文件","最近编辑"]);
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
