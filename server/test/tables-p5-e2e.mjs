import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18806);
let browser;
try {
  // Create table with 28 columns to exercise merge-aware horizontal virtualization + mobile UX
  const cols = [{ name: "名称", type: "text" }, { name: "金额", type: "number" }];
  for (let i = 1; i <= 26; i++) cols.push({ name: `字段${i}`, type: "text" });
  const table = await dev.api("POST", "/tables", { name: "P5移动端与宽表", columns: cols });
  const rowRes = await dev.api("POST", `/tables/${table.id}/rows`, {
    rows: [
      { 名称: "项目A", 金额: 1200, 字段1: "说明1", 字段2: "说明2" },
      { 名称: "项目B", 金额: 3400, 字段1: "说明3", 字段2: "说明4" },
    ],
  });
  // Add a merge spanning columns 2..4 so merge-aware colVirtual is exercised
  const v0 = table.views[0];
  await dev.api("PATCH", `/tables/${table.id}`, {
    views: [{
      ...v0,
      merges: [{ rows: [rowRes.rows[0].id], columns: [table.columns[2].id, table.columns[3].id] }],
    }],
  });

  browser = await launchBrowser();
  // Mobile iPhone viewport (390x844)
  const page = await browser.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(`${dev.base}/tables/${table.id}`);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.locator("td.dt-cell", { hasText: "项目A" }).waitFor();

  // 1. Wide 28-column table with merges still uses horizontal virtualization (renders far fewer than 30 th cells)
  const thCount = await page.locator("thead th").count();
  assert.ok(thCount < 25, `expected merge-aware horizontal virtualization (<25 th), got ${thCount}`);

  // 2. Mobile 1-tap local Grid <-> Cards toggle (does NOT mutate shared TableView.layout on server)
  const toggleBtn = page.locator(".dt-mobile-layout-btn");
  await toggleBtn.waitFor();
  await toggleBtn.click();
  await page.locator(".dt-cards-grid").waitFor();
  const serverMeta = await dev.api("GET", `/tables/${table.id}`);
  assert.equal(serverMeta.views[0].layout, undefined, "mobile local toggle must not mutate shared TableView.layout");

  // Reload remembers local Cards preference on this device
  await page.reload();
  await page.locator(".dt-cards-grid").waitFor();

  // Toggle back to Grid
  await page.locator(".dt-mobile-layout-btn").click();
  await page.locator("td.dt-cell", { hasText: "项目A" }).waitFor();

  // 3. Mobile Popover opens as Bottom Sheet with scrim & handle
  await page.getByRole("button", { name: "筛选" }).click();
  await page.locator(".dt-pop.dt-pop-sheet").waitFor();
  await page.locator(".dt-sheet-handle").waitFor();
  await page.locator(".dt-pop-scrim").click({ force: true });
  await page.locator(".dt-pop.dt-pop-sheet").waitFor({ state: "detached" });

  assert.deepEqual(errors, [], "zero page errors expected");
  console.log("tables-p5-e2e: ALL 3 CHECKS PASSED");
} finally {
  await browser?.close();
  dev.stop();
}
