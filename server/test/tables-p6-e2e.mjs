import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18807);
let browser;
try {
  const table = await dev.api("POST", "/tables", {
    name: "P6表单与自动化",
    columns: [
      { name: "姓名", type: "text" },
      { name: "阶段", type: "select", choices: [{ name: "待处理", color: "gray" }, { name: "已完成", color: "green" }] },
      { name: "复核备注", type: "text" },
    ],
  });

  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(`${dev.base}/tables/${table.id}`);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.locator(".dt-add-row").waitFor();

  // 1. Create an Automation rule (when 阶段 becomes 已完成 -> set 复核备注 = "自动标记完成")
  await page.locator(".dt-toolbar").getByRole("button", { name: "更多" }).click();
  await page.getByRole("menuitem", { name: "自动化规则" }).click();
  await page.locator(".modal").waitFor();
  await page.locator(".modal .field input").first().fill("完成自动复核");
  await page.locator(".modal select").nth(0).selectOption("field_changed");
  await page.locator(".modal .dt-filter-row").first().locator("select").selectOption({ label: "阶段" });
  await page.locator(".modal .dt-filter-row").first().locator("input").fill("已完成");
  await page.locator(".modal .dt-filter-row").nth(1).locator("select").selectOption({ label: "复核备注" });
  await page.locator(".modal .dt-filter-row").nth(1).locator("input").fill("自动标记:{姓名}");
  await page.getByRole("button", { name: "添加规则" }).click();
  await page.locator(".dt-extra-card", { hasText: "完成自动复核" }).waitFor();
  await page.getByRole("button", { name: "完成", exact: true }).click();

  // 2. Create a Public Form from More menu -> 收集表单
  await page.locator(".dt-toolbar").getByRole("button", { name: "更多" }).click();
  await page.getByRole("menuitem", { name: "收集表单" }).click();
  await page.locator(".modal").waitFor();
  await page.getByRole("button", { name: "生成公开表单链接" }).click();
  const openLink = page.locator(".dt-extra-card a", { hasText: "打开" }).first();
  await openLink.waitFor();
  const formUrl = await openLink.getAttribute("href");
  assert.ok(formUrl && formUrl.includes("/f/#"), `expected public form URL, got ${formUrl}`);
  await page.getByRole("button", { name: "完成", exact: true }).click();

  // 3. Open the public form in a completely unauthenticated context and submit a response
  const anonCtx = await browser.newContext({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 800, height: 800 } });
  const formPage = await anonCtx.newPage();
  formPage.setDefaultTimeout(12000);
  formPage.on("pageerror", (e) => errors.push(e.message));
  await formPage.goto(formUrl);
  await formPage.locator(".dt-pubform-head h1").waitFor();
  await formPage.locator(".dt-pubform-field textarea").first().fill("王小明");
  await formPage.locator(".dt-pubform-field select").first().selectOption("已完成");
  await formPage.getByRole("button", { name: "提交", exact: true }).click();
  await formPage.locator(".dt-pubform-done").waitFor();
  await anonCtx.close();

  // 4. Reload table in authenticated browser: verify form submission row exists AND automation populated 复核备注!
  await page.reload();
  await page.getByRole("cell", { name: "王小明", exact: true }).waitFor();
  await page.locator("td.dt-cell", { hasText: "自动标记:王小明" }).waitFor();

  assert.deepEqual(errors, [], "zero page errors expected");
  console.log("tables-p6-e2e: ALL 4 CHECKS PASSED");
} finally {
  await browser?.close();
  dev.stop();
}
