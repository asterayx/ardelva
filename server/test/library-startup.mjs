import assert from "node:assert/strict";
import { webkit } from "playwright";
import { startDevServer, launchBrowser } from "./embed/host.mjs";

const dev = await startDevServer(19247,"startup",{},"PERSONAL_STORAGE=sync\n");
const mobile = process.env.WEB_ENGINES === "webkit";
const browser = mobile ? await webkit.launch() : await launchBrowser();
const context = await browser.newContext({locale:"zh-CN",viewport:{width:390,height:844},isMobile:mobile,hasTouch:mobile});
const page = await context.newPage();
const errors = [];
page.on("pageerror",e=>errors.push(e.message));
const home = page.locator(".notes-home");
const seed = path => dev.api("PUT","/notes/file",{path,baseRev:0,content:"测试正文"});
const gate = Promise.withResolvers();
const wasm = Promise.withResolvers();
try {
  await seed("本机已有/记录.md");
  let fail = true;
  const block = /\/api\/notes\?.*replica=1/;
  await page.route(block, route => fail ? route.fulfill({status:503,json:{error:"网络不可用"}}) : route.continue());
  await page.goto(dev.base+"/notes");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button",{name:"进入",exact:true}).click();
  const retry = home.getByRole("button",{name:"重试",exact:true});
  await retry.waitFor();
  assert.equal(await page.locator(".origin-notice").count(),0,"访问地址和对外地址一致时不提示");
  assert.equal(await home.getByText("笔记库还是空的。").count(),0);
  const tables = Promise.withResolvers();
  await page.route("**/api/personal/tables",async route=>{
    await tables.promise;
    await route.continue();
  });
  fail = false;
  await retry.click();
  await page.unroute(block);
  try {
    await home.getByText(/已接收 [1-9]\d* 个文件/).waitFor({timeout:10000});
    assert.equal(await home.getByText("笔记库还是空的。").count(),0);
  } finally { tables.resolve(); }
  const folder = home.getByText("本机已有",{exact:true});
  await folder.waitFor();
  await page.locator('.main .topbar .replica-indicator[data-phase="synced"]').waitFor();
  // An older mobile tab can be suspended with the library write lock held.
  const user = await page.evaluate(async () => (await import("/web/lib/api.ts")).auth.userId);
  await page.goto("about:blank");
  await seed("待提交/云端更新.md");
  const other = await page.context().newPage();
  await other.goto(dev.base+"/api/health");
  await other.evaluate(user => new Promise(resolve => {
    window.held = navigator.locks.request("ardelva.library."+user, () => new Promise(release => {
      window.releaseLibrary = release;
      resolve();
    }));
  }),user);
  try {
    await page.goto(dev.base+"/notes",{waitUntil:"domcontentloaded"});
    await folder.or(home.getByRole("alert")).first().waitFor({timeout:8000});
    assert.equal(await folder.isVisible(),true,await home.innerText());
    await home.locator('[data-stage="writer"][role="status"]').waitFor({timeout:10000});
    await page.locator('.main .topbar .replica-indicator[data-phase="syncing"]').waitFor();
    assert.equal(await home.getByText("待提交",{exact:true}).count(),0);
    const body=await page.evaluate(async () => {
      const {api}=await import("/web/lib/api.ts");
      return (await api("GET","/notes/file?path="+encodeURIComponent("本机已有/记录.md"))).content;
    });
    assert.equal(body,"测试正文");
  } finally {
    await other.evaluate(async () => { window.releaseLibrary(); await window.held; });
    await other.close();
  }
  await home.getByText("待提交",{exact:true}).waitFor();
  await page.locator('.main .topbar .replica-indicator[data-phase="synced"]').waitFor();
  assert.equal(await home.locator('[data-stage="writer"]').count(),0);
  console.log("Cached manifest and note readable during write lock, cloud update visible only after commit");
  await page.goto("about:blank");
  await seed("云端新增/记录.md");
  await page.route(/\/api\/notes\?.*replica=1/,async route=>{
    await gate.promise;
    await route.continue();
  });
  const request=page.waitForRequest(/\/api\/notes\?.*replica=1/);
  await page.goto(dev.base+"/notes");
  await request;
  await page.locator('.main .topbar .replica-indicator[data-phase="syncing"]').waitFor();
  await folder.waitFor({timeout:5000});
  assert.equal(await home.getByText("正在加载…").count(),0);
  assert.equal(await home.getByText("云端新增",{exact:true}).count(),0);
  await folder.click();
  await home.getByText("记录",{exact:true}).click();
  await page.locator(".cm-content").getByText("测试正文").first().waitFor({timeout:5000});
  await page.evaluate(async()=>{
    const {api} = await import("/web/lib/api.ts");
    await api("PUT","/notes/file",{path:"本机新增/临时.md",baseRev:0,content:"等待上传"});
  });
  gate.resolve();
  await page.goBack();
  await home.getByText("云端新增",{exact:true}).waitFor();
  await page.locator('.main .topbar .replica-indicator[data-phase="synced"]').waitFor();
  await home.getByText("本机新增",{exact:true}).waitFor();
  assert.equal((await dev.api("GET","/notes/file?path="+encodeURIComponent("本机新增/临时.md"))).content,"等待上传");
  // Simulate a mobile connection that never finishes fetching the SQLite engine.
  await page.goto("about:blank");
  await page.route(/sql-wasm-browser.*\.wasm(?:\?|$)/, async route=>{
    if (route.request().resourceType() !== "fetch") return route.continue();
    await wasm.promise;
    await route.abort();
  });
  const engineRequest = page.waitForRequest(r => r.resourceType()==="fetch" && r.url().includes(".wasm"));
  await page.goto(dev.base+"/notes",{waitUntil:"domcontentloaded"});
  await engineRequest;
  await home.locator('[data-stage="engine"]').waitFor({timeout:6000});
  await folder.waitFor({timeout:16000});
  await home.getByText("本机新增",{exact:true}).waitFor();
  await page.locator('.main .topbar .replica-indicator[data-phase="synced"]').waitFor();
  assert.deepEqual(errors,[]);
  console.log("Cached folder and body available during stalled sync, new cloud folder visible after commit");
  // 两个页面在同一代快照上交错提交，恢复的旧页面必须重新读取，不能覆盖新修改。
  const peer = await context.newPage();
  await peer.goto(dev.base+"/notes");
  await peer.locator('.replica-indicator[data-phase="synced"]').first().waitFor({state:"attached"});
  await peer.evaluate(async user => {
    const {withLibrary} = await import("/web/lib/device.ts");
    await new Promise(started => {
      window.delayed = withLibrary(user, async store => {
        const n = Number(await store.read("test.counter") ?? 0);
        if (!window.resumeWriter) await new Promise(resume => {
          window.resumeWriter = resume;
          started();
        });
        await store.write(new Map([["test.counter", n+1]]));
      });
    });
  },user);
  await page.evaluate(async user => {
    const {withLibrary} = await import("/web/lib/device.ts");
    await withLibrary(user, async store => {
      await store.read("test.counter");
      await store.write(new Map([["test.counter", 1]]));
    });
  },user);
  await peer.evaluate(async () => { window.resumeWriter(); await window.delayed; });
  assert.equal(await page.evaluate(async user => {
    const {readReplica} = await import("/web/lib/device.ts");
    return (await readReplica(user,["test.counter"])).get("test.counter");
  },user), 2);

  // 模拟后台页在网络阶段冻结（计时器停止）。前台可独立接管，旧页醒来不能提交。
  await peer.evaluate(async () => {
    const {coordinateSync} = await import("/web/lib/syncLease.ts");
    const interval = window.setInterval;
    window.setInterval = () => 0;
    let first = true;
    await new Promise(started => {
      window.pausedSync = coordinateSync("test-lease",()=>true,async check=>{
        if (!first) return true;
        first=false;
        await new Promise(resolve=>{window.thaw=resolve; started();});
        check();
        window.staleCommit=true;
        return true;
      },async()=>false);
    });
    window.setInterval = interval;
  });
  await page.evaluate(async () => {
    const {coordinateSync} = await import("/web/lib/syncLease.ts");
    await coordinateSync("test-lease",()=>true,async check=>{check();return true;},async()=>false);
  });
  assert.equal(await peer.evaluate(async () => {
    window.thaw();
    await window.pausedSync;
    return !!window.staleCommit;
  }),false);
  await peer.close();
  console.log("Concurrent tabs preserve both writes and take over a suspended sync");
} catch (error) {
  console.error(error,errors,await home.innerText({timeout:1000}).catch(()=>""));
  throw error;
} finally {
  wasm.resolve();
  gate.resolve();
  await browser.close();
  dev.stop();
}
