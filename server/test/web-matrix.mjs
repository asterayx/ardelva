// 纯 Web 验收。可用 WEB_ENGINES=chromium 选浏览器，WEB_SHOTS / WEB_BASELINE 保存或比对同环境的快照。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright";
import { startDevServer } from "./embed/host.mjs";

// 同一浏览器下文字抗锯齿可能有轻微舍入偏差。不接受尺寸变化，每张图最多容许 4 个像素的通道差值超过 8。
async function matches(page, shot, baseline) {
  if (shot.equals(baseline)) return true;
  return page.evaluate(async images => {
    const [a, b] = await Promise.all(images.map(async png => {
      const image = new Image();
      image.src = "data:image/png;base64," + png;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, image.width, image.height);
    }));
    if (a.width !== b.width || a.height !== b.height) return false;
    let changed = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      for (let c = i; c < i + 4; c++) {
        if (Math.abs(a.data[c] - b.data[c]) <= 8) continue;
        if (++changed > 4) return false;
        break;
      }
    }
    return true;
  }, [shot, baseline].map(buffer => buffer.toString("base64")));
}

const engines = { chromium, firefox, webkit };
const sizes = [[320,568], [375,812], [390,844], [430,932], [768,1024], [1366,768], [1920,1080], [2560,1440]];
const dev = await startDevServer(18780);
const failures = [];
try {
  for (const engine of (process.env.WEB_ENGINES ?? "chromium,firefox,webkit").split(",")) {
    const browser = await engines[engine].launch(engine === "chromium" ? { executablePath: process.env.CHROMIUM_PATH } : {});
    try {
      const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce", hasTouch: true });
      // Forced full-page navigation can cancel WebKit requests before
      // pagehide. Require a completed replica pass and a quiet interval
      // longer than the personal sync debounce before replacing a page.
      const synced=async()=>page.evaluate(async()=>{
        const {useReplica}=await import("/web/lib/personalSync.ts");
        await new Promise((resolve,reject)=>{
          let quiet;
          const end=err=>{
            clearTimeout(quiet);
            clearTimeout(limit);
            unsubscribe();
            if(err)reject(err);else resolve();
          };
          const check=({phase,last,pendingItems})=>{
            clearTimeout(quiet);
            if(phase==="failed")end(new Error("replica sync failed"));
            if(phase==="synced" && last>0 && pendingItems===0)quiet=setTimeout(()=>end(),600);
          };
          const limit=setTimeout(()=>end(new Error("replica still busy")),15000);
          const unsubscribe=useReplica.subscribe(check);
          check(useReplica.getState());
        });
      });
      const errors = [];
      if (process.env.WEB_SYNC_TRACE==="1") {
        const log=(event,...values)=>console.log("SYNC",Date.now(),event,...values);
        const replica=r=>new URL(r.url()).searchParams.get("replica")==="1";
        page.on("request",r=>{if(replica(r))log("start");else if(r.isNavigationRequest())log("navigate",new URL(r.url()).pathname.split("/")[1]);});
        page.on("requestfailed",r=>{if(replica(r))log("failure",r.failure()?.errorText);});
        page.on("requestfinished",r=>{if(replica(r))log("finished");});
        page.on("response",r=>{if(replica(r.request()))log("response",r.status());});
        page.on("pageerror",e=>log("pageerror",e.name,e.message.slice(-48)));
      }
      page.on("pageerror", e => errors.push(e.message));
      // 先走与云端相同的账号登录卡片，再切回本地测试令牌。
      await page.route("**/api/health", route => route.fulfill({ json: { ok: true, login: "oidc" } }), { times: 1 });
      await page.goto(dev.base + "/chat");
      const intro = page.locator(".login-card p");
      await intro.waitFor();
      await page.evaluate(() => document.fonts.ready);
      for (const width of [1366, 320]) {
        await page.setViewportSize({ width, height: 768 });
        const lines = await intro.evaluate(el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return Array.from(range.getClientRects(), rect => rect.width);
        });
        assert.equal(lines.length, width === 1366 ? 1 : 2, engine + " 登录提示行数 " + width);
        assert.ok(Math.min(...lines) >= Math.max(...lines) * 0.7, engine + " 登录提示末行过短");
      }
      await page.getByRole("button", { name: "使用访问令牌" }).click();
      await page.getByPlaceholder("访问令牌").fill(dev.token);
      await page.getByRole("button", { name: "进入" }).click();
      const input = page.locator(".composer textarea");
      await input.waitFor();
      await page.locator(".starters button").first().waitFor();
      await page.locator(".start-panel > img").evaluate(image => image.decode());
      await page.evaluate(async () => {
        await document.fonts.load('500 13px "Noto Sans SC Variable"', document.body.innerText);
        await document.fonts.ready;
      });
      // 在切换主题前关闭过渡，避免 WebKit 截到中间色或尚未隐藏的动态状态。
      if (process.env.WEB_SHOTS || process.env.WEB_BASELINE) {
        await page.addStyleTag({ content: `
          *, *::before, *::after { transition: none !important; animation: none !important; }
          .mtabs button:last-child svg, .conn, .conn * { visibility: hidden !important; }
        ` });
      }
      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        for (const colorScheme of ["light", "dark"]) {
          const label = `${engine}-${width}x${height}-${colorScheme}`;
          await page.emulateMedia({ colorScheme });
          await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, colorScheme);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          const clipping = await page.evaluate(() => {
            const selectors = ".start-panel > img,.composer,.starters button,.composer-bar button,.mtabs button";
            const bad = [...document.querySelectorAll(selectors)].filter(el => {
              const box = el.getBoundingClientRect();
              return box.width && (box.x < -1 || box.right > innerWidth + 1 || box.y < -1 || box.bottom > innerHeight + 1);
            }).map(el => el.className || el.textContent);
            if (document.documentElement.scrollWidth > innerWidth + 1) bad.push("viewport");
            const image = document.querySelector(".start-panel > img").getBoundingClientRect();
            if (innerHeight >= 768 && (!image.width || !image.height)) bad.push("welcome image");
            const gap = document.querySelector(".composer").getBoundingClientRect().top
              - document.querySelector(".starters").getBoundingClientRect().bottom;
            if (innerWidth > 820 && (gap < 0 || gap > 96)) bad.push("composer gap: " + gap);
            return bad;
          });
          assert.deepEqual(clipping, [], label);
          assert.equal(await page.locator(".mtabs").isVisible(), width <= 820, label);
          if (process.env.WEB_SHOTS || process.env.WEB_BASELINE) {
            const file = label + ".png";
            const shot = await page.screenshot({
              animations: "disabled", caret: "hide",
              path: process.env.WEB_SHOTS ? join(process.env.WEB_SHOTS, file) : undefined,
            });
            if (process.env.WEB_BASELINE && !(await matches(page, shot, readFileSync(join(process.env.WEB_BASELINE, file))))) failures.push(file);
          }
          console.log("✓", label);
        }
      }
      console.log("→", engine, "compact and expanded composer");
      const composer = page.locator(".convs-main .composer");
      const height = () => composer.evaluate(el => el.offsetHeight);
      for (const width of [320, 390, 1366]) {
        await page.setViewportSize({ width, height: 844 });
        await input.blur();
        await composer.locator(".composer-entry.compact").waitFor();
        // 跨越移动端断点后，等浏览器应用新的按钮尺寸再量高度。
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const compact = await height();
        assert.ok(compact <= 64, `${width}px 窗口下输入框和按钮应在同一行，实际高度 ${compact}px`);
        await input.tap();
        const focused = await height();
        assert.ok(focused > compact);
        await input.fill("首行");
        await input.press("Shift+Enter");
        await page.keyboard.insertText("第二行");
        const multiline = await height();
        assert.ok(multiline > focused);
        await input.blur();
        assert.equal(await height(), compact);
        assert.equal(await input.inputValue(), "首行\n第二行");
        await input.tap();
        assert.equal(await height(), multiline);
        assert.equal(await input.inputValue(), "首行\n第二行");
        await input.fill("");
      }
      // 只改变宽度，不再键入，输入框也要按新的折行数增高再缩小。
      await input.fill("这是一段会自动换行的文字。".repeat(3));
      const wide = await height();
      await page.setViewportSize({ width: 320, height: 844 });
      await page.waitForFunction(h => document.querySelector(".convs-main .composer").offsetHeight > h, wide);
      await page.setViewportSize({ width: 1366, height: 844 });
      await page.waitForFunction(h => document.querySelector(".convs-main .composer").offsetHeight === h, wide);
      await input.fill("");
      console.log("→", engine, "touch and draft persistence");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "提炼要点", exact: true }).tap();
      assert.match(await input.inputValue(), /总结/);
      // 再点别的快捷提示：换掉上一条，不叠在一起；自己打的字留着（#121）
      await page.getByRole("button", { name: "润色文字", exact: true }).tap();
      assert.equal(await input.inputValue(), "请保留原意，把下面这段话改得更简洁自然。\n");
      await input.pressSequentially("我的原文");
      await page.getByRole("button", { name: "安排今天", exact: true }).tap();
      assert.equal(await input.inputValue(), "帮我整理今天的任务，按优先级列出时间安排。\n我的原文");
      await input.fill("未发送草稿");
      await synced();
      await page.reload();
      await input.waitFor();
      assert.equal(await input.inputValue(), "未发送草稿");
      console.log("→", engine, "upload failure and retry");
      await page.route("**/api/attachments?*", r => r.fulfill({ status: 503, json: { error: "上传中断" } }), { times: 1 });
      await page.locator('.composer input[type=file]').setInputFiles(["a","b"].map(name => ({
        name: name + ".txt", mimeType: "text/plain", buffer: Buffer.from("test " + name),
      })));
      await page.locator(".draft.error").waitFor();
      const send = page.getByRole("button", { name: "发送", exact: true });
      assert.ok(await send.isDisabled());
      await page.locator(".draft.error button.btn").click();
      await page.waitForSelector(".composer button.circle.primary:enabled");
      assert.equal(await page.locator(".draft").count(), 2);
      await page.locator(".draft .icon-btn").first().click();
      await page.locator(".draft .icon-btn").first().click();
      await page.setViewportSize({ width: 844, height: 390 });
      assert.equal(await input.inputValue(), "未发送草稿");
      console.log("→", engine, "sync and settings navigation");
      await synced();
      await page.goto(dev.base + "/settings");
      await page.setViewportSize({ width: 320, height: 568 });
      await page.getByRole("tab",{name:"模型服务商"}).click();
      await page.locator("#settings-providers h2").first().waitFor();
      assert.equal(await page.getByRole("tab",{selected:true}).innerText(), "模型服务商");
      assert.equal(await page.evaluate(() => document.querySelector(".page").scrollWidth <= innerWidth + 1), true);
      console.log("✓", engine, "touch, draft, multiple attachments, retry, landscape, settings");
      await synced();
      if (engine === "chromium") {
        const { note } = await dev.api("PUT", "/notes/file", { path: "Web打印.md", baseRev: 0, content: "# Web PDF\n\n纯网页打印验证" });
        await page.setViewportSize({ width: 1366, height: 768 });
        await page.goto(dev.base + "/print/" + note.id);
        await page.waitForSelector(".print-bar button.primary:enabled");
        assert.match(await page.locator(".print-pages").innerText(), /纯网页打印验证/);
        const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
        assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
        assert.ok(pdf.length > 1000);
        console.log("✓ Web print preview + PDF", pdf.length);
      }
      // 窄屏笔记仍能看见标题和保存状态，工具栏不压住右侧按钮。切换大纲不修改正文。
      const { note: draft } = await dev.api("PUT", "/notes/file", {
        path: engine + "-春季阅读计划.md", baseRev: 0, content: "## 活动安排\n\n> 五月读书会\n\n## 书单\n\n- [ ] 准备书单",
      });
      await page.setViewportSize({ width: 320, height: 568 });
      await page.goto(dev.base + "/notes/" + draft.id);
      await page.locator(".note-editor .cm-quote").waitFor();
      await page.locator(".save-badge.saved").waitFor();
      assert.ok(await page.locator(".notes-crumb").evaluate(el => el.clientWidth > 55));
      const buttons = await page.locator(".format-bar .icon-btn:visible").evaluateAll(els => els.map(el => {
        const { left, right, width } = el.getBoundingClientRect();
        return { left, right, width, title: el.title };
      }));
      assert.ok(buttons.length >= 6);
      for (const [i, button] of buttons.entries()) {
        assert.ok(button.width >= 24 && button.left >= (buttons[i - 1]?.right ?? 0) - 0.5 && button.right <= 320,
          "工具栏按钮重叠或溢出 " + button.title);
      }
      await page.setViewportSize({ width: 1366, height: 768 });
      const heading = page.locator(".notes-outline").getByRole("button", { name: "书单" });
      await heading.click();
      await page.locator('.notes-outline button[aria-current="location"]').filter({ hasText: "书单" }).waitFor();
      assert.equal(await page.locator(".cm-content input[type=checkbox]").count(), 1);
      console.log("✓", engine, "compact save status, editor toolbar, outline");
      // 会话列表使用固定数据，附件通过真实的本地对象存储上传、下载。
      const id = crypto.randomUUID().toUpperCase();
      const content = Buffer.from("web file roundtrip");
      const uploaded = await page.request.put(dev.base + "/api/blobs/att/report.txt", {
        headers: { authorization: "Bearer " + dev.token }, data: content,
      });
      assert.ok(uploaded.ok());
      const { key } = await uploaded.json();
      const messages = Array.from({ length: 160 }, (_, i) => ({
        id: crypto.randomUUID().toUpperCase(), role: i % 2 ? "assistant" : "user", toolCalls: [],
        text: "Message " + i, createdAt: Date.now() + i,
      }));
      messages.at(-1).text = "## 结果\n\n| 名称 | 数据 |\n|---|---|\n| A | 42 |\n\n~~~txt\n" + "Wide ".repeat(100) + "\n~~~";
      messages.at(-1).files = [{ id: "test", filename: "report.txt", remoteKey: key, size: content.length }];
      const asked = [];
      let snapshotRun = null;
      await page.route(url => url.pathname === "/api/conversations/" + id, route => {
        const params = new URL(route.request().url()).searchParams;
        asked.push(params);
        return route.fulfill({ json: {
          conversation: { id, title: "历史对话", createdAt: Date.now(), updatedAt: Date.now() },
          messages: params.get("limit") === "1" ? messages.slice(-1) : messages, run: snapshotRun,
        } });
      });
      await synced();
      await page.goto(dev.base + "/c/" + id);
      await page.locator(".md-table").waitFor();
      // 详情按页取：第一页只带条数，不带往前翻的位置
      assert.ok(asked.length > 0 && asked.every(q => q.get("limit") === "200" && !q.has("before")), asked.join(" "));
      // The initial 64 messages alternate between user and assistant.
      // Only user messages have a .bubble. Verify both ends of the page.
      const bubbles = page.locator(".convs-main .chat .bubble");
      assert.equal(await bubbles.count(), 32);
      assert.equal(await page.locator(".convs-main .chat .msg-assistant").count(), 32);
      assert.equal(await bubbles.first().textContent(), "Message 96");
      assert.equal(await bubbles.last().textContent(), "Message 158");
      assert.ok(await page.locator(".convs-main .chat").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      const chat = page.locator(".convs-main .chat");
      const jump = chat.getByRole("button", { name: "回到最新消息" });
      await chat.evaluate(el => { el.scrollTop = 0; });
      const earlier = chat.locator(".more-rows");
      await earlier.click();
      await earlier.waitFor({state:"detached"});
      assert.equal(await bubbles.count(), 80);
      assert.equal(await chat.locator(".msg-assistant").count(), 80);
      assert.equal(await bubbles.first().textContent(), "Message 0");
      assert.equal(await bubbles.last().textContent(), "Message 158");
      await jump.click();
      await jump.waitFor({ state: "hidden" });
      assert.ok(await chat.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop < 2));
      const wrap = chat.getByRole("button", { name: "代码自动换行" });
      const code = chat.locator(".md-code-body");
      const source = await code.textContent();
      await wrap.click();
      assert.equal(await wrap.getAttribute("aria-pressed"), "true");
      assert.ok(await code.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      assert.equal(await code.textContent(), source);
      await wrap.click();
      assert.equal(await wrap.getAttribute("aria-pressed"), "false");
      // 模拟剪贴板权限被拒，页面须显示手动复制提示，不能抛出未捕获的异常。
      await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) },
      }));
      await chat.getByRole("button", { name: "复制代码" }).click();
      await chat.locator(".md-code .copy-status.failed").waitFor();
      await chat.locator(".msg-tools").last().getByRole("button", { name: "复制", exact: true }).click();
      await chat.locator(".msg-tools .copy-status.failed").waitFor();
      console.log("✓", engine, "jump to latest, wrap code, denied clipboard");
      const downloaded = page.waitForEvent("download");
      await page.locator(".file-card").click();
      const download = await downloaded;
      assert.equal(download.suggestedFilename(), "report.txt");
      assert.deepEqual(readFileSync(await download.path()), content);
      console.log("✓", engine, "160 messages, Markdown table, wide code, download");
      // Inject a real store run, a streaming answer and a lost terminal push.
      // The first 24px of an upward gesture used to be swallowed by the 80px
      // auto-follow threshold on the next layout commit.
      const live = { id: crypto.randomUUID(), role: "assistant", text: "", reasoning: "正在分析", toolCalls: [], createdAt: Date.now() };
      snapshotRun = { convId: id, logId: crypto.randomUUID(), state: "running", status: "思考中…", step: 0, pending: [], calls: [], results: {}, queued: [], updatedAt: Date.now(), trigger: "user" };
      messages.push(live);
      await page.evaluate(async ({ id, live, run }) => {
        const { useStore } = await import("/web/lib/store.ts");
        useStore.getState().upsertMessage(id, live);
        useStore.getState().setRun(id, run);
      }, { id, live, run: snapshotRun });
      await page.getByRole("button", { name: "停止", exact: true }).waitFor();
      await chat.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const before = await chat.evaluate(el => el.scrollTop);
      await page.evaluate(async ({ id, live }) => {
        const { useStore } = await import("/web/lib/store.ts");
        const el = document.querySelector(".convs-main .chat");
        el.scrollTop -= 24;
        el.dispatchEvent(new Event("scroll"));
        useStore.getState().upsertMessage(id, { ...live, text: "流式正文\n\n".repeat(60) });
      }, { id, live });
      await jump.waitFor({ state: "visible" });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.ok(await chat.evaluate((el, top) => el.scrollTop <= top - 12, before), "streaming must not pull history back to bottom");
      await jump.click();
      await jump.waitFor({ state: "hidden" });
      assert.ok(await chat.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop < 2));
      // No terminal WS event: only the authoritative REST snapshot changes.
      messages[messages.length - 1] = { ...live, text: "最终回答", reasoning: null };
      snapshotRun = null;
      await page.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden", timeout: 20000 });
      assert.ok(asked.some(q => q.get("limit") === "1"), "active run must be reconciled");
      // Send the next message while the client still believes a previous run
      // is active. The server accepts it directly; no WebSocket events arrive.
      const staleRun = { convId: id, logId: crypto.randomUUID(), state: "running", status: "思考中…", step: 0, pending: [], calls: [], results: {}, queued: [], updatedAt: Date.now(), trigger: "user" };
      await page.evaluate(async ({ id, run }) => {
        const { useStore } = await import("/web/lib/store.ts");
        useStore.getState().setRun(id, run);
      }, { id, run: staleRun });
      let posts = 0;
      await page.route(url => url.pathname === "/api/conversations/" + id + "/send", route => {
        posts++;
        const { message } = route.request().postDataJSON();
        messages.push(message, { ...live, id: crypto.randomUUID(), text: "第二轮最终回答", reasoning: null });
        return route.fulfill({ json: { ok: true } });
      });
      await input.fill("下一条消息");
      assert.ok(await page.getByRole("button", { name: "发送", exact: true }).isEnabled());
      await input.press("Enter");
      await chat.getByText("第二轮最终回答", { exact: true }).waitFor();
      await page.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
      assert.equal(posts, 1);
      assert.equal(await chat.getByText("下一条消息", { exact: true }).count(), 1);
      assert.equal(await chat.getByText("等助理这一步做完后插入", { exact: true }).count(), 0);
      // A REST detail request started before a reconnect snapshot must not
      // resurrect a run that the newer snapshot cleared.
      const stale = await page.evaluate(async ({ id, run, messages }) => {
        const { useStore } = await import("/web/lib/store.ts");
        const { API } = await import("/web/lib/api.ts");
        const original = API.conversationPage;
        let release;
        API.conversationPage = () => new Promise(resolve => { release = resolve; });
        try {
          useStore.getState().setRun(id, run);
          const pending = useStore.getState().loadConversation(id);
          useStore.getState().setRuns([]);
          release({ conversation: { id, title: "历史对话" }, messages, run });
          await pending;
          return useStore.getState().runs[id];
        } finally { API.conversationPage = original; }
      }, { id, run: staleRun, messages });
      assert.equal(stale, null);
      console.log("✓", engine, "streaming scroll, lost terminal run event, direct follow-up and stale REST recovery");
      assert.deepEqual(errors, []);
    } catch (e) {
      console.error(engine, e);
      failures.push(engine);
    } finally { await browser.close(); }
  }
  assert.deepEqual(failures, []);
} finally { dev.stop(); }
