import assert from "node:assert/strict";
import {startDevServer, launchBrowser, waitUntil} from "./embed/host.mjs";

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
  await page.waitForLoadState("networkidle");
  await api("DELETE","/notes/file?id="+detail.id+"&baseRev=1");
  const state=await tasks();
  const done=state.tasks.filter(t=>t.done);
  assert.equal(done.length,1);
  assert.equal(done[0].doneDate,today);
  assert.equal(done[0].noteId,list.id);
  assert.match(done[0].text,/回复报价/);
  await page.waitForLoadState("networkidle");
  await page.goto(dev.base+"/plan/mail");
  await page.locator(".todo-row.done",{hasText:"回复报价"}).waitFor();
  await row("跟进合同").waitFor();
  // A completed item moves to the bottom. Neither the optimistic move nor
  // the authoritative refresh should take the viewport along with it.
  await save("工作/批量/邮件待办.md",Array.from({length:90},(_,i)=>
    `- [ ] 批量邮件${i}号 [[工作/批量/内容${i}|详情]] 📅 ${today}`).join("\n"));
  const future=new Date(Date.parse(today)+14*86400000).toISOString().slice(0,10);
  await save("批量任务.md",Array.from({length:96},(_,i)=>
    `- [ ] 计划第${i}项 📅 ${i<90?today:future}`).join("\n"));
  const settled=async label=>{
    await waitUntil(page, async label=>{
      const {useTodos}=await import("/web/lib/todo.ts");
      return useTodos.getState().tasks.some(t=>t.text.includes(label) && t.done && t.raw.includes("[x]"));
    },label);
    await page.waitForLoadState("networkidle");
  };
  await page.waitForLoadState("networkidle");
  await page.reload();
  await row("批量邮件42号").waitFor();
  for(const width of [390,1366]){
    await page.setViewportSize({width,height:800});
    for(const path of ["/plan/mail","/plan/todo","/plan"]){
      if(new URL(page.url()).pathname!==path) await tab(path==="/plan"?"今天":path==="/plan/mail"?"邮件":"待办");
      const label=path==="/plan/mail" ? (width===390?"批量邮件42号":"批量邮件55号")
        : `计划第${(width===390?40:50)+(path==="/plan"?1:0)}项`;
      const item=row(label);
      await item.waitFor();
      const scroller=page.locator(width===390||path==="/plan"?".plan-page":".plan-split > .todo-panel");
      await scroller.waitFor();
      await item.evaluate(el=>el.scrollIntoView({block:"center"}));
      const top=await scroller.evaluate(el=>el.scrollTop);
      assert.ok(top>500,`${path} ${width} top=${top}`);
      const active=await page.locator(".todo-row.selected").allTextContents();
      await item.locator("input.cm-task").click();
      await settled(label);
      assert.deepEqual(await page.locator(".todo-row.selected").allTextContents(),active);
      const after=await scroller.evaluate(el=>el.scrollTop);
      assert.ok(Math.abs(after-top)<2,`${path} scroll at ${width}: ${top} -> ${after}`);
      console.log("PASS completion",path,width,top,after);
      if(path==="/plan/mail" && width===1366){
        await row("批量邮件56号").locator(".todo-main").click();
        await row("批量邮件56号").locator("input.cm-task").click();
        await page.locator(".todo-row.selected",{hasText:"批量邮件57号"}).waitFor();
        await settled("批量邮件56号");
        assert.ok(Math.abs(await scroller.evaluate(el=>el.scrollTop)-top)<2);
        await scroller.focus();
        await page.keyboard.press("ArrowDown");
        await page.locator(".todo-row.selected",{hasText:"批量邮件58号"}).waitFor();
      }
    }
    await page.evaluate(date=>history.pushState(null,"","/plan/calendar?date="+date),future);
    const view=name=>page.locator(".cal-head .segmented").getByRole("button",{name,exact:true}).click();
    const grid=page.locator(".cal-scroll");
    for(const [index,name] of ["日","周","月"].entries()){
      await view(name);
      const label=`计划第${(width===390?90:93)+index}项`;
      const chip=page.locator(".cal-todo",{hasText:label});
      await chip.waitFor();
      await page.waitForLoadState("networkidle");
      const position=el=>[el.getBoundingClientRect().top,el.scrollTop];
      if(index<2)await grid.evaluate(el=>el.scrollTop=350);
      const before=index<2?await grid.evaluate(position):null;
      await chip.locator("input").click();
      await chip.waitFor({state:"detached"});
      await settled(label);
      if(before)assert.deepEqual(await grid.evaluate(position),before);
      else await page.locator(".cal-mcell").first().waitFor();
      console.log("PASS calendar",width,name,before);
    }
  }
  assert.deepEqual(errors,[]);
  console.log("PASS Plan tabs, details, assistant, mobile inline metadata, calendar and mail deletion");
} finally {await browser?.close();dev.stop();}
