// 团队聊天的主要用法（真实 Chromium + 真实 Worker / DO）：
// 1. 选一个人就是私聊，选多个人就是群聊，群名可以不填；对方在收到第一条消息之前看不到空会话
// 2. 搜索框能直接找到还没聊过的同事；从私聊添加成员会另建群聊
// 3. 发送后立刻上屏、可以接着写下一条；失败时留在会话里，能重试
// 4. 输入法选字的回车不发送；点搜索结果跳到那条消息
// 5. 手机上长按消息出菜单，不摆一排按钮
// 6. App 里（window.ardelvaTeamEmbed）不显示网页自己的底部图标，把未读数告诉 App，切走时不标已读
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const OWNER = "team-ux-owner-token", BOB = "team-ux-bob-token", CAROL = "team-ux-carol-token";
const dev = await startDevServer(19251, OWNER, { [BOB]: "bob", [CAROL]: "carol" },
  "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=sync\n");
const api = async (token, method, path, body) => {
  const res = await fetch(`${dev.base}/api${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

let browser;
try {
  const { org } = await api(OWNER, "POST", "/orgs", { name: "团队聊天测试" });
  const link = await api(OWNER, "POST", `/o/${org.id}/invite-links`, { days: 7, maxUses: 5 });
  for (const token of [BOB, CAROL]) await api(token, "POST", "/orgs/join", { code: link.code });
  const channelsOf = async token => (await api(token, "GET", `/o/${org.id}/im/channels`)).channels;

  browser = await launchBrowser();
  const open = async (token, path, options = {}, init) => {
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 }, ...options });
    if (init) await context.addInitScript(init);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(dev.base + path);
    await page.getByPlaceholder("访问令牌").fill(token);
    await page.getByRole("button", { name: "进入", exact: true }).click();
    return page;
  };
  const feed = page => page.locator(".team-feed");
  const composer = page => page.locator(".team-composer textarea:not([disabled])");

  // 1. 选一个人 → 私聊
  const page = await open(OWNER, `/team/${org.id}`);
  await page.getByRole("button", { name: "发起聊天" }).first().click();
  await page.getByRole("option", { name: "bob" }).click();
  await page.getByRole("button", { name: "开始聊天" }).click();
  await composer(page).waitFor();
  const dm = (await channelsOf(BOB)).find(c => c.kind === "dm");
  assert.ok(dm, "私聊已建立");
  const bob = await open(BOB, `/team/${org.id}`);
  await bob.getByText("还没有会话").waitFor();
  assert.equal(await bob.locator(`a[href$="${dm.id}"]`).count(), 0, "一句话还没说的私聊不出现在对方的列表里");

  // 3. 立刻上屏：服务器还没回答时输入框已清空、能接着写
  const sendUrl = `**/im/channels/${dm.id}/messages`;
  let release; const gate = new Promise(r => { release = r; });
  const sent = [];
  await page.route(sendUrl, async route => {
    if (route.request().method() !== "POST") return route.continue();
    sent.push(route.request().postDataJSON().content);
    await gate; await route.continue();
  });
  for (const text of ["第一条", "第二条"]) { await composer(page).fill(text); await composer(page).press("Enter"); }
  await page.waitForFunction(() => document.querySelectorAll(".team-msg.outgoing").length === 2);
  assert.equal(await composer(page).inputValue(), "");
  assert.deepEqual(sent, ["第一条"], "同一会话按顺序一条条发");
  release();
  await page.waitForFunction(() => !document.querySelector(".team-msg.outgoing"));
  assert.deepEqual((await api(BOB, "GET", `/o/${org.id}/im/channels/${dm.id}/state`)).messages.filter(m => m.kind === "text").map(m => m.content), ["第一条", "第二条"]);
  await page.unroute(sendUrl);
  await bob.locator(`.team-home a[href$="${dm.id}"]`).waitFor();

  // 失败：留在会话里，重试后只有一条
  await page.route(sendUrl, route => route.request().method() === "POST" ? route.abort() : route.continue());
  await composer(page).fill("断网时发的"); await composer(page).press("Enter");
  await feed(page).getByText("没有发出去").waitFor();
  await page.unroute(sendUrl);
  await feed(page).getByRole("button", { name: "重试" }).click();
  await page.waitForFunction(() => !document.querySelector(".team-msg.outgoing"));
  assert.equal(await feed(page).getByText("断网时发的").count(), 1);

  // 4. 输入法：WebKit 选字结束后的回车是 keyCode 229
  await composer(page).fill("nihao");
  await composer(page).evaluate(el => {
    const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(e, "keyCode", { get: () => 229 });
    el.dispatchEvent(e);
  });
  await page.waitForTimeout(200);
  assert.equal(await composer(page).inputValue(), "nihao", "选字的回车不发送");
  await composer(page).fill("");

  // 搜索结果能跳过去（那条不在已读到的一页里）
  for (let i = 0; i < 70; i++) await api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/messages`, { content: `填充 ${i}` });
  await page.reload();
  await feed(page).getByText("填充 69").waitFor();
  assert.equal(await feed(page).getByText("第一条", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "搜索本会话消息" }).click();
  await page.locator(".team-search-bar input").fill("第一条");
  await page.locator(".team-search-bar input").press("Enter");
  await page.locator(".team-search-hit").click();
  await page.locator(".team-msg.flash", { hasText: "第一条" }).waitFor();
  assert.ok(await page.locator(".team-msg.flash").evaluate(el => {
    const r = el.getBoundingClientRect(), f = el.closest(".team-feed").getBoundingClientRect();
    return r.top >= f.top && r.bottom <= f.bottom;
  }), "跳到的消息在可见范围内");

  // 2. 从私聊添加成员：另建群聊，群名自动取
  await page.getByRole("button", { name: "添加成员" }).click();
  await page.getByRole("option", { name: "carol" }).click();
  await page.getByRole("button", { name: "创建群聊（3 人）" }).click();
  await page.waitForFunction(id => !location.pathname.endsWith(id), dm.id);
  const group = (await channelsOf(CAROL)).find(c => c.kind === "group");
  assert.deepEqual(group.name.split("、").sort(), ["bob", "carol", "tester"], "没填群名时用成员名字");

  // 搜索框直接找没聊过的同事，回车打开
  await page.locator(".team-side .team-finder input").fill("carol");
  await page.locator(".team-side .team-person", { hasText: "carol" }).waitFor();
  assert.equal(await page.locator(".team-side .team-person").count(), 1);
  await page.locator(".team-side .team-person").click();
  await page.locator(".team-channel-hero-title", { hasText: "carol" }).waitFor();
  console.log("✓ 发起私聊 / 群聊、搜索同事、发送与重试、跳到消息");

  // 5、6. 手机，在 App 里
  const app = await open(OWNER, `/team/${org.id}/c/${dm.id}`, { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true }, () => {
    window.ardelvaTeamEmbed = { menu: true };
    window.appMessages = [];
    document.hasFocus = () => false; // App 里的网页没点到输入框就没有焦点，打开会话仍要标已读
    window.webkit = { messageHandlers: { ardelvaTeam: { postMessage: m => window.appMessages.push(m) } } };
  });
  await feed(app).getByText("填充 69").waitFor();
  await app.waitForFunction(() => window.appMessages.some(m => m.type === "state" && m.unread === 0));
  assert.equal(await app.locator(".conn-notice").count(), 0);
  assert.equal(await app.locator(".mtabs").count(), 0, "App 里不显示网页的底部图标");
  assert.equal(await app.locator(".team-msg-actions").first().isVisible(), false);
  const box = await feed(app).getByText("填充 69").boundingBox();
  const cdp = await app.context().newCDPSession(app);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 5, y: box.y + 5 }] });
  await app.getByRole("dialog").getByRole("button", { name: "回复" }).waitFor();
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await app.waitForTimeout(300);
  await app.getByRole("dialog").getByRole("button", { name: "回复" }).click();
  await app.locator(".team-composer-banner").getByText("填充 69").waitFor();

  await app.waitForFunction(() => window.appMessages.some(m => m.type === "state"));
  // 切到 App 的别的页面：新消息只增加未读，不标已读
  await app.evaluate(() => { window.ardelvaTeamHidden = true; window.dispatchEvent(new Event("ardelva-team-visible")); });
  await api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/messages`, { content: "切走以后到的" });
  await app.waitForFunction(() => window.appMessages.at(-1).unread === 1);
  await app.waitForTimeout(500);
  const unread = async () => (await channelsOf(OWNER)).find(c => c.id === dm.id).unreadCount;
  assert.equal(await unread(), 1);
  await app.evaluate(() => { window.ardelvaTeamHidden = false; window.dispatchEvent(new Event("ardelva-team-visible")); });
  await app.waitForFunction(() => window.appMessages.at(-1).unread === 0);
  assert.equal(await unread(), 0);
  await app.getByRole("button", { name: "返回" }).click();
  await app.getByRole("button", { name: "主菜单" }).click();
  assert.equal(await app.evaluate(() => window.appMessages.at(-1).type), "menu");

  // Mac App 的网页组件没有 WebRTC：呼叫时不通知服务器，请 App 在浏览器里打开这个会话
  const started = []; app.on("request", r => { if (r.method() === "POST" && r.url().includes("/meetings")) started.push(r.url()); });
  await app.goto(`${app.url().split("/team")[0]}/team/${org.id}/c/${dm.id}`);
  await app.evaluate(() => { window.RTCPeerConnection = undefined; });
  await app.getByRole("button", { name: "语音通话" }).first().click();
  await app.getByText("已在浏览器里打开这个会话").waitFor();
  assert.deepEqual(await app.evaluate(() => window.appMessages.filter(m => m.type === "browser")), [{ type: "browser", path: `/team/${org.id}/c/${dm.id}` }]);
  assert.deepEqual(started, []);
  console.log("✓ 手机长按菜单、App 内嵌：底部图标、未读数、切走不标已读、主菜单");
} finally {
  await browser?.close();
  await dev.stop();
}
