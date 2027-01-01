// npm 依赖和 Playwright Chromium 就绪后运行 node test/chat-e2e.mjs。不需要模型或账号。
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({ configFile: false, server: { host: "127.0.0.1", port: 0, hmr: false } });
try {
  await server.listen();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, locale: "zh-CN" });
    page.on("pageerror", console.error);
    const html = await server.transformIndexHtml("/chat.html", `
      <div id="root" style="display:flex;flex-direction:column;height:600px"></div>
      <script type="module">
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { Composer, MessageList, sendChat } from "/web/ui/Chat";
        import { useStore } from "/web/lib/store";
        import { sync } from "/web/lib/sync";
        import { API } from "/web/lib/api";
        import { RUN_CHECK } from "/web/lib/outbox";
        import "/web/styles.css";
        const root = createRoot(document.getElementById("root"));
        const run = { convId: "c", pending: [], status: "思考中…" };
        const user = { role: "user", id: "u", text: "原来的消息".repeat(200), toolCalls: [] };
        window.render = n => root.render(createElement(MessageList, {
          id: "c", run, messages: [user, { role: "assistant", id: "a", text: "回复".repeat(n), reasoning: "思考中".repeat(n), toolCalls: [] }]
        }));
        window.renderRun = (run, messages, id = "c") => root.render(createElement(MessageList, { id, run, messages }));
        window.renderComposer = (running = false) => root.render(createElement("div", { className: "convs-main", style: { display: "flex", flexDirection: "column", flex: 1, justifyContent: "flex-end" } },
          createElement(Composer, { running, onSend: async () => undefined, onStop: () => undefined })));
        RUN_CHECK.every = 100;
        Object.assign(window, { useStore, sync, API, run, sendChat });
        render(10);
      </script>`);
    await page.route("**/chat.html", route => route.fulfill({ contentType: "text/html", body: html }));
    await page.route("**/api/**", route => route.fulfill({ json: [] }));
    await page.goto(server.resolvedUrls.local[0] + "chat.html");
    const chat = page.locator(".chat");
    const gap = () => chat.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    const stream = () => page.evaluate(async () => {
      for (let n = 20; n <= 180; n += 10) {
        window.render(n);
        await new Promise(requestAnimationFrame);
      }
      await new Promise(requestAnimationFrame);
    });
    const top = await chat.evaluate(el => el.scrollTop -= 24);
    assert.ok(top > 0);
    await stream();
    assert.equal(await chat.evaluate(el => el.scrollTop), top);
    await chat.evaluate(el => el.scrollTop = el.scrollHeight);
    await page.waitForTimeout(50);
    await stream();
    assert.ok(await gap() <= 1);

    // 在底部展开长思考，再收到流式内容，仍能停在展开的位置。
    await page.evaluate(() => window.render(90));
    const summary = page.locator("details.chat-process summary");
    await page.evaluate(() => { window.run.status = "已识别 4/12 张图片…"; window.render(90); });
    await summary.getByText("已识别 4/12 张图片…").waitFor();
    await summary.click();
    await page.locator(".chat-process [role=status]").getByText("已识别 4/12 张图片…").waitFor();
    await page.locator(".process-text").waitFor();
    await page.waitForTimeout(100);
    assert.ok(await gap() > 50, "展开时不能直接跳到长思考的末尾");
    const reading = await chat.evaluate(el => el.scrollTop);
    await page.evaluate(() => window.render(200));
    await page.waitForTimeout(100);
    assert.equal(await chat.evaluate(el => el.scrollTop), reading);
    await summary.click();

    const result = await page.evaluate(async () => {
      const { API, sync, useStore, run, sendChat } = window;
      const list = Promise.withResolvers(), detail = Promise.withResolvers();
      API.conversationsPage = () => list.promise;
      API.conversationPage = () => detail.promise;
      API.send = async () => ({ ok: true });
      sync.openConversation = "c";
      sync.handle({ type: "hello_ack", resync: true, seq: 10, runs: [run] });
      sync.handle({ type: "run", seq: 11, convId: "c", run: null });
      const conversation = { id: "c", title: "test", updatedAt: 1 };
      detail.resolve({ conversation, messages: [], run });
      list.resolve({ conversations: [{ ...conversation, run, preview: "" }], next: null });
      await new Promise(resolve => setTimeout(resolve, 0));
      await sendChat({ id: "c", text: "第二段", attachments: [] });
      const s = useStore.getState();
      return [s.runs.c, s.conversations[0].run, s.messages.c.at(-1)?.text];
    });
    assert.deepEqual(result, [null, null, "第二段"]);
    // 连接没断但漏收了结束事件：开着的对话定时向服务器核对
    const checked = await page.evaluate(async () => {
      const { API, useStore, run } = window;
      const conversation = { id: "c", title: "test", updatedAt: 1 };
      const answer = { role: "assistant", id: "done", text: "最后的回答", toolCalls: [] };
      const limits = [];
      let remote = run;
      API.conversationPage = async (_id, limit) => { limits.push(limit); return { conversation, messages: remote ? [] : [answer], run: remote }; };
      useStore.getState().setRun("c", run);
      await new Promise(resolve => setTimeout(resolve, 350));
      const live = [!!useStore.getState().runs.c, limits.length > 0, limits.every(n => n === 1)];
      remote = null;
      await new Promise(resolve => setTimeout(resolve, 350));
      const s = useStore.getState(), asked = limits.length;
      await new Promise(resolve => setTimeout(resolve, 350));
      return { live, run: s.runs.c, last: s.messages.c.at(-1)?.text, full: limits.some(n => n > 1), quiet: limits.length === asked };
    });
    assert.deepEqual(checked, { live: [true, true, true], run: null, last: "最后的回答", full: true, quiet: true });

    // 一步里的几个调用：先完成的不再转圈，等确认的写明，都不等最慢的那个
    await page.evaluate(() => {
      const { useStore, run } = window;
      const calls = ["done", "ask", "busy"].map(id => ({ id, name: "http_request", arguments: JSON.stringify({ url: "https://" + id + ".example/" }) }));
      window.renderRun({ ...run, state: "running", calls, results: { done: { text: "拿到的结果", isError: false } },
        pending: [{ callId: "ask", kind: "approval", name: "http_request", arguments: "{}", detail: "" }] },
        [{ role: "user", id: "u2", text: "抓取", toolCalls: [] }, { role: "assistant", id: "a2", text: "先抓取", toolCalls: calls }]);
    });
    const step = page.locator("details.chat-process");
    await step.locator("summary").getByText("需要你确认").waitFor();
    await step.locator("summary").click();
    const line = host => step.locator(".tool-line", { hasText: host });
    await line("busy.example").waitFor();
    assert.deepEqual(await Promise.all(["done", "ask", "busy"].map(h => line(h + ".example").locator(".spin").count())), [0, 0, 1]);
    assert.match(await line("ask.example").innerText(), /需要你确认/);
    await line("done.example").locator("button").click();
    assert.match(await line("done.example").innerText(), /拿到的结果/);
    const card = page.locator(".call-card");
    await page.evaluate(() => {
      window.API.approve = async () => { throw new Error("503"); };
      window.API.conversationPage = async () => { throw new Error("offline"); };
    });
    await card.getByText("拒绝").click();
    await card.getByText("刷新", { exact: true }).waitFor();
    assert.equal(await card.getByText("允许", { exact: true }).count(), 0);
    await page.evaluate(() => {
      window.API.conversationPage = async () => ({ conversation: { id: "c" }, messages: [], run: window.run });
    });
    await card.getByText("刷新", { exact: true }).click();
    await card.getByText(/仍在等待/).waitFor();
    await page.evaluate(() => { window.API.approve = async () => ({}); });
    await card.getByText("允许", { exact: true }).click();
    await card.waitFor({ state: "hidden" });
    for (const [convId, logId] of [["d", "1"], ["d", "2"]]) {
      await page.evaluate(({convId, logId}) => window.renderRun({ ...window.run, convId, logId,
        pending: [{ callId: "ask", name: "http_request", kind: "approval" }] },
        [{ role: "user", id: "u3", text: "继续", toolCalls: [] }]), {convId, logId});
      await card.getByText("拒绝").click();
      await card.waitFor({ state: "hidden" });
    }
    // 生成的 .md：点卡片按排版显示，引用的 SVG 在原位；回复里编出来的 PDF 路径不是链接，写对文件名的能打开
    await page.evaluate(() => {
      const { API } = window;
      const blobs = {
        md: new Blob(["# 译文标题\n\n第一段 **加粗**\n\n![流程图](图1.svg)\n\n第二段"], { type: "text/markdown" }),
        svg: new Blob(['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20" width="400" height="200"><rect width="40" height="20" fill="#7aa"/></svg>'], { type: "image/svg+xml" }),
      };
      API.blob = async key => blobs[key];
      const file = (id, filename, remoteKey) => ({ id, filename, size: 100, remoteKey });
      window.renderRun(null, [
        { role: "user", id: "u4", text: "翻译成 md，图片做成 svg", toolCalls: [] },
        { role: "assistant", id: "a4", text: "", toolCalls: [{ id: "f1", name: "create_file", arguments: "{}" }] },
        { role: "tool", id: "t4", toolCallId: "f1", toolName: "create_file", text: "已生成", toolCalls: [], files: [file("S", "图1.svg", "svg"), file("M", "译文.md", "md")] },
        { role: "assistant", id: "a5", text: "已生成 [译文](sandbox:/mnt/data/译文.md)，另见 [PDF 版](output/译文.pdf)。", toolCalls: [] },
      ]);
    });
    const answer = page.locator(".msg-assistant", { hasText: "PDF 版" });
    await answer.waitFor();
    assert.deepEqual(await answer.locator("a").allInnerTexts(), ["译文"]);
    const doc = page.getByRole("dialog", { name: "译文.md" });
    for (const open of [page.locator(".file-card", { hasText: "译文.md" }), answer.locator("a")]) {
      await open.click();
      await doc.getByRole("heading", { name: "译文标题" }).waitFor();
      assert.equal(await doc.locator("strong").innerText(), "加粗");
      const order = await doc.locator(".md").evaluate(el => [...el.querySelectorAll("p")].map(p => p.querySelector("img") ? "图" : p.textContent));
      assert.deepEqual(order, ["第一段 加粗", "图", "第二段"]);
      await doc.locator("img").evaluate(i => i.decode());
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
      await doc.locator("img").click();
      await page.locator(".lightbox").click();
      await doc.getByRole("button", { name: "关闭" }).click();
      await doc.waitFor({ state: "hidden" });
    }
    // 发送中（prepare + 请求在途 + 收到带 run 的回执）不能误闪「重试」；明确出错时立即显示「重试」
    const retryStates = await page.evaluate(async () => {
      const { API, useStore, sendChat } = window;
      const prep = Promise.withResolvers();
      const sendReq = Promise.withResolvers();
      const startedRun = { convId: "c-retry", state: "running", step: 0, tainted: false, status: "准备中…", pending: [], calls: [], results: {}, updatedAt: Date.now() };
      API.send = () => sendReq.promise;
      const syncRender = () => {
        const s = useStore.getState();
        window.renderRun(s.runs["c-retry"] ?? null, s.messages["c-retry"] ?? [], "c-retry");
      };
      useStore.setState(s => ({ messages: { ...s.messages, "c-retry": [] }, runs: { ...s.runs, "c-retry": null } }));
      const unsub = useStore.subscribe(syncRender);
      try {
        const sending = sendChat({
          id: "c-retry", text: "讲一下赵一荻", attachments: [], effort: null,
          prepare: () => prep.promise,
        });
        syncRender();
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        const duringPrepare = document.querySelectorAll(".run-retry").length;
        const workingDuringPrepare = document.querySelectorAll(".working").length;
        prep.resolve(undefined);
        await new Promise(r => setTimeout(r, 20));
        syncRender();
        await new Promise(requestAnimationFrame);
        const duringSend = document.querySelectorAll(".run-retry").length;
        const workingDuringSend = document.querySelectorAll(".working").length;
        sendReq.resolve({ ok: true, run: startedRun });
        await sending;
        syncRender();
        await new Promise(requestAnimationFrame);
        const afterReceipt = document.querySelectorAll(".run-retry").length;
        const hasRun = !!useStore.getState().runs["c-retry"];
        // 出错后应立即出现「重试」
        useStore.setState(s => ({
          runs: { ...s.runs, "c-retry": null },
          messages: {
            ...s.messages,
            "c-retry": [
              ...(s.messages["c-retry"] ?? []),
              { id: "err-1", role: "assistant", text: "请求失败", isNote: true, noteKind: "error", toolCalls: [], isError: true, createdAt: Date.now() },
            ],
          },
        }));
        syncRender();
        await new Promise(requestAnimationFrame);
        const afterError = document.querySelectorAll(".run-retry").length;
        return { duringPrepare, workingDuringPrepare, duringSend, workingDuringSend, afterReceipt, hasRun, afterError };
      } finally {
        unsub();
      }
    });
    assert.deepEqual(retryStates, { duringPrepare: 0, workingDuringPrepare: 1, duringSend: 0, workingDuringSend: 1, afterReceipt: 0, hasRun: true, afterError: 1 });

    // 窄屏展开输入（同时显示思考强度 + 执行模式 + 语音 + 停止/发送按钮）时，所有按钮和下拉菜单均不能超出边框或视口
    await page.evaluate(() => {
      window.API.config = async () => ({
        config: {
          selectedProviderID: "p1",
          providers: [{ id: "p1", kind: "openai", name: "Test", model: "o3", effort: "medium" }],
          settings: {},
        },
      });
      window.useStore.setState(s => ({ configVersion: s.configVersion + 1 }));
    });
    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(() => window.renderComposer(true));
      await page.locator(".composer .effort-btn").nth(1).waitFor();
      const ta = page.locator(".composer textarea");
      await ta.tap();
      await ta.fill("讲一下赵一荻");
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const overflow = await page.evaluate(() => {
        const comp = document.querySelector(".composer");
        const box = comp.getBoundingClientRect();
        return [...comp.querySelectorAll(".composer-bar button")].filter(b => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && (r.left < box.left - 1 || r.right > box.right + 1 || r.right > innerWidth + 1);
        }).map(b => b.getAttribute("aria-label") || b.title || b.className);
      });
      assert.deepEqual(overflow, [], `${width}px 展开输入且运行中时按钮不能超出边框或视口`);
      await page.locator(".composer .effort-btn").nth(1).click();
      const menuOverflow = await page.evaluate(() => {
        const m = document.querySelector(".effort-menu")?.getBoundingClientRect();
        return m ? { left: m.left, right: m.right, innerWidth } : null;
      });
      assert.ok(menuOverflow && menuOverflow.left >= -1 && menuOverflow.right <= menuOverflow.innerWidth + 1, `${width}px 执行模式菜单不能超出视口`);
      await page.keyboard.press("Escape");
    }
    console.log("通过：上滑暂停、回底跟随、重连后结束事件优先、第二条消息直接发送、漏收结束事件后恢复、分步显示工具结果、.md 按排版显示、发送过程不误闪重试、窄屏展开输入框不裁切按钮");
  } finally { await browser.close(); }
} finally { await server.close(); }
