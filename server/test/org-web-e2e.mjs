// 在隔离开发服务器上验证组织入口、网络错误、重试和剪贴板拒绝。
import { launchBrowser, startDevServer } from "./embed/host.mjs";
import assert from "node:assert/strict";

const dev = await startDevServer(18785, undefined, {}, "ORG_INTERNAL_AI_URLS=https://gateway.invalid/v1\n");
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const tab = name => page.locator(".tabs button", { hasText: name }).click();
  const failOnce = pattern => page.route(pattern, route => route.fulfill({
    status: 503, json: { error: "测试中断" },
  }), { times: 1 });
  await page.goto(dev.base + "/settings#org");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await click("进入");
  await page.getByText("还没有加入组织。加入后才会显示团队空间。").waitFor();
  assert.equal(await page.locator('a[href="/spaces"]').count(), 0);
  await page.setViewportSize({width:390,height:844});
  await click("创建示例组织");
  const example = page.getByRole("dialog");
  await example.getByText(/29 名无法登录/).waitFor();
  await example.getByRole("button",{name:"创建示例组织"}).click();
  await page.getByText("海棠项目 · 示例组织", {exact:true}).waitFor();
  await page.getByText(/其中 29 名为示例成员/).waitFor();
  await page.getByText(/30 \/ 200/).waitFor();
  assert.equal(await page.getByTitle("移出组织").count(),0);
  assert.equal(await page.getByLabel(/成员角色/).count(),0);
  assert.equal(await page.getByLabel("组织概览").locator("strong").first().innerText(),"6");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  if(process.env.ORG_CAPTURE) await page.screenshot({path:process.env.ORG_CAPTURE+"-mobile.png"});
  await tab("设置");
  const priority=page.getByLabel("组织库 API 优先级");
  const allow=page.locator(".switch").filter({has:page.getByLabel("允许组织库使用个人 API")});
  assert.equal(await priority.inputValue(),"personal");
  const change=async act=>{
    const response=page.waitForResponse(r=>r.url().endsWith("/policies")&&r.request().method()==="PUT");
    await act();
    assert.ok((await response).ok());
  };
  await change(()=>priority.selectOption("organization"));
  await page.locator('select[aria-label="组织库 API 优先级"] option[value="organization"]:checked').waitFor({state:"attached"});
  await change(()=>allow.click());
  await page.locator('select[aria-label="组织库 API 优先级"]:disabled').waitFor();
  await change(()=>allow.click());
  await page.locator('select[aria-label="组织库 API 优先级"]:enabled').waitFor();
  assert.equal(await priority.inputValue(),"organization");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await tab("成员");
  const tree = page.locator(".member-tree");
  await tree.locator(".mt-group").filter({hasText:"研发"}).click();
  await tree.getByText("陈澄 · 示例").click();
  await page.getByRole("dialog",{name:"成员详情"}).getByText("管理员").waitFor();
  await click("编辑访问组");
  await page.getByRole("dialog").getByLabel("交付",{exact:true}).check();
  await click("保存");
  await page.getByRole("region",{name:"访问组"}).getByText("交付",{exact:true}).waitFor();
  await click("关闭");
  await page.setViewportSize({width:1280,height:860});
  if(process.env.ORG_CAPTURE) await page.screenshot({path:process.env.ORG_CAPTURE+"-desktop.png"});
  await page.getByLabel("组织概览").getByText("部门与组").click();
  await page.getByText("财务",{exact:true}).first().waitFor();
  await page.goto(dev.base + "/settings#org");
  await click("新建组织");
  await failOnce("**/api/o/*/members");
  const name = page.getByLabel("组织名称", { exact: true });
  await name.fill("组织测试");
  await name.press("Enter");
  await page.locator("h1.page-title", { hasText: "组织测试" }).waitFor();
  const orgUrl = page.url();
  await page.getByRole("alert").getByText("重试").click();
  await page.getByText("你", { exact: true }).waitFor();
  await tab("组");
  await page.getByText("还没有组", { exact: true }).waitFor();
  await failOnce("**/api/o/*/invites");
  await tab("邀请");
  await page.getByRole("alert").getByText("重试").click();
  await page.getByText("暂无待处理的邀请").waitFor();
  await click("生成链接");
  const url = await page.locator(".notice .mono").innerText();
  assert.ok(url.startsWith(dev.base + "/join/"));
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async () => { throw new Error("denied"); },
  } }));
  await click("复制");
  await page.getByText("复制失败，请手动复制链接").waitFor();
  assert.equal(await page.getByText("已复制", { exact: true }).count(), 0);
  await page.goto(url);
  await click("打开组织");
  await page.waitForURL(orgUrl);
  const { note } = await dev.api("PUT", "/notes/file", { path: "周报.md", content: "只读正文", baseRev: 0 });
  await page.goto(dev.base + "/notes/" + note.id);
  await page.locator(".notes-main .topbar .row-menu > button").click();
  await click("链接分享");
  await page.locator('.link-modes [aria-pressed="true"]', { hasText: "实时只读" }).waitFor();
  assert.equal(await page.locator(".link-panel option").count(), 1);
  await click("预览分享内容");
  await click("创建链接");
  const shared = await page.getByLabel("分享地址").inputValue();
  const reader = await browser.newPage({ locale: "zh-CN" });
  await reader.goto(shared);
  await reader.getByPlaceholder("访问令牌").fill(dev.token);
  assert.equal(await reader.locator(".link-document").count(), 0);
  await reader.getByRole("button", { name: "进入", exact: true }).click();
  await reader.getByText("只读正文").waitFor();
  await page.goto(orgUrl);
  await tab("链接分享");
  await page.locator(".link-row", { hasText: "周报" }).waitFor();
  assert.doesNotMatch(await page.locator(".link-row").innerText(), /只读正文|\/l\/#/);
  await click("撤销链接");
  await click("确认撤销");
  await page.getByText("还没有分享链接").waitFor();
  await reader.reload();
  await reader.getByText(/链接可能已撤销/).waitFor();
  await reader.close();
  await tab("设置");
  const toggle = page.getByLabel("允许公开分享");
  assert.equal(await toggle.isChecked(), false);
  await page.locator(".row", { hasText: "允许公开分享" }).locator("label").click();
  await page.locator('input[aria-label="允许公开分享"]:checked').waitFor({ state: "attached" });
  assert.equal((await dev.api("GET", "/links")).publicAllowed, true);
  const configPath = new URL(orgUrl).pathname.replace("/org/", "/o/") + "/config";
  const saved = await dev.api("GET", configPath);
  const provider = {
    id: crypto.randomUUID().toUpperCase(), name:"目录验证", model:"demo", baseURL:"https://gateway.invalid/v1",
    format:"openai", stream:true, maxTokens:1000, extraHeaders:"", authStyle:"bearer", effort:"",
  };
  await dev.api("POST",configPath + "/ops", { baseRev:saved.rev, ops:[{op:"put",coll:"providers",item:provider}] });
  await tab("模型和服务");
  await page.locator("h2", { hasText: "模型服务商" }).first().waitFor();
  await page.getByText(/每项能力仅在首选方未配置时使用另一方/).waitFor();
  await page.locator(".row").filter({hasText:"目录验证"}).getByTitle("编辑").click();
  const dialog = page.getByRole("dialog");
  await page.route("**/api"+configPath+"/models", route=>route.fulfill({json:{models:["demo","next"]}}));
  await click("从服务器获取模型列表");
  await dialog.getByLabel("选择模型").selectOption("next");
  assert.equal(await dialog.getByLabel("模型",{exact:true}).inputValue(),"next");
  await dialog.getByLabel(/Base URL/).fill("https://other.invalid/v1");
  assert.equal(await dialog.getByText("从服务器获取模型列表").count(),0);
  await click("取消");
  await tab("用量");
  await page.getByText("0 次对话", { exact: true }).waitFor();
  // 语言属于账号：中文浏览器第一次登录定成了中文，改成英文要改账号设置（只改本机的会被账号语言盖掉）
  await dev.api("POST", "/config/ops", { ops: [{ op: "settings", patch: { language: "en" } }] });
  await page.reload();
  await page.getByText("1 member", { exact: false }).waitFor();
  await page.getByLabel("Organization overview").waitFor();
  await tab("Usage");
  await page.getByText("0 runs", { exact: true }).waitFor();
  await page.getByText("30 days", { exact: true }).waitFor();
  // 刷新期间发生降级，用量页和管理员入口必须一起消失。
  const path = new URL(orgUrl).pathname.replace("/org/", "/o/");
  const info = await dev.api("GET", path);
  await page.route("**/api" + path, route => route.fulfill({ json: { ...info, role: "member" } }));
  await dev.api("POST", "/config/ops", { ops: [] });
  await page.locator(".tabs button.on", { hasText: "Members" }).waitFor();
  assert.equal(await page.locator(".org-summary").count(),0);
  assert.equal(await page.getByText("0 runs", { exact: true }).count(), 0);
  assert.equal(await page.locator(".tabs button", { hasText: "Usage" }).count(), 0);
  // The page must not silently switch to another organization after revocation.
  const second = await dev.api("POST", "/orgs", {name:"North"});
  await page.goto(dev.base + "/spaces?org=" + info.id);
  await page.locator(".team-scope select").waitFor();
  assert.equal(await page.locator(".team-scope select").inputValue(),info.id);
  const overview = page.getByRole("link",{name:"Organization overview"});
  await overview.waitFor();
  assert.equal(await overview.getAttribute("href"), "/org/"+info.id);
  let enabled = true;
  await page.route("**/api/orgs", route => route.fulfill({
    json:{orgs:[second.org],invites:[],canCreate:false,spacesEnabled:enabled},
  }));
  await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("This organization is no longer available").waitFor();
  assert.equal(await page.locator(".team-grid").count(),0);
  await page.locator(".team-scope select").selectOption(second.org.id);
  await page.locator(".team-grid").waitFor({state:"attached"});
  enabled = false;
  await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("Team spaces are paused").waitFor();
  assert.equal(await page.locator(".team-grid").count(),0);
  assert.deepEqual(errors, []);
  console.log("[org-web] ALL PASSED");
} finally {
  await browser?.close();
  dev.stop();
}
