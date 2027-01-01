// Real UCI workbook only. All interactions use the enterprise Table interface.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { launchBrowser } from "./embed/host.mjs";

export async function retailBrowser(dev, org, space, item) {
  const browser = await launchBrowser();
  try {
    const tab = await browser.newPage({ locale: "zh-CN" });
    const url = dev.base + "/spaces?" + new URLSearchParams({ org, space, item });
    const errors = [];
    tab.on("pageerror", (e) => errors.push(e.message));
    await tab.goto(url);
    await tab.getByPlaceholder("访问令牌").fill(dev.token);
    await tab.getByRole("button", { name: "进入", exact: true }).click();
    await tab.locator(".team-scope,.network-grid").first().waitFor();
    await tab.goto(url);
    const grid = tab.locator(".network-grid");
    const rows = grid.locator("tbody tr");
    const button = (name) => grid.getByRole("button", { name, exact: true });
    const first = (id) =>
      rows
        .first()
        .locator("td")
        .first()
        .filter({ hasText: new RegExp("^" + id + "$") })
        .waitFor();
    await first(1);
    await button("下一页").click();
    await first(51);
    await button("上一页").click();
    await first(1);
    const jump = grid.getByLabel("跳至页码");
    await jump.fill("21348");
    await jump.press("Enter");
    await first(1067351);
    assert.equal(await rows.last().locator("td").first().innerText(), "1067371");
    for (const [field, op, value] of [
      ["customer", "eq", "13085"],
      ["country", "eq", "United Kingdom"],
      ["date", "gte", "2009-12-01T00:00:00"],
      ["date", "lt", "2010-01-01T00:00:00"],
    ]) {
      await button("+ 筛选").click();
      await grid.getByLabel("字段", { exact: true }).last().selectOption(field);
      await grid.getByLabel("筛选", { exact: true }).last().selectOption(op);
      await grid.locator("form input[required]").last().fill(value);
    }
    await button("应用").click();
    await first(1);
    assert.equal(await rows.count(), 26);
    const header = grid.locator("th").filter({ hasText: "Revenue" });
    await header.locator("button").click();
    await grid.locator('th[aria-sort="ascending"]').waitFor();
    await grid.locator("button:not([disabled])").filter({ hasText: "导出当前页 CSV" }).waitFor();
    await header.locator("button").click();
    await first(4);
    const cells = await rows.evaluateAll((rs) => rs.map((r) => Array.from(r.cells, (c) => c.textContent)));
    assert.equal(cells[0][9], "100.8000");
    assert.equal(cells[1][0], "1");
    assert.equal(cells[2][0], "7752");
    for (const r of cells) {
      assert.equal(r[7], "13085");
      assert.equal(r[8], "United Kingdom");
      assert.match(r[5], /^2009-12-/);
    }
    const download = tab.waitForEvent("download");
    await button("导出当前页 CSV").click();
    const csv = readFileSync(await (await download).path(), "utf8");
    assert.match(csv, /489434,22041,/);
    assert.match(csv, /100\.8000/);
    assert.deepEqual(errors, []);
    console.log(
      "UCI browser verified",
      cells.length,
      "matching rows, first three IDs",
      cells.slice(0, 3).map((r) => r[0]),
    );
  } finally {
    await browser.close();
  }
}
