// 在隔离开发服务器上验证组织入口、网络错误、重试和剪贴板拒绝。
import { launchBrowser, startDevServer } from "./embed/host.mjs";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";

const issuer="http://127.0.0.1:18786/oidc";
const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"P-256"});
let nonce, holdLogin = false;
function logtoReply(req,res) {
  const url = new URL(req.url,issuer);
  if (url.pathname==="/oidc/auth") {
    if (holdLogin) return res.writeHead(200,{"content-type":"text/html"}).end("<p>Waiting for work login</p>");
    nonce=url.searchParams.get("nonce");
    const dest=new URL(url.searchParams.get("redirect_uri"));
    dest.searchParams.set("state",url.searchParams.get("state"));
    dest.searchParams.set("code","temporary");
    return res.writeHead(302,{location:dest.href}).end();
  }
  if (url.pathname==="/oidc/jwks") return res.end(JSON.stringify({keys:[{...publicKey.export({format:"jwk"}),kid:"web"}]}));
  const b64 = value=>Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = b64({alg:"ES256",kid:"web"})+"."+b64({iss:issuer,aud:"org-web",sub:"staff",nonce,
    email:"staff@example.org",email_verified:true,exp:Math.floor(Date.now()/1000)+300});
  const signature=sign("sha256",Buffer.from(payload),{key:privateKey,dsaEncoding:"ieee-p1363"});
  res.end(JSON.stringify({id_token:payload+"."+signature.toString("base64url")}));
}

