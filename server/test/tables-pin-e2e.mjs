import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18805);
let browser;
try {
  const table = await dev.api("POST", "/tables", {
    name: "行列锁定测试表",
    columns: [
      { name: "Product SKU", type: "text" },
      { name: "Category", type: "text" },
      { name: "List Price", type: "number" },
      { name: "Net Margin", type: "number" },
      { name: "Stock", type: "number" },
      { name: "Notes", type: "text" },
      { name: "Warehouse", type: "text" },
      { name: "Supplier", type: "text" },
      { name: "Region", type: "text" },
      { name: "Owner", type: "text" },
    ],
  });
  const seedRows = Array.from({ length: 45 }, (_, i) => ({
    "Product SKU": `SKU-${String(i + 1).padStart(2, "0")}`,
    Category: i % 2 === 0 ? "Hardware" : "Software",
    "List Price": 100 + i * 10,
    "Net Margin": 50 + i,
    Stock: 20 + i,
    Notes: `Detail note for item ${i + 1}`,
    Warehouse: `WH-${(i % 4) + 1}`,
    Supplier: `Vendor ${(i % 3) + 1}`,
    Region: i % 2 === 0 ? "US-West" : "APAC",
    Owner: `Owner ${(i % 5) + 1}`,
  }));
  await dev.api("POST", `/tables/${table.id}/rows`, { rows: seedRows });

  // Add a summary footer on Col 0 and Col 3 so we also verify tfoot alignment
  const meta0 = await dev.api("GET", `/tables/${table.id}`);
  const cols = meta0.columns;
  await dev.api("PATCH", `/tables/${table.id}`, {
    views: [{
      ...meta0.views[0],
      summaries: { [cols[0].id]: "count", [cols[3].id]: "sum" },
    }],
  });

  browser = await launchBrowser();

  // ── 1. Mobile (390px): default pins 0 cols so header, body, and footer scroll left in exact lockstep ──
  const mobile = await browser.newPage({
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    viewport: { width: 390, height: 760 },
  });
  mobile.setDefaultTimeout(12000);
  const errors = [];
  mobile.on("pageerror", (e) => errors.push(`mobile: ${e.message}`));

  await mobile.goto(`${dev.base}/tables/${table.id}`);
  await mobile.getByPlaceholder("访问令牌").fill(dev.token);
  await mobile.getByRole("button", { name: "进入", exact: true }).click();
  await mobile.locator("td[data-grid-col='0']").first().waitFor();

  assert.equal(await mobile.locator("thead th.dt-frozen").count(), 0, "Mobile default should pin 0 columns");

  const measureCol0 = async (page) => page.evaluate(() => {
    const th = document.querySelector("thead th:nth-child(2)");
    const td = document.querySelector("tbody td[data-grid-col='0']");
    const tf = document.querySelector("tfoot td:nth-child(2)");
    return {
      thLeft: th.getBoundingClientRect().left,
      tdLeft: td.getBoundingClientRect().left,
      tfLeft: tf.getBoundingClientRect().left,
    };
  });

  const beforeMob = await measureCol0(mobile);
  assert.ok(Math.abs(beforeMob.thLeft - beforeMob.tdLeft) <= 1, "Initial col 0 header/body aligned");
  assert.ok(Math.abs(beforeMob.thLeft - beforeMob.tfLeft) <= 1, "Initial col 0 header/footer aligned");

  await mobile.evaluate(() => {
    const wrap = document.querySelector(".dt-wrap");
    wrap.scrollLeft = 220;
  });
  await mobile.waitForTimeout(80);

  const afterMob = await measureCol0(mobile);
  assert.ok(beforeMob.thLeft - afterMob.thLeft >= 180, "Mobile default col 0 header scrolls left");
  assert.ok(Math.abs(afterMob.thLeft - afterMob.tdLeft) <= 1, "Mobile default col 0 header & body stay aligned after scroll");
  assert.ok(Math.abs(afterMob.thLeft - afterMob.tfLeft) <= 1, "Mobile default col 0 header & footer stay aligned after scroll");

  // ── 2. Mobile (390px): explicitly pin non-contiguous Col 0 (SKU) & Col 3 (Net Margin) ──
  await mobile.evaluate(() => { document.querySelector(".dt-wrap").scrollLeft = 0; });
  await mobile.waitForTimeout(50);

  const waitServerView = async (pred, label) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const m = await dev.api("GET", `/tables/${table.id}`);
      if (pred(m.views[0])) return m.views[0];
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out waiting for server view: ${label}`);
  };

  await mobile.locator("thead th:nth-child(2) .dt-th").click();
  await mobile.locator(".ctx-menu").getByText("锁定这一列", { exact: true }).click();
  await mobile.locator("thead th:nth-child(2).dt-frozen").waitFor();

  // Scroll right to reach Col 3 header and pin it too
  await mobile.evaluate(() => { document.querySelector(".dt-wrap").scrollLeft = 220; });
  await mobile.waitForTimeout(50);
  await mobile.locator("thead th:nth-child(5) .dt-th").click();
  await mobile.locator(".ctx-menu").getByText("锁定这一列", { exact: true }).click();
  await mobile.locator("thead th:nth-child(5).dt-frozen").waitFor();

  // Verify personalSync converges both non-contiguous pinned columns to server SSOT
  await waitServerView((v) => v.frozenCols?.length === 2 && v.frozenCols[0] === cols[0].id && v.frozenCols[1] === cols[3].id, "2 non-contiguous frozenCols");

  // Swipe far left (scrollLeft = 450): Col 0 & Col 3 must stay docked in lockstep across thead/tbody/tfoot
  await mobile.evaluate(() => { document.querySelector(".dt-wrap").scrollLeft = 450; });
  await mobile.waitForTimeout(80);

  const pinnedMob = await mobile.evaluate(() => {
    const wrapLeft = document.querySelector(".dt-wrap").getBoundingClientRect().left;
    const col0Th = document.querySelector("thead th:nth-child(2)").getBoundingClientRect();
    const col0Td = document.querySelector("tbody td[data-grid-col='0']").getBoundingClientRect();
    const col0Tf = document.querySelector("tfoot td:nth-child(2)").getBoundingClientRect();
    const col3Th = document.querySelector("thead th:nth-child(5)").getBoundingClientRect();
    const col3Td = document.querySelector("tbody td[data-grid-col='3']").getBoundingClientRect();
    const col3Tf = document.querySelector("tfoot td:nth-child(5)").getBoundingClientRect();
    const col1Td = document.querySelector("tbody td[data-grid-col='1']").getBoundingClientRect();
    return {
      wrapLeft,
      col0ThLeft: col0Th.left - wrapLeft,
      col0TdLeft: col0Td.left - wrapLeft,
      col0TfLeft: col0Tf.left - wrapLeft,
      col0Width: col0Th.width,
      col3ThLeft: col3Th.left - wrapLeft,
      col3TdLeft: col3Td.left - wrapLeft,
      col3TfLeft: col3Tf.left - wrapLeft,
      col1TdLeft: col1Td.left - wrapLeft,
    };
  });

  // Col 0 docked right after index column (44px)
  assert.ok(Math.abs(pinnedMob.col0ThLeft - 44) <= 2, `Col 0 header docked at ~44px (got ${pinnedMob.col0ThLeft})`);
  assert.ok(Math.abs(pinnedMob.col0ThLeft - pinnedMob.col0TdLeft) <= 1, "Col 0 header & body locked together");
  assert.ok(Math.abs(pinnedMob.col0ThLeft - pinnedMob.col0TfLeft) <= 1, "Col 0 header & footer locked together");
  // Col 3 docked right after Col 0 (44 + col0Width)
  const expectedCol3 = 44 + pinnedMob.col0Width;
  assert.ok(Math.abs(pinnedMob.col3ThLeft - expectedCol3) <= 2, `Col 3 header docked at ~${expectedCol3}px (got ${pinnedMob.col3ThLeft})`);
  assert.ok(Math.abs(pinnedMob.col3ThLeft - pinnedMob.col3TdLeft) <= 1, "Col 3 header & body locked together");
  assert.ok(Math.abs(pinnedMob.col3ThLeft - pinnedMob.col3TfLeft) <= 1, "Col 3 header & footer locked together");
  // Col 1 (unpinned) scrolled far under Col 0
  assert.ok(pinnedMob.col1TdLeft < 0, `Unpinned Col 1 should scroll left (got ${pinnedMob.col1TdLeft})`);

  await mobile.close();

  // ── 3. Desktop (960x620): non-contiguous pinned rows (Row 2 & Row 6) stay docked under thead through virtual scroll ──
  const desktop = await browser.newPage({
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    viewport: { width: 960, height: 620 },
  });
  desktop.setDefaultTimeout(12000);
  desktop.on("pageerror", (e) => errors.push(`desktop: ${e.message}`));

  await desktop.goto(`${dev.base}/tables/${table.id}`);
  await desktop.getByPlaceholder("访问令牌").fill(dev.token);
  await desktop.getByRole("button", { name: "进入", exact: true }).click();
  await desktop.locator("td[data-grid-col='0']").first().waitFor();

  // Persisted non-contiguous column pins from step 2 must also be active on desktop!
  assert.equal(await desktop.locator("thead th.dt-frozen").count(), 2, "Persisted non-contiguous pinned columns survive reload");

  // Pin Row 2 (index 1: SKU-02) via row number menu, and Row 6 (index 5: SKU-06) via cell context menu
  await desktop.locator("td[data-grid-row='1'] .dt-num").click();
  await desktop.locator(".ctx-menu").getByText("锁定这一行", { exact: true }).click();
  await desktop.locator("td[data-grid-row='1'][data-pinned-row='1']").waitFor();

  await desktop.locator("td[data-grid-row='5']").locator("..").locator("td[data-grid-col='1']").click({ button: "right" });
  await desktop.locator(".ctx-menu").getByText("锁定这一行", { exact: true }).click();
  await desktop.locator("td[data-grid-row='5'][data-pinned-row='1']").waitFor();
  await waitServerView((v) => v.frozenRows?.length === 2, "2 non-contiguous frozenRows");

  // Scroll down past row 25 AND right (triggers virtual window shift where start > 5 -> pinnedAbove kicks in!)
  await desktop.evaluate(() => {
    const wrap = document.querySelector(".dt-wrap");
    wrap.scrollTop = 900;
    wrap.scrollLeft = 360;
  });
  await desktop.waitForTimeout(150);

  const pinnedVert = await desktop.evaluate(() => {
    const wrapRect = document.querySelector(".dt-wrap").getBoundingClientRect();
    const thRect = document.querySelector("thead th:nth-child(2)").getBoundingClientRect();
    const r1Cell = document.querySelector("td[data-grid-row='1']").parentElement.querySelector("td[data-grid-col='0']").getBoundingClientRect();
    const r1Col3 = document.querySelector("td[data-grid-row='1']").parentElement.querySelector("td[data-grid-col='3']").getBoundingClientRect();
    const r5Cell = document.querySelector("td[data-grid-row='5']").parentElement.querySelector("td[data-grid-col='0']").getBoundingClientRect();
    const r1Text = document.querySelector("td[data-grid-row='1']").parentElement.querySelector("td[data-grid-col='0']").textContent?.trim();
    const r5Text = document.querySelector("td[data-grid-row='5']").parentElement.querySelector("td[data-grid-col='0']").textContent?.trim();
    return {
      thBottom: thRect.bottom - wrapRect.top,
      thLeft: thRect.left - wrapRect.left,
      thWidth: thRect.width,
      r1Top: r1Cell.top - wrapRect.top,
      r1Left: r1Cell.left - wrapRect.left,
      r1Col3Left: r1Col3.left - wrapRect.left,
      r1Height: r1Cell.height,
      r5Top: r5Cell.top - wrapRect.top,
      r1Text,
      r5Text,
    };
  });

  assert.equal(pinnedVert.r1Text, "SKU-02");
  assert.equal(pinnedVert.r5Text, "SKU-06");
  assert.ok(Math.abs(pinnedVert.r1Top - pinnedVert.thBottom) <= 2, `Row 2 docked right under thead th (${pinnedVert.r1Top} vs ${pinnedVert.thBottom})`);
  assert.ok(Math.abs(pinnedVert.r5Top - (pinnedVert.thBottom + pinnedVert.r1Height)) <= 2, `Row 6 docked right under Row 2 (${pinnedVert.r5Top} vs ${pinnedVert.thBottom + pinnedVert.r1Height})`);
  // 2D intersection check: Row 2's Col 0 & Col 3 remain horizontally docked too
  assert.ok(Math.abs(pinnedVert.r1Left - pinnedVert.thLeft) <= 1, `Row 2 Col 0 docked in both axes (${pinnedVert.r1Left} vs ${pinnedVert.thLeft})`);
  assert.ok(Math.abs(pinnedVert.r1Col3Left - (pinnedVert.thLeft + pinnedVert.thWidth)) <= 2, `Row 2 Col 3 docked in both axes (${pinnedVert.r1Col3Left})`);

  // Reload and verify both pinned rows & pinned columns persist
  await desktop.reload();
  await desktop.locator("td[data-grid-row='1'][data-pinned-row='1']").waitFor();
  await desktop.locator("td[data-grid-row='5'][data-pinned-row='1']").waitFor();
  assert.equal(await desktop.locator("thead th.dt-frozen").count(), 2);

  // Format popover shows pinned column chips and "取消全部锁定行（2）"
  await desktop.getByRole("button", { name: "格式" }).click();
  await desktop.locator(".dt-pin-chip", { hasText: "Product SKU" }).waitFor();
  await desktop.locator(".dt-pin-chip", { hasText: "Net Margin" }).waitFor();
  await desktop.getByText("取消全部锁定行（2）").click();
  await desktop.waitForTimeout(80);
  assert.equal(await desktop.locator("td[data-pinned-row='1']").count(), 0);

  await desktop.close();
  assert.deepEqual(errors, []);
  console.log("Table non-contiguous column/row pinning & mobile scroll E2E passed!");
} finally {
  await browser?.close();
  dev.stop();
}
