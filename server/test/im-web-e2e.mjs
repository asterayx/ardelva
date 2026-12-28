// R7-P1-01 页面级浏览器回归测试：
// 在真实 Chromium + 真实 Worker/DO 环境下验证：
// 1. 正在聊天时被移出群聊：旧消息与输入框立即消失、展示稳定无权限状态、零自动重复 /state 请求
// 2. 直接打开持续返回 403 / 404 的失效频道链接：各自仅发出 1 次 /state 请求、无加载/错误循环
// 3. 普通 500 错误：仅发出 1 次 /state 请求，点击“重试”后恢复加载
// 4. 恢复授权（管理员隐藏历史重邀）后：页面自动恢复或重新进入可正常加载，仅显示新授权消息，不残留旧消息或旧草稿
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const ALICE_TOKEN = "im-web-alice-token";
const BOB_TOKEN = "im-web-bob-token";

const dev = await startDevServer(
  19248,
  ALICE_TOKEN,
  { [BOB_TOKEN]: "bob" },
  "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=sync\n",
);

const apiAs = async (token, method, path, body) => {
  const res = await fetch(`${dev.base}/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

let browser;
try {
  // 1. Alice 建组织并邀请 Bob 加入，建立群聊并发送初始消息
  const { org } = await apiAs(ALICE_TOKEN, "POST", "/orgs", { name: "团队IM页面测试组织" });
  const link = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/invite-links`, { days: 7, maxUses: 5 });
  await apiAs(BOB_TOKEN, "POST", "/orgs/join", { code: link.code });
  const bobMe = await apiAs(BOB_TOKEN, "GET", "/me");
  const bobUserId = bobMe?.user?.id || bobMe?.userId || "bob";

  const { channel: ch1 } = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels`, {
    kind: "group",
    name: "核心项目群",
    memberIds: [bobUserId],
  });
  await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${ch1.id}/messages`, {
    content: "机密旧消息-踢出前可见",
  });

  const { channel: ch500 } = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels`, {
    kind: "group",
    name: "五百重试测试群",
    memberIds: [bobUserId],
  });
  await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${ch500.id}/messages`, {
    content: "五百错误重试后可见消息",
  });

  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  // 记录所有 IM /state 请求
  const stateHits = new Map();
  page.on("request", (req) => {
    const m = /\/api\/o\/[^/]+\/im\/channels\/([^/?]+)\/state/.exec(req.url());
    if (m && req.method() === "GET") {
      const chId = decodeURIComponent(m[1]);
      stateHits.set(chId, (stateHits.get(chId) ?? 0) + 1);
    }
  });
  const countState = (id) => stateHits.get(id) ?? 0;

  // Bob 登录 Web 端并进入核心项目群
  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${encodeURIComponent(ch1.id)}`);
  await page.getByPlaceholder("访问令牌").fill(BOB_TOKEN);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.locator(".team-feed").getByText("机密旧消息-踢出前可见").waitFor();

  // 在输入框写入草稿，用于验证被移出后草稿与输入框一同清除
  const composer = page.locator(".team-composer textarea");
  await composer.waitFor();
  await composer.fill("移出前的未发草稿");
  assert.equal(await composer.inputValue(), "移出前的未发草稿");

  // 场景 A：正在聊天时被管理员移出群聊 -> 旧消息和输入框立即不可见、展示稳定无权限状态，且不触发任何自动重拉 /state
  const ch1HitsBeforeKick = countState(ch1.id);
  await apiAs(ALICE_TOKEN, "DELETE", `/o/${org.id}/im/channels/${ch1.id}/members/${encodeURIComponent(`u:${bobUserId}`)}`);
  await page.locator('.team-chat-wrap [role="alert"]').waitFor();
  assert.equal(await page.locator(".team-feed").getByText("机密旧消息-踢出前可见").count(), 0, "移出群聊后旧消息必须立即不可见");
  assert.equal(await page.locator(".team-composer").count(), 0, "移出群聊后输入框必须隐藏");
  await page.waitForTimeout(1200);
  assert.equal(countState(ch1.id), ch1HitsBeforeKick, "R7-P1-01：正在聊天时被移出后不得自动重复请求 /state");
  console.log("✓ 场景 A：正在聊天时被移出群聊 -> 稳定无权限态、旧消息/输入框隐藏、0 次多余 /state");

  // 场景 B1：直接打开持续返回真实 403 的历史频道链接 -> 仅发出 1 次 /state 请求，不循环
  stateHits.set(ch1.id, 0);
  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${encodeURIComponent(ch1.id)}`);
  await page.locator('.team-chat-wrap [role="alert"]').waitFor();
  await page.getByRole("button", { name: "返回消息列表", exact: true }).waitFor();
  await page.waitForTimeout(1200);
  assert.equal(countState(ch1.id), 1, "R7-P1-01：持续 403 链接必须仅请求 1 次 /state，严禁循环重拉");
  assert.equal(await page.getByText("机密旧消息-踢出前可见").count(), 0);
  assert.equal(await page.locator(".team-composer").count(), 0);
  console.log("✓ 场景 B1：历史链接持续 403 -> 仅 1 次 /state，无循环");

  // 场景 B2：直接打开持续返回真实 404 的失效频道链接 -> 仅发出 1 次 /state 请求，不循环
  const missingId = "ch-nonexistent-404";
  stateHits.set(missingId, 0);
  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${missingId}`);
  await page.locator('.team-chat-wrap [role="alert"]').waitFor();
  await page.getByRole("button", { name: "返回消息列表", exact: true }).waitFor();
  await page.waitForTimeout(1200);
  assert.equal(countState(missingId), 1, "R7-P1-01：持续 404 链接必须仅请求 1 次 /state，严禁循环重拉");
  assert.equal(await page.locator(".team-composer").count(), 0);
  console.log("✓ 场景 B2：失效链接持续 404 -> 仅 1 次 /state，无循环");

  // 场景 C：普通 500 错误 -> 仅发出 1 次 /state，无自动风暴；用户点击“重试”后正常恢复加载
  stateHits.set(ch500.id, 0);
  await page.route(`**/api/o/${org.id}/im/channels/${ch500.id}/state*`, (route) =>
    route.fulfill({ status: 500, json: { error: "服务端临时异常" } }),
  { times: 1 });
  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${encodeURIComponent(ch500.id)}`);
  await page.locator('.team-chat-wrap [role="alert"]').filter({ hasText: "服务端临时异常" }).waitFor();
  await page.waitForTimeout(1000);
  assert.equal(countState(ch500.id), 1, "R7-P1-01：普通 500 错误不得自动循环重拉");
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await page.locator(".team-feed").getByText("五百错误重试后可见消息").waitFor();
  assert.equal(countState(ch500.id), 2, "点击重试后应仅再发起 1 次 /state 并恢复展示");
  console.log("✓ 场景 C：普通 500 -> 仅 1 次 /state，手动点击重试后恢复加载");

  // 场景 D：停留在被拒绝的群聊页 -> 管理员以 showHistory=false 恢复授权并发送新消息 -> 页面自动恢复加载，且旧消息与旧草稿均不复现
  stateHits.set(ch1.id, 0);
  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${encodeURIComponent(ch1.id)}`);
  await page.locator('.team-chat-wrap [role="alert"]').waitFor();
  await page.waitForTimeout(600);
  assert.equal(countState(ch1.id), 1);

  await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${ch1.id}/members`, {
    userIds: [bobUserId],
    showHistory: false,
  });
  await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${ch1.id}/messages`, {
    content: "恢复授权后的全新消息",
  });

  await page.locator(".team-feed").getByText("恢复授权后的全新消息").waitFor();
  assert.equal(await page.getByText("机密旧消息-踢出前可见").count(), 0, "隐藏历史恢复授权后绝不得显示旧消息");
  const restoredComposer = page.locator(".team-composer textarea");
  await restoredComposer.waitFor();
  assert.equal(await restoredComposer.inputValue(), "", "移除后重入绝不得恢复移出前的旧草稿");
  assert.ok(countState(ch1.id) <= 3, `恢复授权后 /state 请求数应受控，实际=${countState(ch1.id)}`);
  console.log("✓ 场景 D：恢复授权后自动加载新消息，旧消息与旧草稿均不可见");

  // 场景 E（R9-P1-01 + R9-P2-03）：首次进入慢加载频道（延迟 /state 1.5 秒）
  // 1) /state 返回前，输入框、上传按钮与发送按钮必须全部禁用并显示“正在加载…”，无法进入会丢失输入的编辑/上传态；
  // 2) 即使在 /state 返回前 WS 送达新消息，也绝不得提前发出 POST /read；
  // 3) /state 返回后恢复可编辑，正常输入并发送消息，且 POST /read 仅在快照后发出；
  // 4) 慢加载遇到 403 时，同样全程禁用后直接进入无权限态，无旧草稿/附件外露。
  const { channel: chSlow } = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels`, {
    kind: "group",
    name: "慢加载输入测试群",
    memberIds: [bobUserId],
  });
  await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${chSlow.id}/messages`, {
    content: "慢加载首条历史消息",
  });

  const readSeqsBeforeSnap = [];
  const readSeqsAfterSnap = [];
  let slowSnapReleased = false;
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes(`/im/channels/${chSlow.id}/read`)) {
      try {
        const body = req.postDataJSON();
        (slowSnapReleased ? readSeqsAfterSnap : readSeqsBeforeSnap).push(body?.seq);
      } catch {}
    }
  });

  let releaseSlowState;
  const slowStateGate = new Promise((r) => { releaseSlowState = r; });
  await page.route(`**/api/o/${org.id}/im/channels/${chSlow.id}/state*`, async (route) => {
    await slowStateGate;
    await route.continue();
  }, { times: 1 });

  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${encodeURIComponent(chSlow.id)}`);
  const slowTextarea = page.locator(".team-composer textarea");
  const slowUploadBtn = page.locator('.team-composer button[title*="上传文件"]');
  const slowSendBtn = page.locator(".team-composer button.primary");
  await slowTextarea.waitFor();
  assert.equal(await slowTextarea.isDisabled(), true, "R9-P1-01：首次 /state 返回前输入框必须禁用");
  assert.equal(await slowUploadBtn.isDisabled(), true, "R9-P1-01：首次 /state 返回前上传按钮必须禁用");
  assert.equal(await slowSendBtn.isDisabled(), true, "R9-P1-01：首次 /state 返回前发送按钮必须禁用");
  assert.equal(await slowTextarea.getAttribute("placeholder"), "正在加载…");

  // 在 /state 尚未返回期间由 Alice 发送一条实时消息，验证浏览器不会仅凭 WS 消息提前标已读（R9-P2-03）
  await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${chSlow.id}/messages`, {
    content: "慢加载期间WS到达的新消息",
  });
  await page.waitForTimeout(800);
  assert.deepEqual(readSeqsBeforeSnap, [], "R9-P2-03：首次 /state 快照完成前绝不得提前发起 POST /read");
  assert.equal(await slowTextarea.isDisabled(), true, "R9-P1-01：/state 仍在途时输入框仍应保持禁用");

  slowSnapReleased = true;
  releaseSlowState();
  await page.locator(".team-feed").getByText("慢加载首条历史消息").waitFor();
  await page.waitForFunction(() => {
    const ta = document.querySelector(".team-composer textarea");
    return ta && !ta.disabled;
  });
  assert.equal(await slowUploadBtn.isDisabled(), false, "R9-P1-01：权威加载完成后上传按钮应恢复可用");
  await slowTextarea.fill("慢加载恢复后发送的消息");
  await slowTextarea.press("Enter");
  await page.locator(".team-feed").getByText("慢加载恢复后发送的消息").waitFor();
  assert.ok(readSeqsAfterSnap.length >= 1, "R9-P2-03：首次权威快照完成后应正常提交已读水位");
  console.log("✓ 场景 E：慢加载期间禁用输入/上传/发送且不提前标已读，快照完成后正常编辑发送");

  // 慢加载拒绝访问对照：延迟 403 期间输入框禁用，403 到达后直接隐藏输入框展示无权限提示
  const slowDeniedId = "ch-slow-403";
  let releaseSlow403;
  const slow403Gate = new Promise((r) => { releaseSlow403 = r; });
  await page.route(`**/api/o/${org.id}/im/channels/${slowDeniedId}/state*`, async (route) => {
    await slow403Gate;
    await route.fulfill({ status: 403, json: { error: "慢加载无权访问" } });
  }, { times: 1 });
  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${slowDeniedId}`);
  await slowTextarea.waitFor();
  assert.equal(await slowTextarea.isDisabled(), true, "R9-P1-01：慢加载 403 期间输入框必须禁用");
  releaseSlow403();
  await page.locator('.team-chat-wrap [role="alert"]').filter({ hasText: "慢加载无权访问" }).waitFor();
  assert.equal(await page.locator(".team-composer").count(), 0);
  console.log("✓ 场景 E2：慢加载 403 期间禁止编辑，拒绝后稳定展示无权限态并隐藏输入框");

  // 场景 F（R9-P1-03）：被移出频道后，已打开的搜索结果立即消失；搜索请求在途期间被移出时，迟到回包不得恢复旧搜索正文
  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${encodeURIComponent(ch1.id)}`);
  await page.locator(".team-feed").getByText("恢复授权后的全新消息").waitFor();
  await page.getByRole("button", { name: "搜索本会话消息", exact: true }).click();
  const searchInput = page.locator(".team-search-bar input");
  await searchInput.fill("恢复授权后");
  await searchInput.press("Enter");
  await page.locator(".team-search-results").getByText("恢复授权后的全新消息").waitFor();
  // 被移出群聊 -> 搜索栏与搜索结果必须立刻消失
  await apiAs(ALICE_TOKEN, "DELETE", `/o/${org.id}/im/channels/${ch1.id}/members/${encodeURIComponent(`u:${bobUserId}`)}`);
  await page.locator('.team-chat-wrap [role="alert"]').waitFor();
  assert.equal(await page.locator(".team-search-bar").count(), 0, "R9-P1-03：被移出频道后搜索栏必须关闭");
  assert.equal(await page.locator(".team-search-results").count(), 0, "R9-P1-03：被移出频道后旧搜索结果必须立即清除");
  assert.equal(await page.getByText("恢复授权后的全新消息").count(), 0, "R9-P1-03：被移出频道后旧搜索正文不得留在页面上");

  // 再次重邀，测试搜索请求在途期间被移出，迟到搜索回包不得恢复旧正文
  await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${ch1.id}/members`, {
    userIds: [bobUserId],
    showHistory: true,
  });
  await page.locator(".team-feed").getByText("恢复授权后的全新消息").waitFor();
  let releaseDelayedSearch;
  const searchGate = new Promise((r) => { releaseDelayedSearch = r; });
  await page.route(`**/api/o/${org.id}/im/channels/${ch1.id}/search*`, async (route) => {
    await searchGate;
    await route.fulfill({
      status: 200,
      json: {
        messages: [{
          id: "late-search-hit",
          seq: 99,
          senderId: "u:tester",
          senderType: "user",
          senderName: "Alice",
          senderAvatar: "",
          kind: "text",
          content: "迟到搜索回包里的旧正文",
          attachments: [],
          mentions: [],
          replyToId: null,
          replyToPreview: null,
          reactions: [],
          editedAt: null,
          recalledAt: null,
          recalledBy: null,
          mutationSeq: 0,
          clientMsgId: null,
          createdAt: Date.now(),
        }],
      },
    });
  }, { times: 1 });
  await page.getByRole("button", { name: "搜索本会话消息", exact: true }).click();
  await searchInput.fill("旧正文");
  await searchInput.press("Enter");
  await page.waitForTimeout(200);
  // 搜索请求仍在途，此时将 Bob 移出群聊
  await apiAs(ALICE_TOKEN, "DELETE", `/o/${org.id}/im/channels/${ch1.id}/members/${encodeURIComponent(`u:${bobUserId}`)}`);
  await page.locator('.team-chat-wrap [role="alert"]').waitFor();
  // 放行迟到搜索响应，断言结果绝不会重新渲染
  releaseDelayedSearch();
  await page.waitForTimeout(500);
  assert.equal(await page.locator(".team-search-results").count(), 0, "R9-P1-03：迟到搜索回包不得恢复搜索结果面板");
  assert.equal(await page.getByText("迟到搜索回包里的旧正文").count(), 0, "R9-P1-03：迟到搜索回包正文绝不得渲染");
  console.log("✓ 场景 F：移出频道立即清空已打开搜索结果，并拦截在途迟到搜索回包");

  assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join("; ")}`);
  console.log("ALL IM WEB PAGE-LEVEL E2E PASSED");
} finally {
  if (browser) await browser.close();
  dev.stop();
}
