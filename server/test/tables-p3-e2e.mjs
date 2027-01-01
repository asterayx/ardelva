import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18804);
let browser;
try {
  // Create target Orders table
  const orders = await dev.api("POST", "/tables", {
    name: "订单明细",
    columns: [
      { name: "订单名", type: "text" },
      { name: "金额", type: "number" },
      { name: "阶段", type: "select", choices: [{ name: "已签约", color: "green" }, { name: "跟进中", color: "blue" }] },
    ],
  });
  const oRes = await dev.api("POST", `/tables/${orders.id}/rows`, {
    rows: [
      { 订单名: "年度订阅", 金额: 1000, 阶段: "已签约" },
      { 订单名: "定制服务", 金额: 2500, 阶段: "跟进中" },
    ],
  });

  // Create main table with Phase 3 field types + constraints
  const table = await dev.api("POST", "/tables", {
    name: "Phase3 客户总表",
    columns: [
      { name: "客户", type: "text", required: true, unique: true },
      { name: "编号", type: "auto_number", prefix: "VIP-", pad: 3 },
      { name: "官网", type: "url" },
      { name: "星级", type: "rating", max: 5 },
      { name: "进度", type: "progress", defaultValue: 20 },
      { name: "创建时间", type: "created_time" },
    ],
  });
  // Add relation + lookup + rollup
  let meta = await dev.api("POST", `/tables/${table.id}/columns`, {
    column: { name: "订单", type: "relation", target: { table: orders.id } },
  });
  const relCol = meta.columns.find((c) => c.name === "订单");
  meta = await dev.api("POST", `/tables/${table.id}/columns`, {
    column: { name: "订单总额", type: "rollup", rollup: { relationCol: relCol.id, targetCol: orders.columns[1].id, fn: "sum" }, format: { style: "currency", symbol: "¥", decimals: 0 } },
  });

  await dev.api("POST", `/tables/${table.id}/rows`, {
    rows: [
      { 客户: "阿尔法", 官网: "https://alpha.example.com", 星级: 3, 进度: 60, 订单: [oRes.rows[0].id, oRes.rows[1].id] },
      { 客户: "贝塔", 官网: "beta.example.com", 星级: 5, 进度: 100 },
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
  await page.locator(".dt-autonum", { hasText: "VIP-001" }).waitFor();

  // 1. Verify Phase 3 renderers: auto_number, url link, rating stars, progress bar, created_time, rollup currency
  await page.locator("a.dt-ext-link[href='https://alpha.example.com']").waitFor();
  await page.locator(".dt-progress-val", { hasText: "60%" }).waitFor();
  await page.locator("td.dt-cell", { hasText: "¥3,500" }).waitFor();
  assert.ok(await page.locator(".dt-systime").first().textContent());

  // 2. Click star rating directly in grid to change row 0 from 3 stars to 5 stars
  await page.locator("tbody tr").nth(0).locator(".dt-star-btn").nth(4).click();
  await page.waitForTimeout(300);
  assert.equal(await page.locator("tbody tr").nth(0).locator(".dt-star-btn.on").count(), 5);

  // 3. Deferred Row Creation when required column exists (opens RowDialog with 创建 button)
  await page.locator(".dt-add-row").click();
  await page.locator(".modal .dt-req").first().waitFor();
  await page.locator(".modal .dt-form textarea").first().fill("伽马");
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await page.locator(".dt-autonum", { hasText: "VIP-003" }).waitFor();

  // 4. Nested filterGroups UI: add a filter group (进度 >= 80 OR 客户 == 阿尔法)
  await page.getByRole("button", { name: "筛选" }).click();
  await page.getByRole("button", { name: "加条件组" }).click();
  const grp = page.locator(".dt-filter-group").first();
  await grp.locator("select").nth(0).selectOption({ label: "进度" });
  await grp.locator("select").nth(1).selectOption("gte");
  await grp.locator("input").first().fill("80");
  await grp.getByRole("button", { name: "组内加条件" }).click();
  const row2 = grp.locator(".dt-filter-row").nth(1);
  await row2.locator("select").nth(0).selectOption({ label: "客户" });
  await row2.locator("select").nth(1).selectOption("eq");
  await row2.locator("input").first().fill("阿尔法");
  await row2.locator("input").first().press("Enter");
  await page.locator(".dt-foot", { hasText: "2 行符合条件" }).waitFor();

  assert.deepEqual(errors, [], "zero page errors expected");
  console.log("tables-p3-e2e: ALL 4 CHECKS PASSED");
} finally {
  await browser?.close();
  dev.stop();
}
