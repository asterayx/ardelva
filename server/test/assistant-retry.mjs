// 手机选区改写，首次请求明确失败，重发后模拟丢失推送、只从历史记录取到结果。
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";
const dev = await startDevServer(18838, "assistant-retry", {}, "PERSONAL_STORAGE=server\n");
let browser;
try {
  const { note } = await dev.api("PUT", "/notes/file", { path: "天气.md", baseRev: 0, content: "今天阴天。" });
  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(15000);
  const errors = [], sent = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(dev.base + "/notes/" + note.id);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  const editor = page.locator(".cm-content[contenteditable=true]").first();
  await editor.waitFor();
  await page.route("**/api/conversations/*/send", async route => {
    const { message } = route.request().postDataJSON();
    sent.push(message);
    if (sent.length === 1) return route.fulfill({ status: 409, json: { error: "请重试" } });
    const url = route.request().url().slice(0, -5);
    const reply = { ...message, role: "assistant", noteEditFor: message.id, text: "晴朗", id: crypto.randomUUID(), context: null };
    await page.route(url, r => r.fulfill({ json: {
      conversation: { id: url.split("/").pop(), title: "改写" }, messages: [message, reply], run: null,
    } }));
    return route.fulfill({ json: { ok: true } });
  });
  await editor.focus();
  for (const key of ["Home", "ArrowRight", "ArrowRight", "Shift+ArrowRight", "Shift+ArrowRight", "Control+j"]) await page.keyboard.press(key);
  const composer = page.locator(".agent-panel textarea").first();
  await composer.fill("改成晴朗");
  await composer.press("Enter");
  await page.getByRole("button", { name: "重新发送", exact: true }).click();
  await editor.locator(".cm-line", { hasText: "今天晴朗。" }).waitFor();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].id, sent[1].id);
  assert.equal(sent[0].context.selection, "阴天");
  assert.equal(await composer.inputValue(), "");
  assert.deepEqual(errors, []);
  console.log("✓ 手机选区改写、手动重发复用 ID、漏推送后自动写回");
} finally { await browser?.close(); dev.stop(); }
