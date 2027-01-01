// 三种分享方式和独立阅读页。测试只使用本地账号。
import assert from "node:assert/strict";
import { firefox, webkit } from "playwright";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18834);
let browser;
try {
  const { note } = await dev.api("PUT", "/notes/file", {
    path: "周末的城市漫步.md", baseRev: 0,
    content: "---\nprivate: 保密\n---\n## 沿河去书店\n\n周六早上九点，在老桥南边的咖啡馆碰面。\n\n- 沿河走到旧码头\n- 去书店挑一本想读的书\n\n```mermaid\nflowchart LR\n  A[\"咖啡馆\"] --> B[\"旧码头\"] --> C[\"书店\"]\n```\n\n> 傍晚一起坐轮渡回来。\n\n![照片](https://invalid.example/private.png)",
  });
  const chat = await dev.api("POST", "/conversations", { title: "准备清单" });
  await dev.api("POST", "/conversations/" + chat.id + "/send", { message: { text: "需要准备什么？" } });
  for (const engine of (process.env.WEB_ENGINES ?? "chromium,firefox,webkit").split(",")) {
    browser = engine === "chromium" ? await launchBrowser() : await ({ webkit, firefox })[engine].launch();
    const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const anon = await browser.newPage({ locale: "zh-CN", viewport: { width: 320, height: 640 } });
    const errors = [];
    for (const p of [page, anon]) {
      p.setDefaultTimeout(15000);
      p.on("pageerror", e => errors.push([new URL(p.url()).pathname, e.message, e.stack?.split("\n").slice(0, 3)]));
      // 作者自己的编辑器会预加载原图。分享预览和读者页面均不得加载。
      await p.route("https://invalid.example/**", async route => {
        if (p === anon || await p.locator(".link-preview").count()) errors.push("外部请求");
        await route.fulfill({ status: 204 });
      });
    }
    const button = (name, p = page) => p.getByRole("button", { name, exact: true });
    const click = name => button(name).click();
    const fits = async (p, selector) => assert.ok(await p.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1));
    const activeRequests = new Set();
    let lastApiActivity = Date.now();
    const trackedApi = r => r.resourceType() !== "websocket" && r.url().startsWith(dev.base + "/api/") && !r.url().includes("/api/ws");
    page.on("request", r => { if (trackedApi(r)) { activeRequests.add(r); lastApiActivity = Date.now(); } });
    const finishApi = r => { if (activeRequests.delete(r)) lastApiActivity = Date.now(); };
    page.on("requestfinished", finishApi);
    page.on("requestfailed", finishApi);
    page.on("framenavigated", f => { if (f === page.mainFrame()) { activeRequests.clear(); lastApiActivity = Date.now(); } });
    const waitApiIdle = async (quietMs = 350) => {
      const deadline = Date.now() + 15000;
      while (activeRequests.size > 0 || Date.now() - lastApiActivity < quietMs) {
        if (Date.now() > deadline) {
          throw new Error("api requests still inflight: " + [...activeRequests].map(r => r.method() + " " + r.url()).join(", "));
        }
        await new Promise(r => setTimeout(r, 40));
      }
    };
    // Forced full-page navigation can cancel WebKit requests before pagehide
    // and emit console/pageerror logs. Wait for idle /api/ traffic and a
    // completed replica pass before replacing an authenticated page.
    const settle = async () => {
      await page.waitForLoadState("networkidle");
      await waitApiIdle();
      await page.evaluate(async () => {
        const { auth } = await import("/web/lib/api.ts");
        if (!auth.syncedLibrary) return;
        const { useReplica } = await import("/web/lib/personalSync.ts");
        await new Promise((resolve, reject) => {
          let quiet;
          const end = err => {
            clearTimeout(quiet);
            clearTimeout(limit);
            unsubscribe();
            if (err) reject(err); else resolve();
          };
          const check = ({ phase, last, pendingItems }) => {
            clearTimeout(quiet);
            if (phase === "failed") end(new Error("replica sync failed"));
            if (phase === "synced" && last > 0 && pendingItems === 0) quiet = setTimeout(() => end(), 600);
          };
          const limit = setTimeout(() => end(new Error("replica still busy")), 15000);
          const unsubscribe = useReplica.subscribe(check);
          check(useReplica.getState());
        });
      });
      await waitApiIdle();
    };
    await page.goto(dev.base + "/notes/" + note.id);
    await page.getByPlaceholder("访问令牌").fill(dev.token);
    await click("进入");
    await page.locator(".notes-main .topbar .row-menu > button").click();
    await click("链接分享");
    const modes = page.locator(".link-modes button");
    await modes.first().waitFor();
    assert.equal(await modes.count(), 3);
    assert.match(await page.locator('.link-modes [aria-pressed="true"]').innerText(), /可更新快照/);
    await fits(page, ".modal");
    await click("预览分享内容");
    await page.locator(".link-preview article").getByText("沿河去书店", { exact: true }).waitFor();
    // 社媒卡片预览应渲染为 1200x630 的浏览器生成 PNG（无外部请求）
    await page.locator(".link-og-preview").waitFor();
    assert.ok(await page.locator(".link-og-preview").evaluate((img) => img.complete && img.naturalWidth === 1200 && img.naturalHeight === 630));
    // 有效期输入框在手机窄屏下不能超出卡片边界，默认高亮「永久」
    const expiryBounds = await page.evaluate(() => {
      const input = document.querySelector('.link-policy input[type="datetime-local"]');
      const policy = input?.closest(".link-policy");
      if (!input || !policy) return null;
      const ir = input.getBoundingClientRect();
      const pr = policy.getBoundingClientRect();
      return { leftOk: ir.left >= pr.left - 1, rightOk: ir.right <= pr.right + 1, width: ir.width };
    });
    assert.ok(expiryBounds && expiryBounds.leftOk && expiryBounds.rightOk && expiryBounds.width > 120);
    const policyBox = page.locator("div.link-policy");
    assert.equal(await policyBox.getByRole("button", { name: "永久", exact: true }).getAttribute("aria-pressed"), "true");
    // 选中「7 天」后返回再进入预览，快捷按钮仍保持选中态
    await policyBox.getByRole("button", { name: "7 天", exact: true }).click();
    assert.equal(await policyBox.getByRole("button", { name: "7 天", exact: true }).getAttribute("aria-pressed"), "true");
    await click("返回");
    await click("预览分享内容");
    await policyBox.waitFor();
    assert.equal(await policyBox.getByRole("button", { name: "7 天", exact: true }).getAttribute("aria-pressed"), "true");
    await policyBox.getByRole("button", { name: "永久", exact: true }).click();
    await click("创建链接");
    const url = await page.getByLabel("分享地址").inputValue();
    assert.ok(new URL(url).pathname.startsWith("/l/") && !new URL(url).hash);
    await anon.goto(url);
    await anon.locator(".link-document").waitFor();
    await anon.locator(".link-byline").waitFor();
    // 检查文章底部的阅读人数、访问次数和社媒图标转发（X / LinkedIn / Telegram / 微信）
    await anon.locator(".link-stats").waitFor();
    assert.match(await anon.locator(".link-stats").innerText(), /1 人阅读.*1 次访问/s);
    // The asynchronous Mermaid image moves the footer during a WebKit tap.
    // Wait for layout, then exercise the real button and share rejection.
    const waitForArticle = async reader => {
      const diagram = reader.locator(".link-mermaid img");
      await diagram.waitFor();
      await diagram.evaluate(img => img.decode());
    };
    await waitForArticle(anon);
    const reshare = anon.locator(".link-reshare");
    await reshare.waitFor();
    assert.match(await reshare.getByRole("link", { name: "X" }).getAttribute("href"), /^https:\/\/x\.com\/intent\/tweet\?/);
    assert.match(await reshare.getByRole("link", { name: "LinkedIn" }).getAttribute("href"), /^https:\/\/www\.linkedin\.com\/sharing\/share-offsite\/\?/);
    assert.match(await reshare.getByRole("link", { name: "Telegram" }).getAttribute("href"), /^https:\/\/t\.me\/share\/url\?/);
    assert.ok(await reshare.locator(".link-reshare-btn svg").count() >= 5);
    await reshare.getByRole("button", { name: "微信" }).click();
    await anon.getByRole("dialog").locator('.link-wechat-qr svg[role="img"]').waitFor();
    await anon.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
    const shareMermaid = anon.locator(".link-mermaid img");
    await shareMermaid.waitFor();
    assert.equal(await anon.locator(".link-mermaid svg").count(), 0);
    assert.ok(await shareMermaid.evaluate((img) => img.complete && img.naturalWidth > 0 && img.naturalHeight > 0 && img.src.startsWith("data:image/svg+xml;base64,")));
    // 滚动或调整字号不应触发 SharedMermaid 卸载重挂或高度塌陷抖动
    await anon.evaluate(() => {
      const img = document.querySelector(".link-mermaid img");
      window.__mmdImg = img;
      window.__mmdMutations = 0;
      const doc = document.querySelector(".link-document");
      if (doc) {
        window.__mmdObserver = new MutationObserver((records) => {
          for (const r of records) {
            for (const n of r.removedNodes) {
              if (n instanceof Element && (n.matches(".link-mermaid, .link-mermaid *") || n.querySelector(".link-mermaid"))) {
                window.__mmdMutations += 1;
              }
            }
          }
        });
        window.__mmdObserver.observe(doc, { childList: true, subtree: true });
      }
      const reader = document.querySelector(".link-reader");
      if (reader) {
        reader.scrollTop = 120;
        reader.dispatchEvent(new Event("scroll"));
        reader.scrollTop = 0;
        reader.dispatchEvent(new Event("scroll"));
      }
    });
    await anon.getByRole("button", { name: "放大字号" }).click();
    await anon.getByRole("button", { name: "缩小字号" }).click();
    const stable = await anon.evaluate(() => {
      window.__mmdObserver?.disconnect();
      return {
        sameNode: document.querySelector(".link-mermaid img") === window.__mmdImg,
        mutations: window.__mmdMutations,
      };
    });
    assert.equal(stable.sameNode, true);
    assert.equal(stable.mutations, 0);
    assert.doesNotMatch(await anon.locator("body").innerText(), /保密|访问令牌/);
    await fits(anon, ".link-reader");
    await click("更新快照");
    await click("发布新版本");
    await page.getByText("已更新，原链接不变").waitFor();
    await anon.reload();
    await anon.getByText(/v2/).waitFor();
    // 同一浏览器刷新后：阅读人数保持 1，访问次数增至 2
    assert.match(await anon.locator(".link-stats").innerText(), /1 人阅读.*2 次访问/s);
    // 文章里的 Mermaid 图和字体异步加载，可能在 WebKit 按下和松开之间
    // 移动文末的分享按钮。等待当前快照排版完成后再做真实点击。
    async function openShareReader(reader) {
      await reader.goto(url);
      await waitForArticle(reader);
      await reader.evaluate(async () => { await document.fonts.ready; });
      await reader.locator(".link-reshare").waitFor();
    }
    // 手机浏览器点微信图标优先直呼系统分享，且 360px/320px 窄屏下 6 个图标保持单行
    const mobileCtx = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 360, height: 844 },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const mobileReader = await mobileCtx.newPage();
    await mobileReader.addInitScript(() => {
      navigator.share = async (data) => { window.__shared = data; };
    });
    await openShareReader(mobileReader);
    for (const width of [360, 320]) {
      await mobileReader.setViewportSize({ width, height: 844 });
      const rows = await mobileReader.evaluate(() => {
        const btns = [...document.querySelectorAll(".link-reshare .link-reshare-btn")];
        const tops = btns.map((el) => Math.round(el.getBoundingClientRect().top));
        return { count: btns.length, spread: Math.max(...tops) - Math.min(...tops) };
      });
      assert.equal(rows.count, 6);
      assert.ok(rows.spread <= 2, `${width}px 下转发图标不应换行（spread=${rows.spread}）`);
    }
    await mobileReader.locator(".link-reshare").getByRole("button", { name: "微信" }).click();
    const mobileShared = await mobileReader.evaluate(() => window.__shared);
    assert.equal(mobileShared?.url, url);
    assert.equal(await mobileReader.getByRole("dialog").count(), 0);
    await mobileCtx.close();
    // iPadOS 桌面模式（Macintosh UA + MacIntel + maxTouchPoints > 1）仍应识别为移动设备并直呼系统分享
    const ipadCtx = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 820, height: 1180 },
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
    });
    const ipadReader = await ipadCtx.newPage();
    await ipadReader.addInitScript(() => {
      Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
      Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
      navigator.share = async (data) => { window.__ipadShared = data; };
    });
    await openShareReader(ipadReader);
    await ipadReader.locator(".link-reshare").getByRole("button", { name: "微信" }).click();
    assert.equal((await ipadReader.evaluate(() => window.__ipadShared))?.url, url);
    assert.equal(await ipadReader.getByRole("dialog").count(), 0);
    await ipadCtx.close();
    // 系统分享失败且剪贴板被拒时：微信降级弹窗和行内复制都应提示失败并给出可选中的分享地址
    const failCtx = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const failReader = await failCtx.newPage();
    await failReader.addInitScript(() => {
      navigator.share = async () => { window.__shareRejected = true; throw new DOMException("Denied", "NotAllowedError"); };
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async () => { throw new Error("Permission denied"); } },
        configurable: true,
      });
      document.execCommand = () => false;
    });
    await openShareReader(failReader);
    await failReader.locator(".link-reshare").getByRole("button", { name: "微信" }).click();
    assert.equal(await failReader.evaluate(() => window.__shareRejected), true);
    const failDialog = failReader.getByRole("dialog");
    await failDialog.waitFor();
    assert.equal(await failDialog.getByLabel("分享地址").inputValue(), url);
    await failDialog.getByRole("button", { name: "复制链接" }).click();
    await failDialog.getByRole("alert").getByText("复制失败，请手动复制").waitFor();
    await failDialog.getByRole("button", { name: "关闭" }).click();
    await failReader.locator(".link-reshare").getByRole("button", { name: "复制链接" }).click();
    await failReader.locator(".link-reshare").getByRole("alert").getByText("复制失败，请手动复制").waitFor();
    assert.equal(await failReader.locator(".link-reshare").getByLabel("分享地址").inputValue(), url);
    await failCtx.close();
    await page.setViewportSize({ width: 1200, height: 800 });
    await settle();
    await page.goto(dev.base + "/settings");
    await page.getByRole("tab",{name:"我的分享"}).click();
    await click("访问设置");
    await page.getByLabel("访问密码").fill("a-valid-password");
    await click("保存");
    await page.getByText("已更新，原链接不变").waitFor();
    await anon.reload();
    await anon.getByLabel("访问密码").fill("a-valid-password");
    await button("查看内容",anon).click();
    await anon.getByText(/v2/).waitFor();
    // 设了密码后不显示公开社媒转发按钮
    assert.equal(await anon.locator(".link-reshare").count(), 0);
    await click("撤销链接");
    await click("确认撤销");
    await page.getByText("链接已撤销").waitFor();
    await anon.reload();
    await anon.getByText(/链接可能已撤销/).waitFor();
    await settle();
    await page.goto(dev.base + "/c/" + chat.id);
    await button("更多", page.locator(".main .topbar")).click();
    await click("链接分享");
    await modes.first().waitFor();
    assert.equal(await modes.count(), 2);
    assert.match(await page.locator('.link-modes [aria-pressed="true"]').innerText(), /固定快照/);
    await click("预览分享内容");
    await click("创建链接");
    const chatUrl = await page.getByLabel("分享地址").inputValue();
    await settle();
    await page.goto(chatUrl);
    await click("复制到我的对话并继续");
    await page.waitForURL("**/c/*");
    assert.ok(!page.url().endsWith(chat.id));
    await page.getByText("需要准备什么？").first().waitFor();
    await settle();
    await page.goto(dev.base + "/settings");
    await page.getByRole("tab",{name:"我的分享"}).click();
    await click("撤销链接");
    await click("确认撤销");
    await page.getByText("链接已撤销").waitFor();
    const sample = await dev.api("PUT", "/notes/file", {
      path: "撤销快照-" + engine + ".md", baseRev: 0, content: "测试删除时撤销快照",
    });
    const ref = { kind: "note", source: sample.note.id };
    const { revision } = await dev.api("POST", "/links/preview", ref);
    const { link } = await dev.api("POST", "/links", { ...ref, mode: "fixed", revision, public: true });
    await settle();
    await page.goto(dev.base + "/notes/" + ref.source);
    // The server created this file while the local replica was on another
    // page. Wait for its own menu, not the library menu shown during sync.
    await page.locator(".notes-main .topbar").getByText("撤销快照-" + engine, { exact: true }).waitFor();
    const requestDelete = async () => {
      await page.locator(".notes-main .topbar .row-menu > button").click();
      await button("删除", page.locator(".notes-main .pop-menu")).click();
      const box = page.getByRole("dialog").getByRole("checkbox");
      await box.waitFor();
      assert.equal(await box.isChecked(), false);
      await box.check();
    };
    await requestDelete();
    await button("取消", page.getByRole("dialog")).click();
    const hasSnapshot = async () => (await dev.api("GET", "/links")).links.some(row => row.id === link.id);
    assert.equal(await hasSnapshot(), true);
    await requestDelete();
    await button("删除", page.getByRole("dialog")).click();
    await page.waitForURL(dev.base + "/notes");
    assert.equal(await hasSnapshot(), false);
    const table = await dev.api("POST", "/tables", { name: "行程", columns: [{ name: "地点", type: "text" }] });
    await dev.api("POST", "/tables/" + table.id + "/rows", { rows: [{ 地点: "老桥" }] });
    await settle();
    await page.goto(dev.base + "/tables/" + table.id);
    await page.getByText("老桥", { exact: true }).first().waitFor();
    await page.locator('button[title="更多"]').click();
    await page.getByText("链接分享", { exact: true }).click();
    await click("预览分享内容");
    await page.locator(".link-preview .link-grid").getByText("老桥").waitFor();
    await click("创建链接");
    await anon.goto(await page.getByLabel("分享地址").inputValue());
    await anon.locator(".link-grid").getByText("老桥").waitFor();
    await anon.locator(".link-byline").waitFor();
    await fits(anon, ".link-reader");
    await page.keyboard.press("Escape");
    await page.locator(".dt-crumb-back").click();
    await page.getByRole("tab", { name: "表格", selected: true }).first().waitFor();
    // 各浏览器共用测试账号。撤销本轮表格链接，避免下一轮的分享管理出现多条记录。
    const shared = (await dev.api("GET", "/links")).links.find(item =>
      item.kind === "table" && item.source === table.id + ":" + table.views[0].id);
    assert.ok(shared);
    await dev.api("DELETE", "/links/" + shared.id);
    await anon.reload();
    await anon.getByText(/链接可能已撤销/).waitFor();

    // 个人库 blog/ 目录发布：index.md 首页 + 文章列表 + 点击进正文 + 底部统计与社媒转发
    const blogSlug = "web-blog-" + engine;
    const bHome = await dev.api("PUT", "/notes/file", {
      path: "blog/index.md",
      baseRev: 0,
      content: "---\ntitle: 测试博客首页\n---\n这里是博客目录首页正文。",
    }).catch(async () => {
      const existing = (await dev.api("GET", "/notes")).notes.find(n => n.path === "blog/index.md");
      return { note: existing };
    });
    const bPost = await dev.api("PUT", "/notes/file", {
      path: `blog/article-${engine}.md`,
      baseRev: 0,
      content: `---\ntitle: 博客正文-${engine}\nsummary: 博客文章摘要\n---\n正文第一段内容。`,
    });
    await dev.api("POST", "/sites/blog/config", { enabled: true, handle: blogSlug, title: "测试博客", description: "个人博客简介" });
    const openBlogAdmin = async () => {
      await settle();
      await page.goto(dev.base + "/settings");
      await page.getByRole("tab", { name: "我的分享" }).click();
    };
    await openBlogAdmin();
    await click("发布全部变更（2）");
    await page.getByText("已发布 2 篇更新").waitFor();
    await anon.goto(dev.base + "/b/" + blogSlug);
    await anon.getByText("这里是博客目录首页正文。").waitFor();
    await anon.locator(".blog-post-card").getByRole("link", { name: `博客正文-${engine}` }).click();
    await anon.locator(".link-document").getByText("正文第一段内容。").waitFor();
    await anon.locator(".link-stats").waitFor();
    assert.match(await anon.locator(".link-stats").innerText(), /1 人阅读.*1 次访问/s);
    await anon.locator(".link-reshare").getByRole("link", { name: "X" }).waitFor();
    await anon.locator(".link-reshare").getByRole("link", { name: "LinkedIn" }).waitFor();
    await anon.locator(".link-reshare").getByRole("link", { name: "Telegram" }).waitFor();
    await fits(anon, ".link-reader");
    // 删除最后两篇源笔记后，关闭目录仍不能撤销强制公开的快照。管理页须保留两种下架操作。
    await dev.api("POST", "/sites/blog/pages/" + bPost.note.id + "/visibility", { visibility: "public" });
    await dev.api("POST", "/sites/blog/config", { enabled: false });
    for (const id of [bHome.note.id, bPost.note.id]) await dev.api("DELETE", "/notes/file?id=" + id);
    const missing = await dev.api("GET", "/sites/blog");
    assert.equal(missing.site.hasFolder, false);
    assert.ok(missing.pages.some(p => p.missing && p.effectivePublic));
    await openBlogAdmin();
    const blogAdmin = page.locator(".blog-admin");
    const homeRow = blogAdmin.locator(".link-row").filter({ hasText: "测试博客首页" });
    await button("下架", homeRow).click();
    await homeRow.waitFor({ state: "detached" });
    await click("全部下线");
    await button("确定", page.getByRole("dialog")).click();
    await blogAdmin.getByText("博客已全部下线").waitFor();
    assert.equal((await dev.api("GET", "/sites/blog")).pages.length, 0);
    console.log("✓", engine, "个人库 blog/ 首页、文章阅读、底部统计与社媒转发");
    console.log("✓", engine, "表格预览、匿名阅读、作者、知识库导航和撤销");
    console.log("✓", engine, "删除笔记时可选择撤销快照，取消后原链接保留");
    assert.deepEqual(errors, []);
    console.log("✓", engine, "手机分享与预览、匿名阅读、更新、撤销、桌面对话复制");
    await browser.close();
  }
} finally { await browser?.close(); dev.stop(); }
