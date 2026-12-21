import assert from "node:assert/strict";
import {startDevServer, launchBrowser} from "./embed/host.mjs";

const dev = await startDevServer(19286,"plan-mail");
const {api} = dev;
let browser;
try {
  const tasks = () => api("GET","/notes/tasks?all=1");
  const {today} = await tasks();
  const save = async (path,content) => (await api("PUT","/notes/file",{baseRev:0,path,content})).note;
  const detail = await save("工作/来信/A.md","---\ntype: 邮件\n---\n# 项目报价\n\n请确认数量");
  await save("工作/来信/B.md","# 另一封邮件\n\n请提供合同");
  const list = await save("工作/来信/邮件待办.md",[
    `- [ ] 回复报价 [[工作/来信/A|详情]] 📅 ${today}`,
    `- [ ] 跟进合同 [[工作/来信/B|详情]] 📅 ${today}`,
    `- [ ] 手动录入 📅 ${today}`].join("\n"));
  await save("项目.md",`- [ ] 普通任务 [[工作/来信/A|详情]] 📅 ${today}\n\n项目说明`);
  browser = await launchBrowser();
  const page = await browser.newPage({locale:"zh-CN",viewport:{width:1366,height:850}});
  page.setDefaultTimeout(12000);
  const errors=[];
  page.on("pageerror", e=>errors.push(e.message));
  await page.goto(dev.base+"/plan/todo");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await page.getByRole("button",{name:"进入",exact:true}).click();
  const row = text => page.locator(".todo-row",{hasText:text}).first();
  // 宽屏顶栏的分段切换是隐藏的（侧栏里有这四项），点页面上可见的那个链接
  const hrefs = {今天:"/plan",日历:"/plan/calendar",待办:"/plan/todo",邮件:"/plan/mail"};
  const tab = name => page.locator(`a[href="${hrefs[name]}"]:visible`).first().click();
  await row("普通任务").waitFor();
  await row("手动录入").waitFor();
  assert.equal(await row("回复报价").count(),0);
  await row("普通任务").locator(".todo-main").click();
  await page.locator(".plan-reading").getByText(/项目说明/).waitFor();
  await tab("邮件");
  await row("回复报价").waitFor();
  assert.equal(await row("手动录入").count(),0);
  await row("回复报价").locator(".todo-main").click();
  await page.locator(".plan-reading").getByText("请确认数量").waitFor();
  await page.locator(".plan-detail header button.btn").click();
  await page.locator(".plan-detail .agent-panel").waitFor();
  await page.locator('.agent-chip[title="工作/来信/A.md"]').waitFor();
  const left=await row("回复报价").boundingBox(), right=await page.locator(".plan-reading").boundingBox();
  const panel=await page.locator(".plan-detail .agent-panel").boundingBox();
  assert.ok(right.x>=left.x+left.width && panel.y>=right.y+right.height-1 && right.height>100);
  await row("跟进合同").locator(".todo-main").click();
  await page.locator(".plan-reading").getByText("请提供合同").waitFor();
  await page.locator('.agent-chip[title="工作/来信/B.md"]').waitFor();
  assert.equal(await page.locator('.agent-chip[title="工作/来信/A.md"]').count(),0);
  await tab("今天");
  await row("回复报价").waitFor();
  await row("手动录入").waitFor();
  await tab("日历");
  await page.getByText(/回复报价/).first().waitFor();
  await tab("邮件");
  await page.setViewportSize({width:390,height:800});
  const mail=row("回复报价");
  await page.locator(".plan-detail").waitFor({state:"detached"});
  const title=await mail.locator(".todo-text").boundingBox(), meta=await mail.locator(".todo-meta").boundingBox();
  assert.equal(await mail.locator(".mail-inline-label").innerText(),"详情");
  assert.ok(await mail.evaluate(el=>parseFloat(getComputedStyle(el.querySelector(".todo-meta")).fontSize)<parseFloat(getComputedStyle(el.querySelector(".todo-text")).fontSize)));
  assert.ok(meta.x>title.x && meta.y<title.y+title.height);
  assert.ok(await mail.evaluate(el=>el.querySelector(".todo-meta").clientWidth>=el.querySelector(".todo-meta").scrollWidth));
  await mail.locator(".todo-text").click();
  await page.waitForURL("**/notes/"+detail.id);
  await api("DELETE","/notes/file?id="+detail.id+"&baseRev=1");
  const state=await tasks();
  const done=state.tasks.filter(t=>t.done);
  assert.equal(done.length,1);
  assert.equal(done[0].doneDate,today);
  assert.equal(done[0].noteId,list.id);
  assert.match(done[0].text,/回复报价/);
  await page.goto(dev.base+"/plan/mail");
  await page.locator(".todo-row.done",{hasText:"回复报价"}).waitFor();
  await row("跟进合同").waitFor();
  assert.deepEqual(errors,[]);
  console.log("PASS Plan tabs, details, assistant, mobile inline metadata, calendar and mail deletion");
} finally {await browser?.close();dev.stop();}
