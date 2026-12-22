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
        import { MessageList, sendChat } from "/web/ui/Chat";
        import { useStore } from "/web/lib/store";
        import { sync } from "/web/lib/sync";
        import { API } from "/web/lib/api";
        import "/web/styles.css";
        const root = createRoot(document.getElementById("root"));
        const run = { convId: "c", pending: [], status: "思考中…" };
        const user = { role: "user", id: "u", text: "原来的消息".repeat(200), toolCalls: [] };
        window.render = n => root.render(createElement(MessageList, {
          id: "c", run, messages: [user, { role: "assistant", id: "a", text: "回复".repeat(n), reasoning: "思考中".repeat(n), toolCalls: [] }]
        }));
        window.renderRun = (run, messages) => root.render(createElement(MessageList, { id: "c", run, messages }));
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
    console.log("通过：分步显示工具结果、上滑暂停、回底跟随、重连后结束事件优先、第二条消息直接发送");
  } finally { await browser.close(); }
} finally { await server.close(); }