const dev = await startDevServer(18785, undefined, {"member-token":"member","community-token":"community-reader"}, "SERVER_DEFAULT_ADMINS=tester\nORG_LOGTO_ISSUERS="+issuer+"\nORG_INTERNAL_AI_URLS=https://gateway.invalid/v1\nALLOW_PRIVATE_HOSTS=127.0.0.1\n");
// 假的 LiveKit：只核对签名，返回空的房间列表
const LK_SECRET = "org-web-livekit-secret-123456";
const livekit = http.createServer((req, res) => {
  if(req.url.startsWith("/oidc/")) return logtoReply(req,res);
  const [head, body, sig] = (req.headers.authorization ?? "").replace(/^Bearer /, "").split(".");
  const ok = sig === createHmac("sha256", LK_SECRET).update(`${head}.${body}`).digest("base64url");
  res.writeHead(ok ? 200 : 401, { "content-type": "application/json" }).end(ok ? '{"rooms":[]}' : '{"code":"unauthenticated","msg":"invalid token"}');
});
await new Promise((resolve) => livekit.listen(18786, "127.0.0.1", resolve));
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
  await page.goto(dev.base + "/spaces");
  await page.getByRole("link",{name:"组织",exact:true}).click();
  await page.waitForURL("**/settings#org");
  await page.setViewportSize({width:390,height:844});
  await click("创建示例组织");
  const example = page.getByRole("dialog");
  await example.getByText(/29 名无法登录/).waitFor();
  await example.getByRole("button",{name:"创建示例组织"}).click();
  await page.getByRole("heading", { name: "海棠项目 · 示例组织", exact: true }).waitFor();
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
  await click("退出组织");
  await page.getByRole("dialog").getByText(/联系管理员恢复成员资格/).waitFor();
  await page.getByRole("dialog").getByRole("button",{name:"取消",exact:true}).click();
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
  const email = page.getByPlaceholder("每行一个邮箱，也可以用逗号分隔");
  const form = page.locator(".section").filter({has:email});
  await email.fill("not-an-email");
  await form.getByRole("button",{name:"邀请",exact:true}).click();
  await form.getByRole("alert").filter({hasText:/邮箱格式不对/}).waitFor();
  await email.fill("");
  assert.equal(await form.getByRole("alert").count(),0);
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
  // Simulate the deployment catalog only. Persist both providers and the selection on the test server.
  const local = {...provider,id:crypto.randomUUID().toUpperCase(),name:"本机测试",model:"local-chat"};
  await dev.api("POST",configPath + "/ops", {baseRev:saved.rev,ops:[
    {op:"put",coll:"providers",item:provider}, {op:"put",coll:"providers",item:local},
    {op:"select",providerID:provider.id},
  ]});
  const orgState = await dev.api("GET",configPath);
  orgState.localCatalog = {chat:[{name:local.name,model:local.model,baseURL:local.baseURL}],services:[]};
  await page.route("**/api"+configPath,route=>route.fulfill({json:orgState}),{times:1});
  await tab("模型和服务");
  await page.locator("h2", { hasText: "模型服务商" }).first().waitFor();
  await page.getByText(/每项能力仅在首选方未配置时使用另一方/).waitFor();
  const providers = page.locator(".section").filter({has:page.getByRole("heading",{name:"模型服务商",exact:true})}).last();
  await providers.getByRole("button",{name:"添加",exact:true}).click();
  const denied = page.getByRole("dialog").locator(".row-button:disabled").first();
  await denied.getByText("部署策略未允许此服务商").waitFor();
  const background = await denied.evaluate(el=>getComputedStyle(el).backgroundColor);
  await denied.hover();
  assert.equal(await denied.evaluate(el=>getComputedStyle(el).cursor),"default");
  assert.equal(await denied.evaluate(el=>getComputedStyle(el).backgroundColor),background);
  await page.keyboard.press("Escape");
  const localRow = providers.locator(".row",{hasText:local.name});
  await localRow.getByText("服务器本机",{exact:true}).waitFor();
  assert.equal(await localRow.getByText("无 API Key").count(),0);
  // An unlisted model on the same URL still requires its own API key.
  const customRow = providers.locator(".row",{hasText:provider.name});
  await customRow.getByTitle("请先为该模型配置 API Key").waitFor();
  await localRow.getByTitle("设为当前模型").click();
  await localRow.locator('.radio[aria-pressed="true"]').waitFor();
  assert.equal((await dev.api("GET",configPath)).config.selectedProviderID,local.id);
  await customRow.getByTitle("编辑").click();
  const dialog = page.getByRole("dialog");
  await page.route("**/api"+configPath+"/models", route=>route.fulfill({json:{models:["demo","next"]}}));
  await click("从服务器获取模型列表");
  await dialog.getByLabel("选择模型").selectOption("next");
  assert.equal(await dialog.getByLabel("模型",{exact:true}).inputValue(),"next");
  await dialog.getByLabel(/Base URL/).fill("https://other.invalid/v1");
  assert.equal(await dialog.getByText("从服务器获取模型列表").count(),0);
  await click("取消");
  // 通话服务：整段粘贴，测试通过才保存；不对时留在原地说明原因
  const calls = page.locator("#org-calls");
  const paste = calls.getByLabel("LiveKit 连接信息");
  const env = (secret) => `LIVEKIT_URL=ws://127.0.0.1:18786\nLIVEKIT_API_KEY=orgkey\nLIVEKIT_API_SECRET=${secret}`;
  await paste.fill("LIVEKIT_URL=ws://127.0.0.1:18786");
  await calls.getByText("还缺：API Key、API Secret").waitFor();
  assert.ok(await calls.getByRole("button", { name: "连接并启用" }).isDisabled());
  await paste.fill(env("wrong-secret"));
  await calls.getByText("已识别服务器地址、API Key 和 API Secret").waitFor();
  await calls.getByRole("button", { name: "连接并启用" }).click();
  await calls.getByRole("alert").getByText("API Key 或 API Secret 不对").waitFor();
  assert.equal((await dev.api("GET", configPath)).config.services.length, saved.config.services.length);
  await paste.fill(env(LK_SECRET));
  if (process.env.ORG_CAPTURE) await page.screenshot({ path: process.env.ORG_CAPTURE + "-calls-form.png" });
  await calls.getByRole("button", { name: "连接并启用" }).click();
  await calls.getByText("已连接，成员可以打语音和视频通话了").waitFor();
  if (process.env.ORG_CAPTURE) await page.screenshot({ path: process.env.ORG_CAPTURE + "-calls.png" });
  assert.equal((await dev.api("GET", configPath.replace("/config", "/im/rtc-status"))).source, "org");
  await calls.getByRole("button", { name: "测试连接" }).click();
  await calls.getByText("连接正常", { exact: true }).waitFor();
  await calls.getByRole("button", { name: "移除" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "移除" }).click();
  await paste.waitFor();
  assert.equal((await dev.api("GET", configPath.replace("/config", "/im/rtc-status"))).configured, false);
  await tab("用量");
  await page.getByText("0 次对话", { exact: true }).waitFor();
  // No contact code or request is needed when the roster is public and neither mode requires consent.
  const orgPath=configPath.replace("/config","");
  await dev.api("PUT",orgPath+"/policies",{directory:"all",directMessages:"off",calls:"allow"});
  const readContacts=page.waitForResponse(r=>r.url().endsWith(orgPath+"/contacts") && r.ok());
  await page.goto(dev.base+orgPath.replace("/o/","/team/")+"/contacts");
  await readContacts;
  await page.getByPlaceholder("搜索同事、部门或助手").waitFor();
  assert.equal(await page.locator('section[aria-label="联系申请"]').count(),0);
  await dev.api("PUT",orgPath+"/policies",{directMessages:"allow"});
  // The work account is verified in a separate popup. A personal token remains
  // the identity used for membership and for the read-only knowledge library.
  await page.goto(dev.base + "/settings#org");
  await click("Ardelva Community");
  await page.getByRole("dialog").getByRole("button",{name:"创建",exact:true}).click();
  await tab("模型和服务");
  await tab("管理中心");
  await page.getByRole("progressbar",{name:"索引覆盖率"}).waitFor();
  assert.equal(await page.getByRole("button",{name:"重建知识索引"}).count(),0);
  await tab("模型和服务");
  const sources=page.locator("section").filter({has:page.getByRole("heading",{name:"社区服务来源"})}).last();
  await sources.getByLabel("对话模型",{exact:true}).waitFor();
  assert.deepEqual(await sources.locator("select").evaluateAll(xs=>xs.map(x=>x.value)),Array(6).fill("server"));
  for (const [role,mode] of [["对话模型","custom"],["重排","off"]]) {
    const saved=page.waitForResponse(r=>r.url().endsWith("/config/ops") && r.request().method()==="POST");
    await sources.getByLabel(role,{exact:true}).selectOption(mode);
    assert((await saved).ok());
    await sources.locator("select:enabled").first().waitFor();
  }
  await page.reload();
  await tab("模型和服务");
  assert.equal(await sources.getByLabel("对话模型",{exact:true}).inputValue(),"custom");
  assert.equal(await sources.getByLabel("重排",{exact:true}).inputValue(),"off");
  assert.equal(await sources.getByLabel("向量化",{exact:true}).inputValue(),"server");
  const communityConfig = new URL(page.url()).pathname.replace("/org/", "/o/") + "/config";
  const actual = await dev.api("GET", communityConfig);
  // Another administrator saves first. A failed selection reloads the real state.
  await dev.api("POST",communityConfig+"/ops",{baseRev:actual.rev,modes:{speech:"off"}});
  const conflict = page.waitForResponse(r=>r.url().endsWith("/config/ops") && r.status()===409);
  await sources.getByLabel("对话模型",{exact:true}).selectOption("off");
  await conflict;
  await sources.locator('select[aria-label="语音识别"] option[value="off"]:checked').waitFor({state:"attached"});
  assert.equal(await sources.getByLabel("对话模型",{exact:true}).inputValue(),"custom");
  assert.equal(await sources.getByRole("alert").count(),0);
  await sources.getByText("请在下方添加独立配置").waitFor();
  // Simulate an existing provider blocked by a stricter deployment policy.
  const restricted = await dev.api("GET", communityConfig);
  restricted.config.providers.push(provider);
  restricted.blocked = ["providers."+provider.id];
  await page.route("**/api"+communityConfig, route=>route.fulfill({json:restricted}),{times:1});
  await page.reload();
  await tab("模型和服务");
  await sources.locator(".row",{hasText:"对话模型"}).getByText("已被组织策略停用").waitFor();
  await tab("设置");
  const visibility=page.getByLabel("通讯录可见性",{exact:true});
  assert.equal(await visibility.inputValue(),"private");
  assert.equal(await page.getByLabel("私聊",{exact:true}).inputValue(),"consent");
  assert.equal(await page.getByLabel("音视频通话",{exact:true}).inputValue(),"consent");
  for (const value of ["lookup","private"]) {
    const saved=page.waitForResponse(r=>r.url().endsWith("/policies") && r.request().method()==="PUT");
    await visibility.selectOption(value);
    assert.ok((await saved).ok());
    await page.locator('select[aria-label="通讯录可见性"]:enabled option[value="'+value+'"]:checked').waitFor({state:"attached"});
  }
  await tab("邀请");
  const libraryId = new URL(page.url()).pathname.split("/").pop();
  const communityPage = await browser.newPage({locale:"zh-CN", viewport:{width:390,height:844}});
  communityPage.on("pageerror",e=>errors.push(e.message));
  await communityPage.goto(dev.base+"/settings#org");
  await communityPage.getByPlaceholder("访问令牌").fill("community-token");
  await communityPage.getByRole("button",{name:"进入",exact:true}).click();
  const joinCommunity=communityPage.getByRole("button",{name:"加入社区",exact:true});
  await joinCommunity.waitFor();
  for (const route of ["/team","/spaces"]) {
    await communityPage.goto(dev.base+route);
    await communityPage.getByText(/在「组织」中加入 Ardelva Community/).waitFor();
    if (route === "/team") {
      const card = communityPage.locator(".team-section-card");
      await card.getByText(/你也可以建立企业组织/).waitFor();
      const create = card.getByRole("button",{name:"建立企业组织",exact:true});
      const settings = card.getByRole("link",{name:"前往设置 → 组织",exact:true});
      assert.doesNotMatch(await create.getAttribute("class"), /primary/);
      assert.match(await settings.getAttribute("class"), /primary/);
      for (const width of [1100,320,390]) {
        await communityPage.setViewportSize({width,height:844});
        const a = await create.boundingBox(), b = await settings.boundingBox();
        assert.ok(a && b && (b.x - a.x - a.width >= 7.5 || b.y - a.y - a.height >= 7.5), JSON.stringify({width,a,b}));
      }
    }
  }
  await communityPage.getByRole("link",{name:"组织",exact:true}).click();
  await joinCommunity.waitFor();
  await communityPage.getByText("Ardelva Community",{exact:true}).waitFor();
  assert.ok(await communityPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await joinCommunity.click();
  await communityPage.waitForURL(dev.base+"/spaces?org="+libraryId);
  await communityPage.locator(".team-grid button").first().click();
  await communityPage.getByText(/Ardelva Knowledge 使用指南/).first().click();
  await communityPage.getByText(/这里是组织成员共享的只读知识库/).first().waitFor();
  assert.equal(await communityPage.getByRole("button",{name:"新建空间"}).count(),0);
  await communityPage.goto(dev.base+"/team/"+libraryId+"/contacts");
  const requests=communityPage.locator('section[aria-label="联系申请"]');
  await requests.getByRole("button",{name:"生成联系码"}).click();
  const query=await requests.getByLabel("我的联系码").inputValue();
  assert.ok(query);
  assert.ok(await communityPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  const endpoint="/o/"+libraryId+"/contacts";
  await dev.api("POST",endpoint,{action:"request",kind:"directMessages",query});
  await requests.getByRole("button",{name:"刷新联系申请"}).click();
  await requests.getByRole("button",{name:"同意",exact:true}).click();
  await requests.getByRole("button",{name:"发消息",exact:true}).waitFor();
  await requests.getByRole("button",{name:"申请通话"}).waitFor();
  assert.equal(await requests.getByRole("button",{name:"语音通话"}).count(),0);
  const contact=(await dev.api("GET",endpoint)).contacts[0];
  const dmPath="/o/"+libraryId+"/im/channels";
  const dm=(await dev.api("POST",dmPath,{kind:"dm",peerUserId:contact.userId})).channel;
  await dev.api("POST",dmPath+"/"+dm.id+"/messages",{content:"名片权限测试",clientMsgId:"contact-card-one"});
  await requests.getByRole("button",{name:"撤销授权"}).click();
  await requests.getByRole("button",{name:"允许再次申请"}).waitFor();
  assert.equal((await dev.api("GET",endpoint)).contacts.length,0);
  await communityPage.goto(dev.base+"/team/"+libraryId+"/c/"+dm.id);
  await communityPage.locator(".team-msg-avatar").first().click();
  const card=communityPage.getByRole("dialog",{name:"成员名片"});
  await card.getByText("请在通讯录中输入对方的联系码发起申请。").waitFor();
  assert.equal(await card.getByRole("button",{name:/申请通话|申请私聊/}).count(),0);
  await communityPage.goto(dev.base+"/org/"+libraryId+"?tab=overview");
  await communityPage.locator(".org-tabs").waitFor();
  assert.equal(await communityPage.locator(".ent-index").count(),0);
  assert.equal(await communityPage.locator(".org-tabs").getByText("管理中心").count(),0);
  await communityPage.goto(dev.base+"/settings#org");
  await communityPage.locator('a[href="/org/'+libraryId+'"]').first().waitFor();
  assert.equal(await joinCommunity.count(),0);
  await communityPage.locator('a[href="/org/'+libraryId+'"]').first().click();
  await communityPage.getByRole("button",{name:"退出组织",exact:true}).click();
  const leave = communityPage.getByRole("dialog");
  await leave.getByText(/退出后将无法访问 Ardelva Knowledge.*重新加入社区/).waitFor();
  assert.equal(await leave.getByText(/联系管理员恢复成员资格/).count(),0);
  await leave.getByRole("button",{name:"退出组织",exact:true}).click();
  await joinCommunity.click();
  await communityPage.waitForURL(dev.base+"/spaces?org="+libraryId);
  await communityPage.close();
  const logto = page.locator("details").filter({has:page.locator("summary",{hasText:"Logto"})});
  const google = page.locator("details").filter({has:page.locator("summary",{hasText:"Google Workspace"})});
  await google.locator("summary").click();
  await google.getByLabel("Workspace 主域名").fill("draft.example.org");
  await logto.locator("summary").click();
  await logto.locator("select").selectOption(issuer);
  await logto.getByLabel("Client ID").fill("org-web");
  await logto.getByLabel("Client Secret").fill("local-only");
  await logto.getByRole("button",{name:"保存"}).click();
  await logto.locator("summary",{hasText:issuer}).waitFor();
  assert.equal(await google.getByLabel("Workspace 主域名").inputValue(),"draft.example.org");
  assert.equal(await google.getByLabel("Workspace 主域名").isVisible(),true);
  await click("生成链接");
  const invitation=await page.locator(".notice .mono").innerText();
  const member = await browser.newPage({locale:"zh-CN"});
  member.on("pageerror",e=>errors.push(e.message));
  await member.goto(dev.base+"/settings#org");
  await member.getByPlaceholder("访问令牌").fill("member-token");
  await member.getByRole("button",{name:"进入",exact:true}).click();
  await member.getByRole("button",{name:"加入社区",exact:true}).waitFor();
  assert.equal(await member.getByRole("button",{name:"Ardelva Community"}).count(),0);
  await member.goto(invitation);
  const join = member.getByRole("button",{name:"加入",exact:true});
  const prompt=member.getByRole("dialog");
  holdLogin = true;
  for (const close of ["manual","cancel"]) {
    await join.click();
    const opened = member.context().waitForEvent("page");
    await prompt.getByRole("button",{name:"确定",exact:true}).click();
    const popup = await opened;
    await popup.getByText("Waiting for work login").waitFor();
    assert.equal(await join.isDisabled(),true);
    if (close==="manual") await popup.close();
    else await prompt.getByRole("button",{name:"取消",exact:true}).click();
    await prompt.waitFor({state:"hidden",timeout:6000});
    await member.getByText("工作账号验证未完成").waitFor({timeout:6000});
    assert.equal(await join.isEnabled(),true);
  }
  holdLogin = false;
  await join.click();
  await prompt.getByLabel("验证工作账号",{exact:true}).waitFor();
  await prompt.getByRole("button",{name:"确定",exact:true}).click();
  await member.waitForURL(dev.base+"/org/"+libraryId);
  await member.goto(dev.base+"/spaces?org="+libraryId);
  await member.locator(".team-grid button").first().click();
  await member.getByText(/Ardelva Knowledge 使用指南/).first().click();
  await member.getByText(/这里是组织成员共享的只读知识库/).first().waitFor();
  assert.equal(await member.getByRole("button",{name:"新建空间"}).count(),0);
  await member.locator(".row-menu > button").last().click();
  await member.getByText("复制全文",{exact:true}).waitFor();
  assert.equal(await member.getByText("导出 PDF",{exact:true}).count(),0);
  assert.equal(await member.getByText("置顶",{exact:true}).count(),0);
  await member.close();
  await page.goto(orgUrl);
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
  livekit.close();
}
