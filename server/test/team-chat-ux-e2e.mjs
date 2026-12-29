// 团队聊天的主要用法（真实 Chromium + 真实 Worker / DO）：
// 1. 选一个人就是私聊，选多个人就是群聊，群名可以不填；对方在收到第一条消息之前看不到空会话
// 2. 搜索框能直接找到还没聊过的同事；从私聊添加成员会另建群聊
// 3. 发送后立刻上屏、可以接着写下一条；失败时留在会话里，能重试
// 4. 输入法选字的回车不发送；点搜索结果跳到那条消息
// 5. 手机上长按消息出菜单，不摆一排按钮
// 7. 通讯录：部门一级一级点进去、部门群、名片、搜索；会话设置改群名
// 8. 通话界面里的确认框（结束全员、接管共享）盖在通话界面上面，点得到
// 9. 1:1 打出去、对方没接时有回铃音，接听、挂断后停；通话中打开纪要，通话不断
// 6. App 里（window.ardelvaTeamEmbed）不显示网页自己的底部图标，把未读数告诉 App，切走时不标已读
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const OWNER = "team-ux-owner-token", BOB = "team-ux-bob-token", CAROL = "team-ux-carol-token";
const dev = await startDevServer(19251, OWNER, { [BOB]: "bob", [CAROL]: "carol" },
  "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=sync\nDEFAULT_RTC_PROVIDER=livekit\nDEFAULT_RTC_URL=ws://127.0.0.1:9\nDEFAULT_RTC_API_KEY=devkey\nDEFAULT_RTC_API_SECRET=devsecret-devsecret-devsecret-devsecret\n");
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

  // 离开团队再回来：读过的消息立刻显示，不等组织列表、会话状态从服务器回来
  const slow = /\/api\/orgs$|\/state(\?|$)/;
  let unblock; const blocked = new Promise(r => { unblock = r; });
  await page.evaluate(() => history.pushState(null, "", "/tasks"));
  await feed(page).waitFor({ state: "detached" });
  await page.route(slow, async route => { await blocked; await route.continue().catch(() => undefined); });
  await page.evaluate(p => history.pushState(null, "", p), `/team/${org.id}/c/${dm.id}`);
  await feed(page).getByText("第二条").waitFor({ timeout: 2000 });
  await composer(page).waitFor({ timeout: 2000 });
  unblock();
  await page.unroute(slow);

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

  // 7. 通讯录
  const dept = await api(OWNER, "POST", `/o/${org.id}/groups`, { name: "研发" });
  const sub = await api(OWNER, "POST", `/o/${org.id}/groups`, { name: "前端" });
  await api(OWNER, "PUT", `/o/${org.id}/groups/${dept.id}/members`, { userIds: ["tester", "carol"] });
  // 上下级由企业名册维护（directory-edit.mjs 测），这里只看页面怎么走
  await page.route(`**/o/${org.id}/groups`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: (await response.json()).map(g => g.id === sub.id ? { ...g, parent: dept.id } : g) });
  });
  const contacts = page.locator(".team-contacts");
  const row = (name, p = page) => p.locator(".team-contacts .team-ch-row", { hasText: name });
  await page.goto(`${dev.base}/team/${org.id}/contacts?inbox=missing`);
  await contacts.getByText("该审批条目已不存在或不属于当前账号与组织").waitFor();
  await row("bob").waitFor();
  assert.equal(await row("carol").count(), 0, "有部门的人不在最上级重复出现");
  await row("研发").click();
  await row("前端").waitFor();
  await row("carol").click();
  await page.getByRole("dialog", { name: "成员名片" }).getByText("研发").waitFor();
  await page.keyboard.press("Escape");
  await row("部门群").click();
  await page.locator(".team-channel-hero-title", { hasText: "研发" }).waitFor();
  await page.goBack();
  await row("前端").click();
  await contacts.getByText("没有成员").waitFor();
  assert.equal(await contacts.getByText("部门群").count(), 0, "管理员不在这个部门，进不去部门群，不给入口");
  await page.getByRole("button", { name: "返回" }).click();
  await page.waitForFunction(id => location.search === `?dept=${id}`, dept.id);
  await contacts.getByPlaceholder("搜索同事、部门或助手").fill("bob");
  await contacts.getByRole("button", { name: "发消息 bob" }).click();
  await page.waitForFunction(id => location.pathname.endsWith(id), dm.id);
  // 普通成员：不在的部门没有部门群入口，也没有管理用的成员详情
  await bob.goto(`${dev.base}/team/${org.id}/contacts?dept=${dept.id}`);
  await row("carol", bob).click();
  await bob.getByRole("dialog").getByRole("button", { name: "发消息" }).waitFor();
  assert.equal(await bob.getByRole("button", { name: "成员详情与访问组" }).count(), 0);
  assert.equal(await bob.locator(".team-contacts").getByText("部门群").count(), 0);
  // 会话设置：改过才能保存，开关直接生效
  const trio = (await channelsOf(OWNER)).find(c => c.kind === "group");
  await page.goto(`${dev.base}/team/${org.id}/c/${trio.id}`);
  await page.getByRole("button", { name: "会话设置" }).click();
  const settings = page.getByRole("dialog", { name: "会话设置" });
  assert.equal(await settings.getByRole("button", { name: "保存修改" }).count(), 0);
  await settings.getByLabel("群名称").fill("改过的群名");
  await settings.getByRole("button", { name: "保存修改" }).click();
  await settings.getByRole("button", { name: "保存修改" }).waitFor({ state: "detached" });
  await settings.locator(".team-option", { hasText: "消息免打扰" }).locator("label").click();
  await page.waitForFunction(() => document.querySelector('.modal input[aria-label="消息免打扰"]:checked:not(:disabled)'));
  const changed = (await channelsOf(OWNER)).find(c => c.id === trio.id);
  assert.deepEqual([changed.name, changed.muted], ["改过的群名", true]);
  console.log("✓ 通讯录：部门、部门群、名片、搜索、权限；会话设置");

  // 5、6. 手机，在 App 里
  const app = await open(OWNER, `/team/${org.id}/c/${dm.id}`, { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true }, () => {
    window.ardelvaTeamEmbed = { menu: true, notes: true };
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
  // 个人笔记的链接交给 App 的笔记页，团队网页留在原处
  const noteId = "0A1B2C3D-0000-4000-8000-000000000001", teamUrl = app.url();
  await api(OWNER, "POST", `/o/${org.id}/im/channels/${dm.id}/messages`, { content: `[纪要在这里](/notes/${noteId})` });
  await feed(app).getByRole("link", { name: "纪要在这里" }).click();
  await app.waitForFunction(id => window.appMessages.some(m => m.type === "note" && m.id === id), noteId);
  assert.equal(app.url(), teamUrl);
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

  // 8. 没有媒体服务器也会打开通话界面（显示连不上），确认框必须点得到
  const { channel: room } = await api(OWNER, "POST", `/o/${org.id}/im/channels`, { kind: "group", name: "通话群", memberIds: ["bob"] });
  const caller = await open(OWNER, `/team/${org.id}/c/${room.id}`);
  await caller.getByRole("button", { name: "发起群组通话" }).click();
  // 通话中 bob 打来：提示盖在通话界面上面，点得到；拒绝以后现在的通话还在
  await caller.locator(".huddle-overlay").waitFor();
  await api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/meetings`, { kind: "direct_audio", platform: "desktop" });
  const waiting = caller.getByRole("alertdialog", { name: "收到通话邀请" });
  await waiting.getByRole("button", { name: "挂断并接听" }).click({ trial: true });
  await waiting.getByRole("button", { name: "拒绝" }).click();
  await waiting.waitFor({ state: "detached" });
  assert.ok(await caller.locator(".huddle-overlay").isVisible());
  await caller.getByRole("button", { name: "结束全员通话" }).click();
  await caller.getByRole("button", { name: "结束通话", exact: true }).click();
  await caller.locator(".huddle-overlay").waitFor({ state: "detached" });
  // 界面不等服务器就收起（先回到会话），结束通话的请求可能还在路上：等服务器上的通话结束，不是收起后立刻查
  let ended = false;
  for (let i = 0; i < 50 && !ended; i++) {
    ended = (await api(OWNER, "GET", `/o/${org.id}/im/channels/${room.id}/meetings/active`)).meeting === null;
    if (!ended) await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ended, "结束全员通话后服务器上的通话没有结束");
  console.log("✓ 通话界面里的确认框点得到，结束全员通话");

  // 9. 1:1 打出去：对方没接时有回铃音，对方接了就停；自己挂断也停。媒体服务器的连接挂着不回答，停在「正在连接」
  const dialer = await open(OWNER, `/team/${org.id}/c/${dm.id}`, {}, () => {
    window.tones = { beeps: 0, open: 0 };
    const start = OscillatorNode.prototype.start, close = AudioContext.prototype.close;
    OscillatorNode.prototype.start = function (...a) { window.tones.beeps++; window.tones.open++; window.tones.hz = this.frequency.value; return start.apply(this, a); };
    AudioContext.prototype.close = function () { window.tones.open = 0; return close.call(this); };
  });
  await dialer.routeWebSocket(/127\.0\.0\.1:9\//, () => {});
  await dialer.reload(); // 拦截只对之后载入的页面有效
  const dial = async () => {
    await dialer.getByRole("button", { name: "语音通话" }).first().click();
    await dialer.waitForFunction(() => window.tones.open > 0);
  };
  await dial();
  assert.equal(await dialer.evaluate(() => window.tones.hz), 450);
  await dialer.waitForFunction(() => window.tones.open >= 2, null, { timeout: 8000 });
  const { meeting } = await api(BOB, "GET", `/o/${org.id}/im/channels/${dm.id}/meetings/active`);
  await api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/meetings/${meeting.id}/join`, { platform: "desktop" });
  await dialer.waitForFunction(() => window.tones.open === 0);
  assert.ok(await dialer.locator(".huddle-overlay").isVisible(), "接通后通话还在，只是不响了");
  // 通话中打开纪要：在应用里切到笔记，页面不重新载入，通话缩在小窗里继续
  const note = (await api(OWNER, "POST", "/meetings", { title: "通话纪要", start: Date.now(), attendees: [] })).meeting;
  await api(BOB, "POST", `/o/${org.id}/im/channels/${dm.id}/messages`, { clientMsgId: crypto.randomUUID(), content: `[查看完整纪要](/notes/${note.noteId})` });
  await dialer.getByRole("button", { name: "收起小窗" }).click();
  await dialer.evaluate(() => { window.samePage = true; });
  await feed(dialer).getByRole("link", { name: "查看完整纪要" }).click();
  await dialer.waitForURL(`**/notes/${note.noteId}`);
  assert.equal(await dialer.evaluate(() => window.samePage), true, "打开纪要不能重新载入页面，否则通话会断");
  await dialer.locator(".huddle-mini").waitFor();
  await dialer.goBack();
  await feed(dialer).waitFor();
  await dialer.locator(".huddle-mini").getByRole("button", { name: "挂断" }).click();
  await dialer.locator(".huddle-mini").waitFor({ state: "detached" });
  await dial();
  await dialer.locator(".huddle-overlay").getByRole("button", { name: "挂断" }).click();
  await dialer.waitForFunction(() => window.tones.open === 0);
  console.log("✓ 回铃音：对方没接时响，接听、挂断后停；通话中打开纪要不断");
} finally {
  await browser?.close();
  await dev.stop();
}
