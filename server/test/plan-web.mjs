// CHROMIUM_PATH=/usr/bin/chromium node test/plan-web.mjs
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";
const dev = await startDevServer(18847, "plan-test", {}, "PERSONAL_STORAGE=sync\n");
const browser = await launchBrowser();
const page = await browser.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1280, height: 860 } });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.setDefaultTimeout(15000);
const click = (name) => page.getByRole("button", { name, exact: true }).click();
try {
  await page.goto(dev.base + "/chat");
  await page.locator("input").first().fill(dev.token);
  await page.locator("form button, .login-card button").last().click();
  await page.locator(".composer textarea").waitFor();
  await page.goto(dev.base + "/plan/calendar");
  await click("新建");
  await page.getByLabel("标题", { exact: true }).fill("跨时区计划");
  await page.locator(".cal-times input").first().fill("2027-01-15");
  await page.locator(".cal-times input[type=time]").first().fill("10:00");
  await page.locator(".cal-times input[type=time]").last().fill("11:00");
  await page.locator("details summary").filter({ hasText: "时区" }).first().click();
  await page.locator("details input[list]").first().fill("America/New_York");
  await page.locator("p.cal-hint").filter({ hasText: "23:00" }).first().waitFor();
  await click("保存");
  await page.getByLabel("标题", { exact: true }).waitFor({ state: "hidden" });
  await page.goto(dev.base + "/plan/calendar?date=2027-01-15");
  await page.getByText("跨时区计划", { exact: true }).first().waitFor();
  console.log("calendar OK");
  await page.goto(dev.base + "/plan/todo");
  await page.getByRole("button", { name: /收件箱/ }).click();
  await page.locator(".modal .field input").first().fill("准备报价");
  await click("保存");
  const row = page.locator(".todo-row").filter({ hasText: "准备报价" }).first();
  await row.click({ button: "right" });
  await page.getByText("理清待办", { exact: true }).first().click();
  await page.locator(".modal select").first().selectOption("next");
  await click("保存");
  await page.locator(".modal").waitFor({ state: "hidden" });
  await page.getByLabel("GTD", { exact: true }).selectOption("next");
  await row.waitFor();
  assert.doesNotMatch(await row.innerText(), /#gtd\//);
  console.log("GTD OK");
  await page.goto(dev.base + "/plan");
  await click("今日建议与周回顾");
  await page
    .locator(".modal summary")
    .filter({ hasText: /下一步行动.*1/ })
    .waitFor();
  await click("保存周回顾");
  await page
    .getByText(/^回顾\/.*\.md$/)
    .first()
    .waitFor();
  await page.keyboard.press("Escape");
  await click("多人排期");
  await page.locator(".modal select").first().selectOption("+");
  await page.locator(".modal input[list]").first().fill("Asia/Tokyo");
  await page.getByRole("button", { name: "检查并安排" }).first().waitFor();
  assert.deepEqual(errors, []);
  console.log("review and scheduling OK");
} catch (e) {
  console.error(errors, (await page.locator("body").innerText()).slice(-550));
  throw e;
} finally {
  await browser.close();
  dev.stop();
}
