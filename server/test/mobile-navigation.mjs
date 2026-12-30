// Run against an isolated account and the real mobile shell.
import assert from "node:assert/strict";
import { startDevServer, launchBrowser, forwardApi, openEmbed, startEmbedServer } from "./embed/host.mjs";

const dev = await startDevServer(19246, "owner", {}, "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=sync\n");
const browser = await launchBrowser();
try {
  const { org } = await dev.api("POST", "/orgs", {name:"示例机构"});
  const page = await browser.newPage({ locale:"zh-CN", viewport:{width:390,height:844}, hasTouch:true });
  const capture = async (name, view = page) => {
    if (process.env.WEB_SHOTS) await view.screenshot({path:process.env.WEB_SHOTS+"/"+name+".png", animations:"disabled"});
  };
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  await page.goto(dev.base + "/settings");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button", {name:"进入",exact:true}).click();
  const admin = page.locator(".settings-admin a");
  const keys = page.locator(".settings-tabs").getByRole("tab");
  await keys.first().waitFor();
  assert.equal(await keys.count(),12);
  const chatPreview = page.getByRole("checkbox", { name: "聊天语音输入时显示实时灰字" });
  assert.equal(await chatPreview.isChecked(), false);
  await chatPreview.check();
  assert.equal(await page.evaluate(() => localStorage.getItem("ardelva.chatLivePreview")), "true");
  await chatPreview.uncheck();
  assert.equal(await admin.isVisible(),false);
  await keys.first().press("ArrowDown");
  await page.locator("#settings-calendar").waitFor();
  await page.goBack();
  await page.locator("#settings-appearance").waitFor();
  for (const key of await keys.all()) {
    await key.click();
    const id = await key.getAttribute("aria-controls");
    await page.locator("#"+id).waitFor();
    assert.equal(await page.locator(".settings-page > [role=tabpanel]:visible").count(),1);
    assert.equal(await admin.isVisible(),id === "settings-org");
  }
  await keys.last().press("Home");
  await page.locator("#settings-appearance").waitFor();
  const tabs = page.locator(".mtabs");
  const drawer = page.locator(".mmenu.open");
  for (const width of [320,390,430]) {
    await page.setViewportSize({width,height:800});
    await page.emulateMedia({colorScheme:width === 390 ? "dark" : "light"});
    assert.ok(await keys.evaluateAll(nodes => new Set(nodes.map(n=>n.offsetTop)).size===3 &&
      nodes.every(n=>n.scrollWidth<=n.clientWidth && n.parentElement.scrollWidth<=n.parentElement.clientWidth)));
    await capture("settings-"+width);
    await keys.nth(2).click();
    await admin.waitFor();
    await capture("org-settings-"+width);
    await keys.first().click();
    await page.locator(".menu-btn:visible").click();
    const tools = drawer.locator(".mmenu-tools button");
    await tools.first().waitFor();
    assert.deepEqual(await tools.allTextContents(), ["灵感","记忆","定时任务","运行统计"]);
    assert.ok(await tools.evaluateAll(nodes => nodes.every(n =>
      n.offsetTop === nodes[0].offsetTop && Math.abs(n.offsetWidth - nodes[0].offsetWidth) <= 1 &&
      n.querySelector("span").scrollWidth <= n.querySelector("span").clientWidth)));
    assert.equal(await drawer.getByText("组织管理中心").count(),0);
    await capture("drawer-"+width);
    await drawer.locator(".mmenu-new").click();
    assert.deepEqual(await drawer.locator(".mmenu-newmenu button").allTextContents(), ["新建待办或日程","新建页面","新建表格","新对话"]);
    await drawer.getByRole("button",{name:"关闭主菜单"}).click();
    await drawer.waitFor({state:"hidden"});
  }
  await keys.nth(2).click();
  const invite = page.getByPlaceholder("粘贴邀请链接加入组织");
  await invite.fill("unsent-invitation");
  await keys.first().click();
  await keys.nth(2).click();
  assert.equal(await invite.inputValue(),"unsent-invitation");
  for (const [fragment,id] of [["#mail","mail"],["#calendar","calendar"],["","calendar"]]) {
    await page.goto(dev.base+"/settings?google=ok&msg=callback-test"+fragment);
    await page.locator("#settings-"+id+" .cal-notice").filter({hasText:"callback-test"}).waitFor();
    assert.equal(page.url(),dev.base+"/settings#"+id);
    assert.equal(await page.locator(".settings-page").evaluate(el=>el.parentElement.scrollTop),0);
  }
  await page.goto(dev.base + "/notes");
  const bar = page.locator(".notes .topbar");
  await bar.getByRole("button", {name:"新建", exact:true}).click();
  assert.deepEqual(await bar.locator(".pop-menu button").allTextContents(), ["新建页面","新建表格"]);
  await bar.getByRole("button", {name:"新建表格"}).click();
  const create = page.getByRole("dialog");
  await create.getByPlaceholder("客户", {exact:true}).fill("个人建表测试");
  await create.getByRole("button",{name:"新建",exact:true}).click();
  await page.waitForURL(/\/tables\/[^/]+$/);
  const firstSheet = page.url();
  await page.locator(".sheet-bar > button").click();
  await create.locator("input").fill("明细");
  await create.getByRole("button",{name:"新建",exact:true}).click();
  await page.locator(".sheet-strip [aria-current]").filter({hasText:"明细"}).click();
  await page.getByText("重命名工作表",{exact:true}).click();
  await create.locator("input").fill("账单");
  await create.getByRole("button",{name:"保存",exact:true}).click();
  await page.locator(".sheet-strip").getByText("账单").waitFor();
  await page.locator(".sheet-strip").getByText("Sheet1").click();
  await page.waitForURL(firstSheet);
  await page.setViewportSize({width:1280,height:800});
  const side = page.locator(".sidebar");
  await side.locator(".side-tables").getByText("个人建表测试",{exact:true}).waitFor();
  assert.equal(await side.locator(".kb-group-row button").count(),0);
  const next = side.locator(".sidebar-main .nav-row + button").filter({hasText:"新建表格"});
  await next.click();
  await create.getByRole("button",{name:"取消"}).click();
  await page.setViewportSize({width:390,height:844});
  const teamGroup = await dev.api("POST", `/o/${org.id}/im/channels`, { kind: "group", name: "移动端导航测试群", memberIds: [] });
  const pages = [
    ["/notes","资料"], ["/tables","资料"], ["/templates","资料"], ["/skills","资料"], ["/spaces","资料"],
    ["/chats","助理"], ["/chat","助理"], ["/translate","资料"], ["/memory"], ["/tasks"], ["/stats"],
    ["/team","团队"], ["/team/"+org.id,"团队"], ["/team/"+org.id+"/contacts","团队"], ["/team/"+org.id+"/admin","团队"],
    ["/team/"+org.id+"/c/"+teamGroup.channel.id,"团队"],
    ["/plan","计划"], ["/plan/calendar","计划"], ["/plan/todo","计划"], ["/settings"], ["/org/"+org.id,"团队"],
  ];
  let inspirationUrl;
  for (const [path,active] of pages) {
    await page.goto(dev.base + path);
    if (path === "/translate") {
      await page.waitForURL(/\/notes\/[^/]+$/);
      inspirationUrl = page.url();
      await page.getByRole("button", { name:"翻译", exact:true }).first().waitFor();
    }
    await page.locator(".main .topbar:visible, .main .convs-head:visible").first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.deepEqual(await tabs.locator("button").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label"))),["资料","助理","团队","计划"],path);
    assert.equal(await tabs.locator("button .mtabs-icon svg:visible").count(),4,path);
    assert.equal(await tabs.evaluate(nav => {
      const copy = nav.cloneNode(true);
      copy.querySelectorAll("svg").forEach(icon => icon.remove());
      return copy.textContent.trim();
    }), "", path);
    assert.deepEqual(await tabs.locator("button.on").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label"))),active?[active]:[],path);
    // 计划的图标是写着今天几号的日历
    assert.equal(await tabs.getByLabel("计划").locator("svg text").textContent(),String(await page.evaluate(() => new Date().getDate())),path);
    for (const width of [320,390,430]) {
      await page.setViewportSize({width,height:800});
      // 位置同 Claude 手机版：四个图标的中心在屏宽的 1/5、2/5、3/5、4/5（App 的 PhoneTabBar 也是）
      const centers = await tabs.locator(".mtabs-icon svg").evaluateAll(nodes => nodes.map(n => { const r = n.getBoundingClientRect(); return r.x + r.width / 2; }));
      centers.forEach((x,i) => assert.ok(Math.abs(x - width*(i+1)/5) <= 1, `${path} ${width} 第 ${i+1} 个图标在 ${x}`));
      if (width === 390) await capture(path.split("/").slice(1).join("-"));
      assert.ok(await page.locator(".main").evaluate(n=>n.scrollWidth<=n.clientWidth),path+" "+width);
    }
    console.log("Checked",path);
  }
  // 计划总是到首页（今天），不回到上次停的待办；在计划里再点一次也一样
  await page.goto(dev.base + "/plan/todo");
  await tabs.getByLabel("计划").click();
  await page.waitForURL(dev.base + "/plan");
  await page.goto(dev.base + "/plan/calendar");
  await tabs.getByLabel("助理").click();
  await tabs.locator("button.on[aria-label=助理]").waitFor();
  await tabs.getByLabel("计划").click();
  await page.waitForURL(dev.base + "/plan");
  await tabs.getByLabel("资料").click();
  // 旧翻译链接打开的灵感是最后一次访问的知识库页面。
  assert.ok(inspirationUrl);
  await page.waitForURL(inspirationUrl);
  await tabs.getByLabel("资料").click();
  await page.waitForURL(dev.base + "/notes");
  await page.locator(".main .topbar").getByLabel("今日手帐").click();
  await page.waitForURL(url => url.href !== inspirationUrl && /^\/notes\/[^/]+$/.test(url.pathname));
  await page.locator(".path-title").waitFor();
  assert.equal(await tabs.locator(".on").getAttribute("aria-label"),"资料");
  await page.locator(".path-title").click();
  await page.locator(".file-path").getByRole("button").last().click();
  await page.locator(".sidebar.open").waitFor();
  await page.setViewportSize({width:1280,height:800});
  await page.goto(dev.base+"/settings#org");
  await admin.waitFor();
  assert.equal(await page.locator(".sidebar a[href^='/org/']").count(),0);
  await admin.click();
  await page.waitForURL(dev.base+"/org/"+org.id);
  assert.deepEqual(errors,[]);
  const embed = await startEmbedServer();
  try {
    const tables = await openEmbed(browser, embed.origin, "tables", {
      api:forwardApi(dev.base,dev.token), viewport:{width:390,height:844}
    });
    await tables.call("go","/tables?new=1");
    await tables.page.getByRole("dialog").getByPlaceholder("客户",{exact:true}).waitFor();
    const dialog=tables.page.getByRole("dialog");
    await dialog.getByText("导入 CSV / Excel").waitFor();
    await dialog.getByText("取消").click();
    const grid=await dev.api("POST","/tables",{name:"滚动",columns:[{name:"标题",type:"text"}]});
    await dev.api("POST","/tables/"+grid.id+"/rows",{rows:Array.from({length:80},(_,i)=>({标题:"记录"+i}))});
    await tables.call("go","/tables/"+grid.id);
    const wrap=tables.page.locator(".dt-wrap");
    await wrap.getByText("记录0",{exact:true}).waitFor();
    assert.ok(await wrap.evaluate(el=>{
      el.scrollTop=el.scrollHeight;
      return el.clientHeight>0 && el.scrollTop>0;
    }));
    await wrap.getByText("记录79",{exact:true}).waitFor();
    await tables.page.locator(".dt-crumb-back").click();
    await tables.wait("nav",m=>m.href==="/notes?tab=tables");
    assert.deepEqual(tables.errors,[]);
    await tables.close();
    const base = "/o/"+org.id+"/spaces";
    const {spaces} = await dev.api("GET",base);
    const room = spaces[0];
    const doc = await dev.api("POST",base+"/"+room.id+"/create",{kind:"note",title:"团队资料/品牌规范",text:"# 企业品牌规范"});
    const app = await openEmbed(browser, embed.origin, "screen", {
      api:forwardApi(dev.base,dev.token), viewport:{width:390,height:844}
    });
    await app.call("libraryPreferences",{});
    await app.call("go","/spaces?org="+org.id+"&space="+room.id+"&item="+doc.id);
    await app.page.locator(".path-title").click();
    const parts = app.page.locator(".file-path button");
    assert.deepEqual(await parts.allTextContents(),["企业知识库",room.name,"团队资料","品牌规范.md"]);
    await capture("app-path",app.page);
    await parts.last().click();
    await app.page.locator('[role=dialog] .active[data-tree-key="'+doc.id+'"]').waitFor();
    await capture("app-tree",app.page);
    await app.page.getByRole("dialog").getByRole("button",{name:"关闭",exact:true}).click();
    await app.page.locator(".path-title").click();
    await parts.nth(2).click();
    await app.page.locator('[role=dialog] .dir.active').getByText("团队资料",{exact:true}).waitFor();
    await app.page.locator('[role=dialog] button[data-tree-key="'+doc.id+'"]').click();
    await app.page.locator(".path-title").waitFor();
    assert.deepEqual(app.errors,[]);
    await app.close();
  } finally { await embed.close(); }
  console.log("Mobile navigation OK");
} finally {
  await browser.close();
  dev.stop();
}
