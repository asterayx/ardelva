// Run with node test/browser-fullscreen.mjs.
import { webkit } from "playwright";
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const dev = await startDevServer(19248, "fullscreen-test");
const browser = process.env.WEBKIT_PATH ? await webkit.launch({executablePath:process.env.WEBKIT_PATH}) : await launchBrowser();
try {
  const page = await browser.newPage({locale:"zh-CN", viewport:{width:1280,height:800}});
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(dev.base+"/notes");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button",{name:"进入",exact:true}).click();
  const desktop = page.locator(".sidebar-head");
  const mobile = page.locator(".mmenu.open");
  const enter = parent => parent.getByRole("button",{name:"浏览器全屏",exact:true});
  const exit = parent => parent.getByRole("button",{name:"退出浏览器全屏",exact:true});
  const isFull = () => page.evaluate(()=>document.fullscreenElement===document.documentElement);
  await enter(desktop).click();
  await exit(desktop).waitFor();
  assert.ok(await isFull());
  await exit(desktop).click();
  await enter(desktop).waitFor();
  assert.equal(await isFull(),false);
  await enter(desktop).click();
  await exit(desktop).waitFor();
  await page.evaluate(()=>document.exitFullscreen());
  await enter(desktop).waitFor();
  console.log("PASS browser entry, exit and external fullscreenchange");

  await page.evaluate(()=>{
    document.documentElement.requestFullscreen = async()=>{throw new TypeError("blocked")};
  });
  await enter(desktop).click();
  await page.getByText(/浏览器未允许切换全屏/).waitFor();
  assert.equal(await isFull(),false);
  await page.evaluate(()=>{delete document.documentElement.requestFullscreen});
  await page.setViewportSize({width:320,height:740});
  const open = () => page.locator(".menu-btn:visible").first().click();
  await open();
  assert.ok(await mobile.locator(".mmenu-head").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await enter(mobile).click();
  await mobile.waitFor({state:"hidden"});
  assert.ok(await isFull());
  await open();
  await exit(mobile).click();
  await mobile.waitFor({state:"hidden"});
  assert.equal(await isFull(),false);
  console.log("PASS mobile drawer entry and exit");

  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"userAgent",{value:"iPhone Safari"});
    Object.defineProperty(document,"fullscreenEnabled",{value:false});
    Object.defineProperty(document,"webkitFullscreenEnabled",{value:false});
  });
  await page.reload();
  await open();
  await mobile.getByRole("button",{name:"如何全屏显示"}).click();
  await page.getByText(/在 Safari 中点分享/).waitFor();
  assert.equal(await isFull(),false);
  assert.deepEqual(errors,[]);
  console.log("PASS iPhone unsupported API guidance");
} finally {
  await browser.close();
  dev.stop();
}
