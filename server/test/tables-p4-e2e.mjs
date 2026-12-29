import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18805);
let browser;
try {
  const orders = await dev.api("POST", "/tables", {
    name: "P4订单",
    columns: [
      { name: "订单名", type: "text" },
      { name: "状态", type: "select", choices: [{ name: "已付", color: "green" }, { name: "待付", color: "gray" }] },
      { name: "金额", type: "number" },
    ],
  });
  const oRes = await dev.api("POST", `/tables/${orders.id}/rows`, {
    rows: [
      { 订单名: "单1", 状态: "已付", 金额: 1200 },
      { 订单名: "单2", 状态: "待付", 金额: 800 },
      { 订单名: "单3", 状态: "已付", 金额: 300 },
    ],
  });

  const table = await dev.api("POST", "/tables", {
    name: "P4客户台账",
    columns: [
      { name: "客户名", type: "text" },
      { name: "单价", type: "number" },
      { name: "签约日", type: "date" },
    ],
  });
  await dev.api("POST", `/tables/${table.id}/columns`, {
    column: { name: "订单", type: "relation", target: { table: orders.id } },
  });
  await dev.api("POST", `/tables/${table.id}/rows`, {
    rows: [
      { 客户名: "星辰科技", 单价: 100, 签约日: "2026-05-01", 订单: [oRes.rows[0].id, oRes.rows[1].id, oRes.rows[2].id] },
      { 客户名: "远航集团", 单价: 250, 签约日: "2026-05-04", 订单: [oRes.rows[1].id] },
    ],
  });

  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(12000);
  // 画面卡顿时下一帧来得晚：选完补全接着打字，光标不能被晚到的一帧拉回去
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (f) => window.setTimeout(() => raf(f), 60);
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(`${dev.base}/tables/${table.id}`);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.locator("td.dt-cell", { hasText: "星辰科技" }).waitFor();

  // Open Add Column dialog and select Formula type
  await page.locator("th.dt-add button").click();
  await page.locator(".modal").waitFor();
  await page.locator(".modal .dt-types button", { hasText: "公式" }).click();
  await page.locator(".modal .field input").first().fill("已付总额");

  const ta = page.locator(".dt-feditor-ta");
  await ta.waitFor();

  // 1. Function autocomplete + active signature bar
  await ta.click();
  await ta.type("SUMI");
  await page.locator(".dt-fcomplete-item", { hasText: "SUMIF" }).waitFor();
  await ta.press("Enter");
  await page.locator(".dt-fsig-code", { hasText: "SUMIF(" }).waitFor();

  // 2. Column & relation sub-column autocomplete via `{`
  await ta.type("{订单.");
  await page.locator(".dt-fcomplete-item", { hasText: "{订单.状态}" }).waitFor();
  await page.locator(".dt-fcomplete-item", { hasText: "{订单.状态}" }).dispatchEvent("mousedown");
  await ta.type(', "已付", {订单.金额})');
  assert.equal(await ta.inputValue(), 'SUMIF({订单.状态}, "已付", {订单.金额})');

  // 3. Real-time 3-row preview computes 1500 and 0
  await page.locator(".dt-fpreview-row", { hasText: "星辰科技" }).locator(".dt-fpreview-val", { hasText: "1500" }).waitFor();
  await page.locator(".dt-fpreview-row", { hasText: "远航集团" }).locator(".dt-fpreview-val", { hasText: "0" }).waitFor();

  // 4. Instant error diagnostic on broken ref, then restore & save
  await ta.fill("{不存在列} + 1");
  await page.locator(".dt-fdiag.err", { hasText: "不存在列" }).waitFor();
  await ta.fill('SUMIF({订单.状态}, "已付", {订单.金额})');
  await page.locator(".dt-fpreview-val", { hasText: "1500" }).waitFor();

  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator("td.dt-cell", { hasText: "1500" }).waitFor();

  assert.deepEqual(errors, [], "zero page errors expected");
  console.log("tables-p4-e2e: ALL 4 CHECKS PASSED");
} finally {
  await browser?.close();
  dev.stop();
}
