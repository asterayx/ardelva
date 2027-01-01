import { openPlanDraft } from "./plan-draft.mjs";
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
  await page.locator(".cal-head").waitFor();
  assert.equal(await page.locator(".cal-head .primary").count(), 0);
  await page.keyboard.press("c");
  await page.locator(".cal-times").first().waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".cal-times").waitFor({ state: "detached" });
  await openPlanDraft(page, "跨时区计划", Date.parse("2027-01-15T10:00:00+08:00"));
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
  const original = page.locator(".cal-ev").filter({ hasText: "跨时区计划" }).first();
  await original.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await original.click({ button: "right" });
  await page.getByRole("menuitem", {name:"拷贝标题"}).waitFor();
  assert.equal(await page.getByText("复制为独立日程", {exact:true}).count(), 0);
  await page.keyboard.press("Escape");
  await openPlanDraft(page, "跨时区计划", Date.parse("2027-01-15T10:00:00+08:00"));
  const title = page.getByLabel("标题", { exact: true });
  assert.equal(await title.inputValue(), "跨时区计划");
  await title.fill("独立副本");
  await click("保存");
  await title.waitFor({ state: "hidden" });
  await page.goto(dev.base + "/plan/calendar?date=2027-01-15");
  for (const text of ["跨时区计划", "独立副本"]) await page.getByText(text, { exact: true }).first().waitFor();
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
  // An unavailable source between recommendation and confirmation invalidates the picks.
  await page.route("**/api/calendar/events?**", r => r.fulfill({status: 503, json: { error: "offline" }}));
  await page.getByRole("button", { name: "检查并安排" }).first().click();
  await page.locator(".modal").getByText("部分日历不可用，忙闲信息不完整").waitFor();
  assert.equal(await page.getByRole("button", { name: "检查并安排" }).count(), 0);
  await page.keyboard.press("Escape");
  await click("多人排期");
  await page.locator(".modal select").first().selectOption("+");
  await page.locator(".modal input[list]").first().fill("Asia/Tokyo");
  await page.locator(".modal").getByText("部分日历不可用，忙闲信息不完整").waitFor();
  assert.equal(await page.getByRole("button", { name: "检查并安排" }).count(), 0);
  assert.deepEqual(errors, []);
  console.log("review and scheduling OK");

  // Reopen SQLite between requests as a browser does. The first GET should
  // checkpoint the projection, the second should neither rewrite nor enqueue.
  const projection = await page.evaluate(async () => {
    const { executeLocal, engine } = await import("/web/lib/device.ts");
    const values = new Map(), commits = [];
    const store = {
      read: async key => values.get(key),
      write: async changes => {
        commits.push([...changes.keys()]);
        for (const [key, value] of changes) values.set(key, value);
      },
    };
    const start = Date.parse("2027-01-15T15:00:00Z");
    const path = "/notes/_events";
    const created = await executeLocal(store, path, {
      method: "POST", body: JSON.stringify({
        requestId: crypto.randomUUID(), title: "Indexed", start, end: start + 3600000, tzid: "America/New_York",
      }),
    });
    if (!created.ok) throw Error(await created.text());
    commits.length = 0;
    const result = [];
    for (const zone of ["Asia/Shanghai", "America/New_York"]) {
      const response = await executeLocal(store, path + "?from=" + start + "&to=" + (start + 1) + "&tz=" + zone, {});
      result.push((await response.json()).events[0].title);
    }
    const SQL = await engine;
    const db = new SQL.Database(values.get("sqlite"));
    try {
      return { result, commits, count: db.exec("SELECT count(*) FROM plan_index")[0].values[0][0] };
    } finally { db.close(); }
  });
  assert.deepEqual(projection, { result: ["Indexed", "Indexed"], commits: [["sqlite"]], count: 1 });
  console.log("calendar browser index OK");
} catch (e) {
  console.error(errors, (await page.locator("body").innerText()).slice(-550));
  throw e;
} finally {
  await browser.close();
  dev.stop();
}
