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
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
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
    await route.continue().catch(() => {});
  });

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

  // 场景 G（R11-P1-01 & R11-P2-01）：
  // 1) 附件上传延迟 2 秒期间按 Enter（含单附件与双附件部分完成阶段），POST /messages 次数必须为 0；
  // 2) 上传全部完成后按 Enter，单次 POST 包含全部附件 ID；
  // 3) 一次选 11 个文件或分批 6+5 超出 10 个上限时弹提示并拒绝超限添加，10 个附件可正常发送。
  const { channel: chR11 } = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels`, {
    kind: "group",
    name: "R11前端回归测试群",
    memberIds: [bobUserId],
  });
  let lastInitSeq = 0;
  for (let i = 1; i <= 18; i++) {
    const sent = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${chR11.id}/messages`, {
      content: `历史消息-${i}\n第二行占位正文，用于拉高消息列表确保可以滚动\n第三行占位正文-${i}`,
    });
    lastInitSeq = sent.message.seq;
  }

  const sentBodies = [];
  const readHits = [];
  page.on("request", (req) => {
    const url = req.url();
    if (req.method() === "POST" && url.endsWith(`/api/o/${org.id}/im/channels/${chR11.id}/messages`)) {
      try { sentBodies.push(JSON.parse(req.postData() || "{}")); } catch { sentBodies.push({}); }
    }
    if (req.method() === "POST" && url.endsWith(`/api/o/${org.id}/im/channels/${chR11.id}/read`)) {
      try { readHits.push(JSON.parse(req.postData() || "{}")); } catch { readHits.push({}); }
    }
  });

  await page.bringToFront();
  await page.goto(`${dev.base}/team/${encodeURIComponent(org.id)}/c/${encodeURIComponent(chR11.id)}`);
  await page.locator(".team-feed").getByText("历史消息-18").waitFor();
  // 等待初始前台进入后的已读水位推进到 lastInitSeq
  for (let i = 0; i < 30; i++) {
    const st = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
    if (st.channel.readSeq >= lastInitSeq) break;
    await page.waitForTimeout(100);
  }
  const initStateR11 = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
  assert.equal(initStateR11.channel.readSeq, lastInitSeq, `前台位于底部进入频道应正常推进初始已读到 ${lastInitSeq}`);

  const r11Composer = page.locator(".team-composer textarea");
  const r11SendBtn = page.locator(".team-composer button.primary");
  const r11FileInput = page.locator('.team-composer input[type="file"]');

  // G1：单附件上传延迟 2 秒，上传期间按 Enter 必须 0 次 POST /messages
  await page.route(`**/api/o/${org.id}/im/channels/${chR11.id}/files`, async (route) => {
    await new Promise((r) => setTimeout(r, 2000));
    await route.continue();
  }, { times: 1 });
  sentBodies.length = 0;
  await r11Composer.fill("请查收单附件");
  await r11FileInput.setInputFiles([{ name: "delay-a.txt", mimeType: "text/plain", buffer: Buffer.from("file-A") }]);
  await page.waitForTimeout(300);
  assert.equal(await r11SendBtn.isDisabled(), true, "R11-P1-01：附件上传期间发送按钮应保持禁用");
  await r11Composer.focus();
  await r11Composer.press("Enter");
  await r11Composer.press("Enter");
  await page.waitForTimeout(200);
  assert.equal(sentBodies.length, 0, "R11-P1-01：附件上传期间按 Enter 绝不得提前发送消息");
  await page.locator(".team-composer .team-att-file", { hasText: "delay-a.txt" }).waitFor();
  await r11Composer.press("Enter");
  await page.locator(".team-feed").getByText("请查收单附件").waitFor();
  assert.equal(sentBodies.length, 1, "R11-P1-01：上传完成后按 Enter 应仅发出 1 次 POST /messages");
  assert.equal(sentBodies[0].content, "请查收单附件");
  assert.equal(sentBodies[0].attachmentIds?.length, 1, "R11-P1-01：发送请求必须包含刚上传的附件 ID");

  // G2：双附件上传（A 立即完成、B 延迟 2 秒），在 A 完成而 B 仍在途期间按 Enter 仍必须 0 次 POST /messages
  let uploadCallIdx = 0;
  await page.route(`**/api/o/${org.id}/im/channels/${chR11.id}/files`, async (route) => {
    uploadCallIdx++;
    if (uploadCallIdx === 2) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    await route.continue();
  }, { times: 2 });
  sentBodies.length = 0;
  await r11Composer.fill("请查收双附件");
  await r11FileInput.setInputFiles([
    { name: "multi-a.txt", mimeType: "text/plain", buffer: Buffer.from("multi-A") },
    { name: "multi-b.txt", mimeType: "text/plain", buffer: Buffer.from("multi-B") },
  ]);
  await page.locator(".team-composer .team-att-file", { hasText: "multi-a.txt" }).waitFor();
  assert.equal(await r11SendBtn.isDisabled(), true, "R11-P1-01：多附件部分完成期间发送按钮仍须禁用");
  await r11Composer.focus();
  await r11Composer.press("Enter");
  await page.waitForTimeout(200);
  assert.equal(sentBodies.length, 0, "R11-P1-01：多附件部分完成期间按 Enter 绝不得提前漏发第二个附件");
  await page.locator(".team-composer .team-att-file", { hasText: "multi-b.txt" }).waitFor();
  await r11Composer.press("Enter");
  await page.locator(".team-feed").getByText("请查收双附件").waitFor();
  assert.equal(sentBodies.length, 1, "R11-P1-01：双附件全部上传完成后应发出 1 次请求");
  assert.equal(sentBodies[0].attachmentIds?.length, 2, "R11-P1-01：一次请求必须包含全部 2 个附件 ID");

  // G3（R11-P2-01）：一次选 11 个拒绝，分批 6+5 拒绝，6+4=10 正常发送
  const makeFiles = (prefix, count) => Array.from({ length: count }, (_, i) => ({
    name: `${prefix}-${i + 1}.txt`,
    mimeType: "text/plain",
    buffer: Buffer.from(`${prefix}-${i + 1}`),
  }));
  await r11FileInput.setInputFiles(makeFiles("too-many", 11));
  await page.getByText("单条消息最多附加 10 个文件").last().waitFor();
  assert.equal(await page.locator(".team-composer .team-att-file").count(), 0, "R11-P2-01：一次选 11 个附件必须拒绝而非截断");

  await r11FileInput.setInputFiles(makeFiles("batch1", 6));
  await page.waitForFunction(() => document.querySelectorAll(".team-composer .team-att-file").length === 6);
  await r11FileInput.setInputFiles(makeFiles("batch2-over", 5));
  await page.getByText("单条消息最多附加 10 个文件").last().waitFor();
  assert.equal(await page.locator(".team-composer .team-att-file").count(), 6, "R11-P2-01：分批 6+5 超出上限必须保持原 6 个附件");

  await r11FileInput.setInputFiles(makeFiles("batch2-ok", 4));
  await page.waitForFunction(() => document.querySelectorAll(".team-composer .team-att-file").length === 10);
  sentBodies.length = 0;
  await r11Composer.fill("刚好十个附件");
  await r11Composer.press("Enter");
  await page.locator(".team-feed").getByText("刚好十个附件").waitFor();
  // 消息先上屏、后确认：等服务器收下（不再是「正在发送」）再取后面的已读基准
  await page.waitForFunction(() => !document.querySelector(".team-msg.outgoing"));
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].attachmentIds?.length, 10, "R11-P2-01：10 个附件分批添加应完整发出");
  console.log("✓ 场景 G：R11-P1-01 上传期 Enter 禁用（单附件/多附件部分完成）与 R11-P2-01 10 附件上限验证通过");

  // 场景 H（R11-P1-02）：后台标签页与上滚查看历史时均不得自动 POST /read，回到前台且滚回底部后再补交
  const beforeBgState = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
  const seqBeforeBg = beforeBgState.channel.readSeq;

  // H1：切换到第二个标签页（在无头 Chromium 中同时触发真实 visibilityState="hidden" 与 blur，还原多标签页后台态），Alice 发送新消息
  const bgTab = await context.newPage();
  await bgTab.goto("about:blank");
  await bgTab.bringToFront();
  await page.evaluate(() => {
    const origHasFocus = document.hasFocus.bind(document);
    let bg = true;
    (window).__setTestBg = (next) => {
      bg = next;
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event(next ? "blur" : "focus"));
    };
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (bg ? "hidden" : "visible"),
    });
    document.hasFocus = () => (bg ? false : origHasFocus());
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("blur"));
  });
  const isInactive = await page.evaluate(() => document.visibilityState === "hidden" && !document.hasFocus());
  assert.equal(isInactive, true, "R11-P1-02：切到第二个标签页后聊天页应处于后台失焦状态");

  const readCountBeforeBg = readHits.length;
  const bgMsgRes = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${chR11.id}/messages`, {
    content: "后台期间到达的新消息-不应自动已读",
  });
  await page.locator(".team-feed").getByText("后台期间到达的新消息-不应自动已读").waitFor();
  await page.waitForTimeout(800);
  assert.equal(readHits.length, readCountBeforeBg, "R11-P1-02：后台标签页收到新消息时绝不得自动提交 POST /read");
  const duringBgState = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
  assert.equal(duringBgState.channel.readSeq, seqBeforeBg, "R11-P1-02：后台收到新消息后服务端 readSeq 不得推进");

  // 回到聊天标签页前台 -> 自动补交已读
  await page.bringToFront();
  await bgTab.close();
  await page.evaluate(() => (window).__setTestBg?.(false));
  for (let i = 0; i < 30; i++) {
    const st = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
    if (st.channel.readSeq >= bgMsgRes.message.seq) break;
    await page.waitForTimeout(100);
  }
  const afterFgState = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
  assert.equal(afterFgState.channel.readSeq, bgMsgRes.message.seq, "R11-P1-02：聊天标签页回到前台后必须自动补交已读水位");

  // H2：前台处于底部，随后向上滚动阅读历史消息 -> 新消息到达不得自动 POST /read -> 滚回底部后自动补交
  const scrolledAway = await page.evaluate(() => {
    const el = document.querySelector(".team-feed");
    if (!el) return 0;
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
    return el.scrollHeight - el.scrollTop - el.clientHeight;
  });
  assert.ok(scrolledAway >= 200, `R11-P1-02：测试前置条件应满足可上滚脱离底部，实际距底 ${scrolledAway}px`);
  await page.waitForTimeout(150);

  const readCountBeforeScrollUp = readHits.length;
  const scrollUpMsgRes = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels/${chR11.id}/messages`, {
    content: "上滚读历史期间的新消息-不应自动已读",
  });
  await page.locator(".team-feed").getByText("上滚读历史期间的新消息-不应自动已读").waitFor();
  await page.waitForTimeout(800);
  assert.equal(readHits.length, readCountBeforeScrollUp, "R11-P1-02：用户上滚阅读历史期间不得自动提交 POST /read");
  const duringScrollUpState = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
  assert.equal(duringScrollUpState.channel.readSeq, bgMsgRes.message.seq, "R11-P1-02：上滚期间服务端 readSeq 必须停留在原水位");

  await page.evaluate(() => {
    const el = document.querySelector(".team-feed");
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  for (let i = 0; i < 30; i++) {
    const st = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
    if (st.channel.readSeq >= scrollUpMsgRes.message.seq) break;
    await page.waitForTimeout(100);
  }
  const afterScrollBottomState = await apiAs(BOB_TOKEN, "GET", `/o/${org.id}/im/channels/${chR11.id}/state`);
  assert.equal(afterScrollBottomState.channel.readSeq, scrollUpMsgRes.message.seq, "R11-P1-02：滚回底部后必须自动补交已读水位");
  console.log("✓ 场景 H：R11-P1-02 后台标签页与上滚读历史均不触发自动已读，返回前台/滚回底部后自动补交");

  // 场景 I（R10-P2-04）：首次加载 /state 未返回（composerPending=true）但 WS 早到消息已渲染时，回复/编辑按钮必须禁用
  const { channel: chPending } = await apiAs(ALICE_TOKEN, "POST", `/o/${org.id}/im/channels`, {
    kind: "group",
    name: "R10首屏按钮禁用测试群",
    memberIds: [bobUserId],
  });
  await apiAs(BOB_TOKEN, "POST", `/o/${org.id}/im/channels/${chPending.id}/messages`, {
    content: "Bob首屏已有消息",
  });
  let releasePendingState;
  const pendingStateGate = new Promise((r) => { releasePendingState = r; });
  await page.route(`**/api/o/${org.id}/im/channels/${chPending.id}/state*`, async (route) => {
    await pendingStateGate;
    await route.continue().catch(() => {});
  });
  // 等待侧栏 WS 同步出新群，再通过 SPA 点击进入 chPending（确保 OrgHub WS 已在线），期间 Bob 自己发一条消息经 WS 渲染出来
  const pendingRow = page.locator(".team-ch-row", { hasText: "R10首屏按钮禁用测试群" }).first();
  await pendingRow.waitFor();
  await pendingRow.click();
  await page.waitForTimeout(200);
  await apiAs(BOB_TOKEN, "POST", `/o/${org.id}/im/channels/${chPending.id}/messages`, {
    content: "首屏加载中WS早到自己的消息",
  });
  await page.locator(".team-feed").getByText("首屏加载中WS早到自己的消息").waitFor();
  assert.equal(await page.locator('.team-msg-actions button[title="回复"]').first().isDisabled(), true, "R10-P2-04：首次加载期间回复按钮必须禁用");
  assert.equal(await page.locator('.team-msg-actions button[title="编辑"]').first().isDisabled(), true, "R10-P2-04：首次加载期间编辑按钮必须禁用");
  releasePendingState();
  await page.waitForFunction(() => {
    const replyBtn = document.querySelector('.team-msg-actions button[title="回复"]');
    const editBtn = document.querySelector('.team-msg-actions button[title="编辑"]');
    return !!replyBtn && !replyBtn.hasAttribute("disabled") && !!editBtn && !editBtn.hasAttribute("disabled");
  });
  console.log("✓ 场景 I：R10-P2-04 首次加载期间回复/编辑按钮禁用，加载完成后恢复可用");

  // 场景 J：Slack 风格原生给自己发消息（Self-DM）+ 连续消息折叠合并 + 日期分割线 + 空框按 ↑ 快捷编辑
  const selfRow = page.locator(".team-side .team-ch-row", { hasText: "我" }).first();
  await selfRow.waitFor();
  await selfRow.click();
  await page.locator(".team-channel-hero").getByText("这是只属于你的空间").waitFor();
  assert.equal(await page.locator('button[title="语音通话"]').count(), 0, "自聊空间不应显示语音通话按钮");
  assert.equal(await page.locator('button[title="视频通话"]').count(), 0, "自聊空间不应显示视频通话按钮");

  const selfTextarea = page.locator(".team-composer textarea");
  await selfTextarea.waitFor();
  await page.waitForFunction(() => {
    const ta = document.querySelector(".team-composer textarea");
    return !!ta && !ta.hasAttribute("disabled");
  });
  await selfTextarea.fill("第一条自聊备忘");
  await selfTextarea.press("Enter");
  await page.locator(".team-feed").getByText("第一条自聊备忘").waitFor();
  await selfTextarea.fill("第二条连续备忘");
  await selfTextarea.press("Enter");
  await page.locator(".team-feed").getByText("第二条连续备忘").waitFor();
  assert.ok(await page.locator(".team-date-divider").count() >= 1, "应展示日期分割线");
  assert.ok(await page.locator(".team-msg.grouped").count() >= 1, "同人短时间内连续发送的消息应折叠合并头像与姓名");

  await page.waitForFunction(() => !document.querySelector(".team-msg.outgoing"));
  // Slack 经典快捷键：空输入框按 ArrowUp 快速编辑自己最近一条消息，修改后 Enter 保存
  await selfTextarea.press("ArrowUp");
  assert.equal(await selfTextarea.inputValue(), "第二条连续备忘", "空输入框按 ↑ 应进入最近一条自己消息的编辑态");
  await selfTextarea.fill("第二条连续备忘（已修订）");
  await selfTextarea.press("Enter");
  await page.locator(".team-feed").getByText("第二条连续备忘（已修订）").waitFor();
  await page.locator(".team-feed").getByText("(已编辑)").waitFor();
  console.log("✓ 场景 J：原生自聊空间（Self-DM）、日期分割线、连续消息合并与 ↑ 快捷编辑验证通过");

  assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join("; ")}`);
  console.log("ALL IM WEB PAGE-LEVEL E2E PASSED");
} finally {
  if (browser) await browser.close();
  dev.stop();
}
