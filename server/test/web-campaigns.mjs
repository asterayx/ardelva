import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

// Only preview synthetic data. Never approve a real provider request.
const dev = await startDevServer(19386, "mail-tester", {}, "PERSONAL_STORAGE=server\nMAIL_OUTBOUND_MODE=live\n");
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, locale: "zh-CN" });
  page.setDefaultTimeout(12000);
  page.on("pageerror", (e) => console.error(e.message));
  await page.goto(dev.base + "/tables");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("进入").click();
  await page.locator(".main").waitFor();
  const id = await page.evaluate(async () => {
    const { api } = await import("/web/lib/api.ts");
    const table = await api("POST", "/tables", {
      name: "客户名单",
      columns: ["邮箱", "邮件主题", "邮件正文"].map((name) => ({ name, type: "text" })),
    });
    await api("POST", "/tables/" + table.id + "/rows", {
      rows: [{ 邮箱: "test@example.org", 邮件主题: "合作", 邮件正文: "Hello" }],
    });
    await api("POST", "/mail/campaigns", {
      action: "configure",
      id: "smartlead",
      campaign: "241",
      password: "test",
      webhook: "whsec_" + btoa("test".repeat(8)),
      limit: 10,
      outreach: true,
    });
    await api("POST", "/mail/campaigns", {
      action: "configure",
      id: "ses",
      from: "test@example.org",
      username: "ABCDEF1234567890",
      password: "test",
      webhook: "x".repeat(32),
      region: "us-east-1",
      configurationSet: "events",
      limit: 10,
      newsletter: true,
    });
    return table.id;
  });
  await page.goto(dev.base + "/tables/" + id);
  await page.locator("td.dt-idx[data-grid-row]").first().waitFor();
  await page.locator("th.dt-idx input").first().check();
  await button("邮件活动").click();
  await page.locator(".campaign").getByLabel("发件渠道").selectOption("smartlead");
  await button("预览收件人与邮件").click();
  await page.getByText("可提交 1 封，排除 0 条").waitFor();
  assert.ok(await button("确认导入活动").isDisabled());
  await page.getByText("Hello", { exact: true }).last().waitFor();
  await button("返回修改").click();
  await page.locator(".campaign").getByLabel("发件场景").selectOption("newsletter");
  await page.locator(".campaign").getByLabel("发件渠道").selectOption("ses");
  await page.locator(".campaign").getByLabel("邮件主题", { exact: true }).fill("月报");
  await page.locator(".campaign").getByLabel("邮件正文", { exact: true }).fill("Hello readers");
  await button("预览收件人与邮件").click();
  await page.getByText("可提交 0 封，排除 1 条").waitFor();
  assert.ok(await button("确认发送").isDisabled());
  await button("返回修改").click();
  await button("订阅与停发").click();
  await page.locator(".campaign").getByLabel("许可来源与时间，或停发原因").fill("Test signup 2026-12-01");
  await button("确认更新所选地址").click();
  await button("准备邮件").click();
  await button("预览试发给自己").click();
  await page.getByText("可提交 1 封，排除 0 条").waitFor();
  assert.ok(await button("确认试发给自己").isDisabled());
  await button("返回修改").click();
  await button("投递记录").click();
  await page.getByText(/本表还没有邮件活动/).waitFor();
  assert.deepEqual((await dev.api("GET", "/mail/campaigns")).campaigns, []);
  await page.goto(dev.base + "/settings#mail");
  await page.getByRole("button", { name: /全部邮件活动/ }).click();
  await page.getByText("暂无邮件活动").waitFor();
  console.log("Campaign preview and account-wide controls passed without sending");
} finally {
  await browser?.close();
  dev.stop();
}
