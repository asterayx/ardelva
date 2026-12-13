// 在隔离开发服务器上验证组织入口、网络错误、重试和剪贴板拒绝。
import { launchBrowser, startDevServer } from "./embed/host.mjs";
import assert from "node:assert/strict";

const dev = await startDevServer(18785);
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const tab = name => page.locator(".tabs button", { hasText: name }).click();
  const failOnce = pattern => page.route(pattern, route => route.fulfill({
    status: 503, json: { error: "测试中断" },
  }), { times: 1 });
  await page.goto(dev.base + "/settings");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await click("进入");
  await click("新建组织");
  await failOnce("**/api/o/*/members");
  const name = page.getByLabel("组织名称", { exact: true });
  await name.fill("组织测试");
  await name.press("Enter");
  await page.locator("h1.page-title", { hasText: "组织测试" }).waitFor();
  const orgUrl = page.url();
  await page.getByRole("alert").getByText("重试").click();
  await page.getByText("你", { exact: true }).waitFor();
  await tab("组");
  await page.getByText("还没有组", { exact: true }).waitFor();
  await failOnce("**/api/o/*/invites");
  await tab("邀请");
  await page.getByRole("alert").getByText("重试").click();
  await page.getByText("暂无待处理的邀请").waitFor();
  await click("生成链接");
  const url = await page.locator(".notice .mono").innerText();
  assert.ok(url.startsWith(dev.base + "/join/"));
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async () => { throw new Error("denied"); },
  } }));
  await click("复制");
  await page.getByText("复制失败，请手动复制链接").waitFor();
  assert.equal(await page.getByText("已复制", { exact: true }).count(), 0);
  await page.goto(url);
  await click("打开组织");
  await page.waitForURL(orgUrl);
  const { note } = await dev.api("PUT", "/notes/file", { path: "周报.md", content: "只读正文", baseRev: 0 });
  await page.goto(dev.base + "/notes/" + note.id);
  await page.locator(".notes-main .topbar .row-menu > button").click();
  await click("链接分享");
  await page.locator('.link-modes [aria-pressed="true"]', { hasText: "实时只读" }).waitFor();
  assert.equal(await page.locator(".link-panel option").count(), 1);
  await click("预览分享内容");
  await click("创建链接");
  const shared = await page.getByLabel("分享地址").inputValue();
  const reader = await browser.newPage({ locale: "zh-CN" });
  await reader.goto(shared);
  await reader.getByPlaceholder("访问令牌").fill(dev.token);
  assert.equal(await reader.locator(".link-document").count(), 0);
  await reader.getByRole("button", { name: "进入", exact: true }).click();
  await reader.getByText("只读正文").waitFor();
  await page.goto(orgUrl);
  await tab("链接分享");
  await page.locator(".link-row", { hasText: "周报" }).waitFor();
  assert.doesNotMatch(await page.locator(".link-row").innerText(), /只读正文|\/l\/#/);
  await click("撤销链接");
  await click("确认撤销");
  await page.getByText("还没有分享链接").waitFor();
  await reader.reload();
  await reader.getByText(/链接可能已撤销/).waitFor();
  await reader.close();
  await tab("设置");
  const toggle = page.getByLabel("允许公开分享");
  assert.equal(await toggle.isChecked(), false);
  await page.locator(".row", { hasText: "允许公开分享" }).locator("label").click();
  await page.locator('input[aria-label="允许公开分享"]:checked').waitFor({ state: "attached" });
  assert.equal((await dev.api("GET", "/links")).publicAllowed, true);
  await tab("模型和服务");
  await page.locator("h2", { hasText: "模型服务商" }).first().waitFor();
  await tab("用量");
  await page.getByText("0 次对话", { exact: true }).waitFor();
  await page.evaluate(() => localStorage.setItem("ardelva.lang", "en"));
  await page.reload();
  await page.getByText("1 member", { exact: false }).waitFor();
  await tab("Usage");
  await page.getByText("0 runs", { exact: true }).waitFor();
  await page.getByText("30 days", { exact: true }).waitFor();
  // 刷新期间发生降级，用量页和管理员入口必须一起消失。
  const path = new URL(orgUrl).pathname.replace("/org/", "/o/");
  const info = await dev.api("GET", path);
  await page.route("**/api" + path, route => route.fulfill({ json: { ...info, role: "member" } }));
  await dev.api("POST", "/config/ops", { ops: [] });
  await page.locator(".tabs button.on", { hasText: "Members" }).waitFor();
  assert.equal(await page.getByText("0 runs", { exact: true }).count(), 0);
  assert.equal(await page.locator(".tabs button", { hasText: "Usage" }).count(), 0);
  assert.deepEqual(errors, []);
  console.log("[org-web] ALL PASSED");
} finally {
  await browser?.close();
  dev.stop();
}
