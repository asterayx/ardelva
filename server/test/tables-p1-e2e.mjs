import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18799);
let browser;
try {
  const table = await dev.api("POST", "/tables", {
    name: "Phase1 测试表",
    columns: [
      { name: "项目", type: "text" },
      { name: "金额", type: "number" },
      { name: "截止", type: "date" },
      { name: "翻倍", type: "formula", formula: "{金额} * 2" },
    ],
  });
  await dev.api("POST", `/tables/${table.id}/rows`, {
    rows: [
      { 项目: "A", 金额: 100, 截止: "2026-01-10" },
      { 项目: "B", 金额: 200, 截止: "2026-01-11" },
    ],
  });

  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1280, height: 800 }, permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(`${dev.base}/tables/${table.id}`);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page.locator("td[data-grid-col='0']").first().waitFor();

  // 1. Summary Footer: select "合计" on 金额 column and verify live value + persistence
  await page.getByRole("button", { name: "金额 列汇总" }).click();
  await page.locator(".ctx-menu").getByText("合计", { exact: true }).click();
  await page.locator(".dt-sum-row .dt-sum-val", { hasText: "300" }).waitFor();

  // 2. Range Selection (Shift+Click) + Live Range Stats
  const r0c0 = page.locator("tbody tr").nth(0).locator("td[data-grid-col='0']");
  const r1c1 = page.locator("tbody tr").nth(1).locator("td[data-grid-col='1']");
  await r0c0.focus();
  await page.keyboard.press("Escape");
  await r0c0.click();
  // Close inline editor first so we test range selection cleanly
  await page.keyboard.press("Escape");
  await r1c1.click({ modifiers: ["Shift"] });
  await page.locator(".dt-range-stats", { hasText: "已选 4 格" }).waitFor();
  await page.locator(".dt-range-stats", { hasText: "合计 300" }).waitFor();
  // 选中格子（没选中文字）按 ⌘C / Ctrl+C：直接写剪贴板（Safari 和 App 的 WebKit 这时不发 copy 事件）
  await page.keyboard.press("ControlOrMeta+c");
  let copied = "";
  for (let i = 0; i < 50 && !copied.includes("\t"); i++) {
    copied = await page.evaluate(() => navigator.clipboard.readText());
    if (!copied.includes("\t")) await page.waitForTimeout(100);
  }
  assert.equal(copied, "A\t100\nB\t200");

  // 3. Multi-cell TSV Paste (updates existing 2 rows + appends 1 row)
  await page.keyboard.press("Escape");
  await r0c0.focus();
  await r0c0.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", "甲\t10\n乙\t20\n丙\t30");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await page.locator("tbody tr").nth(2).locator("td[data-grid-col='0']", { hasText: "丙" }).waitFor();
  await page.locator(".dt-sum-row .dt-sum-val", { hasText: "60" }).waitFor();

  // 4. Undo (Ctrl+Z) & Redo (Ctrl+Shift+Z)
  await page.locator("tbody tr").nth(0).locator("td[data-grid-col='0']").focus();
  await page.keyboard.press("Control+z");
  await page.locator("tbody tr").nth(0).locator("td[data-grid-col='0']", { hasText: "A" }).waitFor();
  await page.locator(".dt-sum-row .dt-sum-val", { hasText: "300" }).waitFor();

  await page.keyboard.press("Control+Shift+z");
  await page.locator("tbody tr").nth(0).locator("td[data-grid-col='0']", { hasText: "甲" }).waitFor();
  await page.locator(".dt-sum-row .dt-sum-val", { hasText: "60" }).waitFor();

  // 5. Type-to-Edit
  const r0c0Now = page.locator("tbody tr").nth(0).locator("td[data-grid-col='0']");
  await r0c0Now.focus();
  await page.keyboard.press("Z");
  const editor = page.locator(".dt-cell.editing .dt-input");
  await editor.waitFor();
  assert.equal(await editor.inputValue(), "Z");
  await page.keyboard.press("Escape");

  // 6. Unified cell right-click context menu
  await r0c0Now.click({ button: "right" });
  const menu = page.locator(".ctx-menu");
  await menu.getByText("复制").waitFor();
  await menu.getByText("清空单元格").waitFor();
  await menu.getByText("颜色与对齐").waitFor();
  await menu.getByText("查看此行修改记录").waitFor();
  await page.keyboard.press("Escape");

  // 7. Frozen columns (2 列) + persistence across reload
  await page.getByRole("button", { name: "格式" }).click();
  // 视图设置先存在本机，再同步到服务器；等带着这次改动的同步完成再刷新，不然刷新可能赶在本机写完之前
  const viewSaved = page.waitForResponse((r) => r.url().endsWith("/api/personal/tables") && r.ok() && (r.request().postData() ?? "").includes("frozenCols"));
  await page.getByRole("button", { name: "2 列", exact: true }).click();
  assert.equal(await page.locator("thead th.dt-frozen").count(), 2);
  await viewSaved;
  await page.reload();
  await page.locator("thead th.dt-frozen").nth(1).waitFor();
  assert.equal(await page.locator("thead th.dt-frozen").count(), 2);
  await page.locator(".dt-sum-row .dt-sum-val", { hasText: "60" }).waitFor();

  // 8. Date filter preset UI
  await page.getByRole("button", { name: "筛选" }).click();
  await page.getByRole("button", { name: "加条件", exact: true }).click();
  await page.locator(".dt-filter-row select").first().selectOption({ label: "截止" });
  await page.locator(".dt-filter-date select").waitFor();

  assert.deepEqual(errors, []);
  console.log("Phase 1 Table Grid UX E2E passed (9/9 checks)");
} finally {
  await browser?.close();
  dev.stop();
}
