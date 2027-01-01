// 和 embed 测试共用临时服务器，在独立的测试工作区执行。
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const direct=process.env.RECOVERY_STORAGE==="server";
const dev = await startDevServer(18796,"embed-test-token",{},"PERSONAL_STORAGE="+(direct?"server":"sync")+"\n");
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 844 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.text().includes("same key")) errors.push(m.text()); });
  const { note } = await dev.api("PUT", "/notes/file", { path: "离线编辑.md", baseRev: 0, content: "" });
  await page.goto(dev.base + "/notes/" + note.id);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", { name: "进入" }).click();
  const editor = page.locator(".cm-content").first();
  await editor.waitFor();
  // 在 fetch 入口模拟 503，包含页面卸载时 Chromium 独立处理的 keepalive 请求。
  const failSaves = () => {
    if (sessionStorage.getItem("notes-online")) return;
    const fetch = window.fetch;
    window.fetch = (input, init) => String(input).endsWith("/api/notes/file") && init?.method === "PUT" && !window.allowSave
      ? Promise.resolve(Response.json({ error: "offline" }, { status: 503 })) : fetch(input, init);
  };
  await page.addInitScript(failSaves);
  await page.evaluate(failSaves);
  const failed=direct ? page.locator(".notes-error").filter({ hasText: "offline" })
    : page.locator('.replica-indicator[title*="offline"]').first();
  await editor.click();
  await page.keyboard.insertText("不能丢失的内容");
  await failed.waitFor();
  if(!direct) await page.locator(".save-badge.saved").filter({hasText:"已存至本机"}).waitFor();
  await page.locator('a[href="/settings"]').first().click();
  await page.goBack();
  await editor.getByText("不能丢失的内容").waitFor();
  await page.reload();
  await editor.getByText("不能丢失的内容").waitFor();
  await failed.waitFor();
  if(!direct) await page.locator(".save-badge.saved").filter({hasText:"已存至本机"}).waitFor();
  assert.equal((await dev.api("GET", "/notes/file?id=" + note.id)).content, "");
  if(direct){
    await page.evaluate(() => { window.allowSave = true; });
    await page.getByRole("button", { name: "重试" }).first().click();
    await page.locator(".save-badge").filter({ hasText: "已同步" }).waitFor();
  } else {
    // Release the fault in the very same event as the manual retry. Otherwise
    // an automatic retry can complete and remove the failure button first.
    await failed.evaluate(button=>{ window.allowSave=true; button.click(); });
    await page.locator('.replica-indicator[data-phase="synced"][aria-label*="已同步"]').first().waitFor();
  }
  assert.equal((await dev.api("GET", "/notes/file?id=" + note.id)).content, "不能丢失的内容");
  console.log("✓ 保存失败后切页、刷新、恢复并重试");

  await page.evaluate(()=>sessionStorage.setItem("notes-online","1"));
  await page.goto(dev.base + "/chat");
  const ids = [];
  let offline = true;
  await page.route("**/api/conversations/*/send", route => {
    ids.push(route.request().postDataJSON().message.id);
    return route.fulfill(offline ? { status: 503, json: { error: "offline" } } : { json: { ok: true } });
  });
  const text = page.locator(".composer textarea");
  // 桌面端初始保持单行且可直接打字。按下发送时不能因失焦收起而点空。
  await text.waitFor();
  const composer = page.locator(".convs-main .composer");
  await page.waitForFunction(() => document.activeElement === document.querySelector(".composer textarea"));
  const compact = await composer.evaluate(el => el.offsetHeight);
  await page.keyboard.insertText("我的计划");
  assert.ok(await composer.evaluate(el => el.offsetHeight) > compact);
  if (direct) await text.press("Enter");
  else await composer.getByRole("button", { name: "发送", exact: true }).click();
  const retry = page.getByRole("button", { name: "重新发送" });
  await retry.waitFor();
  assert.equal(ids.length, 3); // 首次发送和两次自动重试均未送达
  await page.reload();
  await retry.waitFor();
  await page.getByText("我的计划", { exact: true }).first().waitFor();
  const resent = page.waitForResponse(/\/api\/conversations\/[^/]+\/send$/);
  offline = false;
  await retry.click();
  await resent;
  await retry.waitFor({ state: "hidden" });
  assert.equal(ids.length, 4);
  assert.equal(new Set(ids).size, 1);
  console.log("✓ 未发送的消息刷新后沿用同一 ID 重新发送");

  await page.goto(dev.base + "/notes");
  await page.locator(".recent-doc").filter({ hasText: "离线编辑" }).waitFor();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator(".mtabs button").first().waitFor();
    assert.equal(await page.locator(".mtabs button").count(), 4);
    const bar = page.locator(".main .topbar");
    await bar.locator(".library-choice").waitFor();
    await bar.getByRole("button", {name:"更多", exact:true}).click();
    for (const name of ["模板","技能"]) await bar.getByRole("button", {name, exact:true}).waitFor();
    await page.keyboard.press("Escape");
    await bar.getByRole("button", {name:"搜索", exact:true}).click();
    const input = bar.locator("input");
    assert.ok(await input.evaluate(el => document.activeElement === el));
    await input.fill("离线");
    await bar.getByText("取消").click();
    await page.locator(".notes-home .library-tabs").waitFor();
    const loose = page.locator(".notes-home").getByRole("button", {name:/未归档/});
    if (await loose.getAttribute("aria-expanded") === "false") await loose.click();
    const row = page.locator(".notes-home .tree-row").filter({hasText:"离线编辑"}).first();
    await row.waitFor();
    assert.ok((await row.locator(".row-menu > button").boundingBox()).width <= 1);
    const down = {pointerType:"touch", isPrimary:true, clientX:80, clientY:200};
    await row.dispatchEvent("pointerdown", down);
    await row.dispatchEvent("pointermove", {...down, clientY:170});
    await page.waitForTimeout(550);
    assert.equal(await row.locator(".pop-menu").count(), 0);
    await row.dispatchEvent("pointerdown", down);
    await row.locator(".pop-menu").waitFor({timeout:2000});
    await row.dispatchEvent("pointerup", down);
    await row.dispatchEvent("click", {detail:1});
    assert.ok(await row.locator(".pop-menu").isVisible());
    await page.keyboard.press("Escape");
    assert.ok(await row.evaluate(el => el.querySelector(":scope > .name") === document.activeElement));
    await page.mouse.move(0, 0);
    if (process.env.WEB_SHOTS) await page.screenshot({path:process.env.WEB_SHOTS+"/library-"+width+".png"});
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.locator(".mtabs button").evaluateAll(buttons =>
      buttons.every(b => b.clientWidth >= 44 && b.clientHeight >= 44 && b.scrollWidth <= b.clientWidth && b.scrollHeight <= b.clientHeight)
    ), "Bottom tabs are too small or clipped at " + width + "px");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.goto(dev.base + "/translate");
  await page.waitForURL(/\/notes\/[^/]+$/);
  await page.locator(".cm-content").first().waitFor();
  await page.getByRole("button", { name: "翻译", exact: true }).first().click();
  await page.getByRole("button", { name: "生成译文" }).waitFor();
  // 桌面窄窗口（键鼠）不显示底栏：四块主要去处在主菜单里
  await page.setViewportSize({ width: 760, height: 800 });
  await page.goto(dev.base + "/plan");
  assert.equal(await page.locator(".mtabs").isVisible(), false);
  for (const [label, path] of [["助理", /^\/(chat|c)/], ["团队", /^\/team/], ["计划", /^\/plan/], ["资料", /^\/(notes|spaces)/]]) {
    await page.locator(".menu-btn:visible").first().click();
    await page.locator(".mmenu.open .mmenu-modes").getByRole("button", { name: label }).click();
    await page.waitForURL(u => path.test(u.pathname));
    await page.locator(".mmenu.open").waitFor({ state: "detached" });
  }
  // 手机横屏的「今天」页很窄：「全部待办」不能被挤成竖排或出界
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto(dev.base + "/plan");
  await page.locator(".plan-more").waitFor();
  assert.ok(await page.locator(".plan-more").evaluate(e => { const r = e.getBoundingClientRect(); return r.height < 30 && r.right <= innerWidth; }), "「全部待办」被挤变形");
  // 两台设备同时第一次打开当天手帐：同步后只留一篇，两边都停在它上面，合并前后打的字都在
  if (!direct) {
    const journals = async () => (await dev.api("GET", "/notes")).changes.filter(n => !n.deleted && /^日记\/\d{4}-\d\d-\d\d.*\.md$/.test(n.path));
    for (const n of await journals()) await dev.api("DELETE", `/notes/file?id=${n.id}&baseRev=${n.rev}`);
    const devices = await Promise.all(["甲", "乙"].map(async name => {
      const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
      const p = await context.newPage();
      p.on("pageerror", e => errors.push(e.message));
      await p.goto(dev.base + "/?login=token");
      await p.getByPlaceholder("访问令牌").fill(dev.token);
      return { name, p };
    }));
    await Promise.all(devices.map(async ({ name, p }) => {
      await p.getByRole("button", { name: "进入", exact: true }).click();
      await p.locator(".cm-content").first().waitFor();
      // 每 40 毫秒写一段，写满 4 秒：同步、合并正好发生在两次保存之间也不能少字
      await p.evaluate(name => new Promise(done => {
        const typed = window.typed = [];
        const timer = setInterval(() => {
          const view = document.querySelector(".cm-content")?.cmTile?.view;
          if (!view) return;
          const mark = name + typed.length + "。";
          view.dispatch({ changes: { from: view.state.doc.length, insert: mark }, userEvent: "input.type" });
          typed.push(mark);
        }, 40);
        setTimeout(() => { clearInterval(timer); done(); }, 4000);
      }), name);
    }));
    const typed = (await Promise.all(devices.map(d => d.p.evaluate(() => window.typed)))).flat();
    assert.ok(typed.length > 60, "没写进去几个字：" + typed.length);
    let left = [], text = "", missing = typed;
    for (let i = 0; i < 80; i++) {
      left = await journals();
      text = (await Promise.all(left.map(async n => (await dev.api("GET", "/notes/file?id=" + n.id)).content))).join("\n");
      missing = typed.filter(m => !text.includes(m));
      if (!missing.length && devices.every(d => left.some(n => d.p.url().endsWith(n.id)))) break;
      await page.waitForTimeout(250);
    }
    assert.deepEqual(missing, [], "丢了字");
    const daily = left.filter(n => /\/\d{4}-\d\d-\d\d\.md$/.test(n.path));
    assert.equal(daily.length, 1);
    for (const { p } of devices) {
      assert.ok(p.url().endsWith(daily[0].id), "停在被合并掉的手帐上");
      assert.equal(await p.getByText("笔记不存在").count(), 0);
      await p.context().close();
    }
  }
  assert.deepEqual(errors, []);
  console.log("✓ 最近编辑、窄屏导航、同时新建手帐和组件键");
} finally {
  await browser?.close();
  dev.stop();
}
