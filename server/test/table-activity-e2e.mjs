import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(18793);
let browser;
try {
  const { note } = await dev.api("POST", "/notes/today");
  const readText = async () => (await dev.api("GET", "/notes/file?id="+note.id)).content;
  const original = await readText();
  const csv = ["Name,Quantity", ...Array.from({length:48}, (_,i) => "Product"+i+",2")].join("\n");
  const res = await fetch(dev.base+"/api/tables/import?filename=Products.csv", {
    method:"POST", headers:{authorization:"Bearer "+dev.token,"content-type":"text/csv"}, body:csv
  });
  assert.equal(res.ok,true);
  const table = await res.json();
  assert.equal(table.rows,48);
  browser = await launchBrowser();
  const page = await browser.newPage({locale:"zh-CN", timezoneId:"Asia/Shanghai"});
  page.setDefaultTimeout(12000);
  page.on("pageerror", e => console.error(e.message));
  await page.goto(dev.base+"/notes/"+note.id);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button",{name:"进入",exact:true}).click();
  const panel = page.locator(".journal-tables");
  for (const reload of [false,true]) {
    if (reload) await page.reload();
    const toggles = page.locator(".note-foot .backlinks-toggle");
    await toggles.nth(2).waitFor();
    assert.deepEqual((await toggles.allTextContents()).map(s => s.replace(/[\d\s]/g,"")), ["子页面","反向链接","表格动态"]);
    const bounds = await toggles.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect()));
    assert.ok(bounds[2].left > bounds[1].right && Math.abs(bounds[2].top - bounds[1].top) < 2);
    assert.equal(await panel.locator(".backlinks-toggle").getAttribute("aria-expanded"),"false");
    await panel.locator(".backlinks-toggle").click();
    await panel.getByText("导入 48 条").waitFor();
    assert.equal(await panel.locator(".journal-event").count(),1);
    assert.equal(await panel.locator(".journal-event a").first().getAttribute("href"),"/tables/"+table.id);
  }
  await panel.locator(".journal-event a").first().click();
  await page.waitForURL(dev.base+"/tables/"+table.id);
  await page.goto(dev.base+"/notes/"+note.id);
  await panel.locator(".backlinks-toggle").click();
  await panel.getByText("导入 48 条").waitFor();
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({width,height:844});
    await page.locator(".note-foot .backlinks-toggle").nth(2).waitFor();
    assert.ok(await panel.evaluate(n => n.parentElement.scrollWidth <= n.parentElement.clientWidth));
  }
  await panel.getByRole("checkbox").click();
  await page.waitForFunction(() => document.querySelector(".journal-tables input")?.checked === false);
  await panel.getByText("清除当天动态").click();
  await page.getByRole("dialog").getByRole("button", { name: "清除", exact: true }).click();
  await panel.getByText("这一天还没有表格动态").waitFor();
  assert.equal((await dev.api("GET","/tables")).tables.find(t=>t.id===table.id).rows,48);
  assert.equal(await readText(),original);
  await dev.api("POST","/tables",{name:"Private"});
  await page.reload();
  await panel.locator(".backlinks-toggle").click();
  await panel.getByText("这一天还没有表格动态").waitFor();
  assert.equal(await panel.getByRole("checkbox").isChecked(),false);
  console.log("Table journal import, reload, opt-out and clear passed");
} finally {
  await browser?.close();
  dev.stop();
}
