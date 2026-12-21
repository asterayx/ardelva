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
    await panel.locator("summary").click();
    await panel.getByText("导入 48 条").waitFor();
    assert.equal(await panel.locator(".journal-event").count(),1);
    assert.equal(await panel.locator(".journal-event a").first().getAttribute("href"),"/tables/"+table.id);
  }
  await panel.locator(".journal-event a").first().click();
  await page.waitForURL(dev.base+"/tables/"+table.id);
  await page.goto(dev.base+"/notes/"+note.id);
  await panel.locator("summary").click();
  await panel.getByText("导入 48 条").waitFor();
  await page.setViewportSize({width:390,height:844});
  await panel.getByRole("checkbox").click();
  await page.waitForFunction(() => document.querySelector(".journal-tables input")?.checked === false);
  page.once("dialog", d => d.accept());
  await panel.getByText("清除当天动态").click();
  await panel.getByText("这一天还没有表格动态").waitFor();
  assert.equal((await dev.api("GET","/tables")).tables.find(t=>t.id===table.id).rows,48);
  assert.equal(await readText(),original);
  await dev.api("POST","/tables",{name:"Private"});
  await page.reload();
  await panel.locator("summary").click();
  await panel.getByText("这一天还没有表格动态").waitFor();
  assert.equal(await panel.getByRole("checkbox").isChecked(),false);
  console.log("Table journal import, reload, opt-out and clear passed");
} finally {
  await browser?.close();
  dev.stop();
}
