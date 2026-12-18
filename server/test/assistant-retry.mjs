// 手机选区改写，首次请求明确失败，重发后模拟丢失推送、只从历史记录取到结果。
import assert from "node:assert/strict";
import { webkit } from "playwright";
import { launchBrowser, startDevServer } from "./embed/host.mjs";
const dev = await startDevServer(18838, "assistant-retry", {}, "PERSONAL_STORAGE=sync\n");
let browser;
try {
  const { note } = await dev.api("PUT", "/notes/file", { path: "天气.md", baseRev: 0, content: "今天阴天。" });
  browser = process.env.WEB_ENGINES === "webkit" ? await webkit.launch() : await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(15000);
  const errors = [], sent = [];
  let convId;
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(dev.base + "/notes/" + note.id);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  const editor = page.locator(".cm-content[contenteditable=true]").first();
  await editor.waitFor();
  await page.route("**/api/conversations/*/send", async route => {
    const { message } = route.request().postDataJSON();
    assert.equal(JSON.parse(route.request().headers()["x-ardelva-revisions"])[note.id], 1);
    sent.push(message);
    if (sent.length === 1) return route.fulfill({ status: 409, json: { error: "请重试" } });
    const url = route.request().url().slice(0, -5);
    convId = url.split("/").pop();
    const reply = { ...message, role: "assistant", noteEditFor: message.id, text: "晴朗", id: crypto.randomUUID(), context: null };
    await page.route(url, r => r.fulfill({ json: {
      conversation: { id: url.split("/").pop(), title: "改写" }, messages: [message, reply], run: null,
    } }));
    return route.fulfill({ json: { ok: true } });
  });
  await editor.focus();
  for (const key of ["Home", "ArrowRight", "ArrowRight", "Shift+ArrowRight", "Shift+ArrowRight"]) await page.keyboard.press(key);
  const icon = page.locator(".cm-selbar-btn.ai");
  assert.equal(await icon.innerText(), "✦");
  await icon.click();
  const composer = page.locator(".agent-panel textarea").first();
  await composer.fill("改成晴朗");
  // 把发送超时缩到 500ms，让同步比发送预算慢，实际 POST 仍应有完整预算。
  await page.evaluate(() => {
    const timer = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => timer(fn, ms === 20000 ? 500 : ms, ...args);
  });
  let syncs = 0;
  await page.route("**/api/notes?since=*", async route => {
    syncs++;
    await new Promise(resolve => setTimeout(resolve, 750));
    await route.continue();
  });
  // 有真实的本机待上传更改时仍须先完成同步。
  await page.evaluate(async () => {
    const { api } = await import("/web/lib/api.ts");
    await api("PUT", "/notes/file", { path: "本机待上传.md", baseRev: 0, content: "待上传" });
  });
  await composer.press("Enter");
  await page.getByRole("button", { name: "重新发送", exact: true }).evaluate(btn => {
    btn.click();
    btn.click();
  });
  await editor.locator(".cm-line", { hasText: "今天晴朗。" }).waitFor();
  assert.ok(syncs > 0);
  // 已经写入历史的消息再点重发，应直接恢复，不再 POST。
  const restored = await page.evaluate(async ([id, message]) => {
    const { API } = await import("/web/lib/api.ts");
    let reply;
    await API.send(id, message, undefined, tail => { reply = tail.at(-1).text; }, true);
    return reply;
  }, [convId, sent[0]]);
  assert.equal(restored, "晴朗");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].id, sent[1].id);
  assert.equal(sent[0].context.selection, "阴天");
  assert.equal(await composer.inputValue(), "");
  await page.unroute("**/api/conversations/*/send");
  // 上一轮仍在运行时，服务器的忙碌响应应安静排队。普通版本冲突仍由上面的测试覆盖。
  const busyId = crypto.randomUUID().toUpperCase();
  const busyUrl = dev.base + "/api/conversations/" + busyId;
  const posts = [];
  let running = true;
  await page.route(busyUrl, r => r.fulfill({ json: {
    conversation: { id: busyId, title: "上一轮" }, messages: [],
    run: running ? { convId: busyId, queued: [] } : null,
  } }));
  await page.route(busyUrl + "/send", r => {
    posts.push(r.request().postDataJSON().message.id);
    return r.fulfill(running
      ? { status: 409, json: { code: "conversation_busy", error: "请等当前笔记回答结束后再发送" } }
      : { json: { ok: true } });
  });
  await page.evaluate(async ([convId, base]) => {
    const { deliver, useOutbox } = await import("/web/lib/outbox.ts");
    window.testOutbox = useOutbox;
    const message = { ...base, id: crypto.randomUUID(), text: "测试" };
    const item = { convId, message, fresh: false };
    window.pendingSend = Promise.all([deliver(item), deliver(item)]);
  }, [busyId, sent[0]]);
  await page.waitForFunction(id => window.testOutbox.getState().items.some(e => e.convId === id && e.waiting && !e.error), busyId);
  assert.equal(posts.length, 1);
  running = false;
  assert.equal((await page.evaluate(() => window.pendingSend))[0], true);
  assert.equal(posts.length, 2);
  assert.equal(posts[0], posts[1]);
  // 两条独立的失败消息只提供一个重试入口。连点不会重复发送或越过前一条。
  const groupId = crypto.randomUUID().toUpperCase();
  await dev.api("POST", "/conversations", { id: groupId, title: "有两条待发送" });
  await page.goto(dev.base + "/c/" + groupId);
  await page.locator(".composer textarea").first().waitFor();
  const sequence = [];
  const received = [];
  const groupUrl = dev.base + "/api/conversations/" + groupId;
  await page.route(groupUrl, route => route.fulfill({ json: {
    conversation: { id: groupId, title: "有两条待发送" }, messages: received, run: null,
  } }));
  await page.route(groupUrl+"/send", async route => {
    const {message} = route.request().postDataJSON();
    sequence.push(message.text);
    if (message.text === "第二条" && received.length === 0) throw Error("发送顺序错误");
    await new Promise(resolve => setTimeout(resolve,100));
    received.push(message);
    return route.fulfill({json:{ok:true}});
  });
  await page.evaluate(async ([convId,base]) => {
    const {failedMessage,useOutbox} = await import("/web/lib/outbox.ts");
    window.testOutbox = useOutbox;
    for (const text of ["第一条","第二条"]) {
      failedMessage({ convId, message: {...base, text, id:crypto.randomUUID(), context:null}, fresh:false }, Error("网络异常"));
    }
  }, [groupId,sent[0]]);
  const groupRetry=page.getByRole("button",{name:"按顺序重发",exact:true});
  await groupRetry.waitFor();
  assert.equal(await page.locator(".send-error").count(),1);
  await groupRetry.evaluate(button=>{button.click(); button.click();});
  await page.waitForFunction(()=>!window.testOutbox.getState().items.length);
  assert.deepEqual(sequence,["第一条","第二条"]);
  assert.equal(await page.locator(".send-error").count(),0);
  console.log("✓ 忙碌时自动排队，重复点击只按原顺序重试一次");
  assert.deepEqual(errors, []);
  console.log("✓ 手机选区改写、手动重发复用 ID、漏推送后自动写回");
} finally { await browser?.close(); dev.stop(); }
