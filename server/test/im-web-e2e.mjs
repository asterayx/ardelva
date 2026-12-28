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

  assert.deepEqual(pageErrors, [], `页面出现未捕获错误: ${pageErrors.join("; ")}`);
  console.log("ALL IM WEB PAGE-LEVEL E2E PASSED");
} finally {
  if (browser) await browser.close();
  dev.stop();
}
