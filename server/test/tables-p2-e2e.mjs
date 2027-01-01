import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18802);
let browser;
try {
  const table = await dev.api("POST", "/tables", {
    name: "Phase2 多视图测试表",
    columns: [
      { name: "任务", type: "text" },
      {
        name: "状态",
        type: "select",
        choices: [
          { name: "待办", color: "gray" },
          { name: "进行中", color: "blue" },
          { name: "已完成", color: "green" },
        ],
      },
      { name: "预算", type: "number" },
      { name: "截止", type: "date" },
    ],
  });
  await dev.api("POST", `/tables/${table.id}/rows`, {
    rows: [
      { 任务: "需求评审", 状态: "待办", 预算: 1200, 截止: "2026-04-10" },
      { 任务: "接口联调", 状态: "进行中", 预算: -300, 截止: "2026-04-15" },
      { 任务: "正式发布", 状态: "已完成", 预算: 5000, 截止: "2026-04-20" },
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
  await page.locator("td[data-grid-col='0']").first().waitFor();

  // 1. Grid Grouping: group by 状态 and collapse a group
  await page.getByRole("button", { name: "分组" }).click();
  await page.locator(".dt-pop .dt-picker-item", { hasText: "状态" }).click();
  await page.locator("tr.dt-group-row").first().waitFor();
  const groupCount = await page.locator("tr.dt-group-row").count();
  assert.equal(groupCount, 3, "should render 3 status groups");
  // Collapse first group
  await page.locator("tr.dt-group-row").first().locator(".dt-group-toggle").click();
  assert.equal(await page.locator("tbody tr:not(.dt-group-row):not(.dt-new)").count(), 2, "collapsed group hides its row");
  // Clear grouping
  await page.getByRole("button", { name: /按 状态 分组/ }).click();
  await page.locator(".dt-pop .dt-picker-item", { hasText: "不分组" }).click();
  assert.equal(await page.locator("tr.dt-group-row").count(), 0);

  // 2. Conditional Formatting: highlight 预算 < 0 in yellow
  await page.getByRole("button", { name: "格式" }).click();
  await page.locator(".dt-pop .dt-picker-item", { hasText: "条件格式" }).click();
  await page.getByRole("button", { name: "加规则" }).click();
  const cfRow = page.locator(".dt-cf-row").first();
  await cfRow.locator("select").nth(0).selectOption({ label: "预算" });
  await cfRow.locator("select").nth(1).selectOption("lt");
  await cfRow.locator("input").first().fill("0");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator("td.dt-cell.cf-yellow").waitFor();

  // 宽屏下五种布局都要直接看得见，不能藏在视图栏的横向滚动里
  const hidden = await page.evaluate(() => {
    const bar = document.querySelector(".dt-views").getBoundingClientRect();
    return [...document.querySelectorAll(".dt-layout-switch button")]
      .filter((b) => { const r = b.getBoundingClientRect(); return r.left < bar.left - 1 || r.right > bar.right + 1; })
      .map((b) => b.dataset.layout);
  });
  assert.deepEqual(hidden, []);

  // 3. Board (Kanban) view: lanes + create card in lane
  await page.locator(".dt-layout-switch button[data-layout='board']").click();
  await page.locator(".dt-lane[data-lane='待办']").waitFor();
  assert.equal(await page.locator(".dt-lane[data-lane='待办'] .dt-bcard").count(), 1);
  assert.equal(await page.locator(".dt-lane[data-lane='进行中'] .dt-bcard").count(), 1);

  // 4. Calendar view: renders April 2026 events
  await page.locator(".dt-layout-switch button[data-layout='calendar']").click();
  await page.locator(".dt-cal-grid").waitFor();
  await page.locator(".dt-cal-ev", { hasText: "需求评审" }).waitFor();

  // 5. Cards (Gallery) view
  await page.locator(".dt-layout-switch button[data-layout='cards']").click();
  await page.locator(".dt-cards-grid .dt-card-item").first().waitFor();
  assert.equal(await page.locator(".dt-cards-grid .dt-card-item").count(), 3);

  // 6. Stats (Dashboard) view + Add chart to dashboard + persist across reload
  await page.locator(".dt-layout-switch button[data-layout='stats']").click();
  await page.locator(".dt-kpi-grid .dt-kpi-card").first().waitFor();
  await page.getByRole("button", { name: "添加图表" }).click();
  await page.getByRole("button", { name: "添加到仪表盘" }).click();
  await page.locator(".dt-dash-card button[aria-label='删除图表']").first().waitFor();
  // Wait for personalSync / API write to persist layout + saved chart + condFormats to server before reload
  for (let i = 0; i < 40; i++) {
    const m = await dev.api("GET", `/tables/${table.id}`);
    const v = m.views?.[0];
    if (v?.layout === "stats" && v?.charts?.length && v?.condFormats?.length) break;
    await page.waitForTimeout(150);
  }

  // Reload and verify layout ("stats") + saved dashboard chart + conditional format persisted
  await page.reload();
  await page.locator(".dt-dash-card button[aria-label='删除图表']").first().waitFor();
  await page.locator(".dt-layout-switch button[data-layout='grid']").click();
  await page.locator("td.dt-cell.cf-yellow").waitFor();

  assert.deepEqual(errors, [], "zero page errors expected");
  console.log("tables-p2-e2e: ALL 6 CHECKS PASSED");
} finally {
  await browser?.close();
  dev.stop();
}
