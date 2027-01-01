import { openPlanDraft } from "./plan-draft.mjs";
// 实际账号服务、表格和笔记。只有网络时序和第三方调用统计用固定响应。
import assert from "node:assert/strict";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

process.env.BUILD_HASH = "1234567890abcdef";
// 页面版本号在构建时写进 HTML：这里要指定版本号，只能用开发服务器
const dev = await startDevServer(19654, "review-regression", {}, "PERSONAL_STORAGE=server\n", { source: true });
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage({ locale:"zh-CN", timezoneId:"America/New_York", viewport:{width:1366,height:850} });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(25000);
  const go = path => page.goto(dev.base+path, {waitUntil:"networkidle"});
  const main = page.locator(".main");
  const button = (name, scope=main) => scope.getByRole("button",{name,exact:true}).first();
  const modal = page.getByRole("dialog");
  const api = dev.api;
  let deployed = "abcdef0123456789";
  await page.route("**/version.json", route => route.fulfill({ json: { hash: deployed, builtAt: "2026-01-01T00:00:00Z" } }));
  await go("/tasks");
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await button("进入",page).click();
  await main.waitFor();
  const versions = page.locator(".conn-ver code");
  await page.locator(".conn-ver").getByText("abcdef0", {exact:true}).waitFor();
  assert.deepEqual(await versions.allTextContents(), ["1234567", "abcdef0"]);
  assert.deepEqual(await page.locator(".mmenu-ver code").allTextContents(), ["1234567", "abcdef0"]);
  deployed = "fedcba9876543210";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.locator(".conn-ver").getByText("fedcba9", {exact:true}).waitFor();
  assert.deepEqual(await versions.allTextContents(), ["1234567", "fedcba9"]);
  deployed = "invalid";
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.locator(".conn-ver").getByText("—", {exact:true}).waitFor();
  assert.deepEqual(await versions.allTextContents(), ["1234567", "—"]);
  console.log("✓ 桌面和手机区分本地、服务器版本，切回页面仅刷新服务器，异常响应不冒充本地版本");
  for (const [path,label] of [["/tasks","新建"],["/memory","添加"]]) {
    await go(path);
    await button(label).click();
    await modal.locator("textarea").fill("未保存草稿");
    await page.keyboard.press("Escape");
    await button("取消",modal.last()).click();
    assert.equal(await modal.locator("textarea").inputValue(),"未保存草稿");
    await button("取消",modal).click();
    await button("放弃",modal.last()).click();
    await modal.waitFor({state:"hidden"});
  }
  console.log("✓ Esc 保留草稿、取消与明确放弃");
  const memory = await api("POST","/memory",{content:"原版记忆"});
  const entry = page.locator(".row").filter({hasText:"原版记忆"}).first();
  await entry.getByTitle("编辑").click();
  await api("PATCH","/memory/"+memory.id,{content:"新版记忆"});
  await modal.locator(".switch").click();
  await button("保存",modal).click();
  await modal.waitFor({state:"hidden"});
  const updated = await api("GET","/memory/"+memory.id);
  assert.equal(updated.content,"新版记忆");
  assert.equal(updated.core,true);
  const query = page.locator(".memory-search input");
  await query.fill("新版记忆");
  await query.press("Enter");
  const heading = page.getByText("搜索结果",{exact:true});
  await heading.waitFor();
  await page.locator(".row").filter({hasText:"新版记忆"}).getByTitle("编辑").click();
  await modal.locator("textarea").fill("更新后的内容");
  await button("保存",modal).click();
  await heading.waitFor({state:"hidden"});
  const held=Promise.withResolvers();
  await page.route("**/api/memory/search",route=>held.resolve(route),{times:1});
  await query.press("Enter");
  const request=await held.promise;
  await query.fill("");
  await request.fulfill({json:{hits:[],degraded:null}});
  await page.waitForLoadState("networkidle");
  assert.equal(await heading.count(),0);
  console.log("✓ 跨端编辑只写改动字段，编辑和清空搜索后丢弃旧结果");

  await button("添加").click();
  await modal.locator("textarea").fill("更新后的内容");
  await button("保存",modal).click();
  await modal.getByRole("alert").waitFor();
  await button("编辑原条目",modal).click();
  await button("取消",modal.last()).click();
  await modal.locator("textarea").fill("新草稿");
  assert.equal(await button("编辑原条目",modal).count(),0);
  const saving=Promise.withResolvers();
  await page.route("**/api/memory",r=>r.request().method()==="POST"?saving.resolve(r):r.continue());
  await button("保存",modal).click();
  const post=await saving.promise;
  assert.ok(await modal.locator("textarea").isDisabled());
  await post.continue();
  await modal.waitFor({state:"hidden"});
  await page.unroute("**/api/memory");
  const staleDelete=async (path,patch)=>{
    await modal.waitFor();
    await api("PATCH",path,patch);
    const response=page.waitForResponse(r=>r.request().method()==="DELETE" && r.url().includes(path));
    await button("删除",modal).click();
    assert.equal((await response).status(),409);
  };
  await page.locator(".row").filter({hasText:"更新后的内容"}).getByTitle("删除").click();
  await staleDelete("/memory/"+memory.id,{content:"另一端的新记忆"});
  assert.equal((await api("GET","/memory/"+memory.id)).content,"另一端的新记忆");
  console.log("✓ 重复记忆改写保留草稿，保存时锁定，过期删除被拒绝");

  const task=await api("POST","/tasks",{title:"定时提醒",prompt:"喝水",schedule:{type:"interval",minutes:60}});
  await go("/c/"+task.convId);
  await button("更多").click();
  await button("永久删除").click();
  await modal.getByText(/定时提醒/).waitFor();
  assert.ok(await modal.getByRole("checkbox").isChecked());
  await button("永久删除",modal).click();
  await modal.waitFor({state:"hidden"});
  await page.waitForURL(url=>url.pathname!=="/c/"+task.convId);
  const [paused]=await api("GET","/tasks");
  assert.equal(paused.enabled,false);
  assert.notEqual(paused.convId,task.convId);
  await api("GET","/conversations/"+paused.convId);
  await page.route("**/api/tasks",route=>route.fulfill({json:[{...paused,lastStatus:"cancelled"}]}));
  await go("/tasks");
  await page.getByText("上次已取消").waitFor();
  await page.unroute("**/api/tasks");
  console.log("✓ 删除任务对话默认停用且新入口有效，取消状态独立");

  await go("/c/"+paused.convId);
  await button("更多").click();
  await button("永久删除").click();
  await modal.waitFor();
  await api("PATCH","/tasks/"+task.id,{enabled:true});
  const stale=page.waitForResponse(r=>r.request().method()==="DELETE" && r.url().includes(paused.convId));
  await button("永久删除",modal).click();
  assert.equal((await stale).status(),409);
  const readTask=async ()=>(await api("GET","/tasks")).find(t=>t.id===task.id);
  assert.equal((await readTask()).enabled,true);
  await go("/tasks");
  const row=page.locator(".task-list .row").filter({hasText:"定时提醒"}).first();
  await row.getByTitle("编辑").click();
  await modal.locator("input.input").first().fill("定时提醒改名");
  const taskPath="/tasks/"+task.id;
  await api("PATCH",taskPath,{prompt:"新指令",schedule:{type:"interval",minutes:45}});
  const scheduled=(await readTask()).nextRunAt;
  const heldTask=Promise.withResolvers();
  await page.route("**/api"+taskPath,r=>heldTask.resolve(r),{times:1});
  await button("保存",modal).click();
  const patch=await heldTask.promise;
  assert.ok(await modal.locator("textarea").isDisabled());
  await patch.continue();
  await modal.waitFor({state:"hidden"});
  assert.equal((await readTask()).prompt,"新指令");
  assert.equal((await readTask()).nextRunAt,scheduled);
  await row.getByTitle("删除").click();
  await staleDelete(taskPath,{title:"定时提醒新用途",prompt:"另一端指令"});
  assert.equal((await readTask()).title,"定时提醒新用途");
  console.log("✓ 旧确认不能停用、删除新任务，跨端改名不推迟或覆盖执行设置");

  const listRoute="**/api/conversations?limit=*";
  await page.route(listRoute,route=>route.fulfill({status:503,json:{error:"offline"}}));
  await go("/chats");
  const list=page.locator(".convs-side");
  await list.getByText(/未能加载对话/).waitFor();
  await page.unroute(listRoute);
  await button("重试",list).click();
  await list.getByText(/定时提醒/).waitFor();
  await page.route("**/api/conversation-search",route=>route.fulfill({json:[{id:paused.convId,snippet:"文竹广场会议室"}]}));
  await list.locator("input").fill("文竹");
  await list.getByText("文竹广场会议室").waitFor();
  await page.unroute("**/api/conversation-search");
  const search=list.locator("input");
  await page.route("**/api/conversation-search",r=>r.fulfill({status:503,json:{error:"offline"}}));
  await search.fill("别的词");
  await search.fill("文竹");
  assert.equal(await list.getByText("文竹广场会议室").count(),0);
  await list.getByText(/未能搜索历史消息/).waitFor();
  assert.equal(await list.getByText("没有找到").count(),0);
  await page.unroute("**/api/conversation-search");
  await page.route("**/api/conversation-search",r=>r.fulfill({json:{hits:[],next:r.request().postDataJSON().before?undefined:88}}));
  await button("重试",list).click();
  await list.getByText("没有找到").waitFor();
  console.log("✓ 首屏和正文搜索失败可重试，快速改词无旧片段，搜索完成才显示空态");

  const path="/tables/"+(await api("POST","/tables",{name:"合同",columns:[{name:"客户",type:"text"}]})).id;
  let first;
  for (const start of [0,550]) {
    const data=await api("POST",path+"/rows",{rows:Array.from({length:550},(_,i)=>({客户:"合同"+(start+i+1000)}))});
    first??=data.rows[0];
  }
  await go(path);
  const foot=page.locator(".dt-foot");
  for (const offset of [100,400,700,1000]) {
    const response=page.waitForResponse(r=>r.url().endsWith("/query") && r.request().postDataJSON().offset===offset);
    if (offset===100) await foot.locator("button").click();
    else {
      await foot.locator("button:enabled").waitFor();
      await page.locator(".dt-wrap").evaluate(el=>el.scrollTop=el.scrollHeight);
    }
    const req=(await response).request().postDataJSON();
    assert.equal(req.limit,300);
  }
  await foot.locator("button").waitFor({state:"hidden"});
  await page.locator(".dt-wrap").evaluate(el=>el.scrollTop=el.scrollHeight);
  await page.getByText("合同2099",{exact:true}).waitFor();
  const deltaPage=page.waitForResponse(r=>{
    if (!r.url().endsWith("/query")) return false;
    const body=r.request().postDataJSON();
    return body.offset===1000 || typeof body.since==="number";
  });
  await api("PATCH",path+"/rows/"+first.id,{values:{客户:"合同1000更新"}});
  const deltaRes=await deltaPage;
  assert.equal(deltaRes.status(),200);
  const deltaBody=await deltaRes.json();
  if (deltaBody.positions) assert.ok(deltaBody.rows.some(r=>r.id===first.id && Object.values(r.values ?? {}).includes("合同1000更新")));
  await page.getByText("合同2099",{exact:true}).waitFor();
  assert.ok(await page.locator(".dt-wrap").evaluate(el=>el.scrollTop>0));
  await page.route("**/query",r=>r.fulfill({status:503,json:{error:"offline"}}));
  await page.locator(".dt-search input").fill("合同1000");
  await foot.getByRole("alert").waitFor();
  assert.doesNotMatch(await foot.innerText(),/0 行符合/);
  await page.unroute("**/query");
  await button("重试",foot).click();
  await foot.getByText(/^1 行符合/).waitFor();
  await page.locator(".dt-wrap tbody .dt-idx").first().hover();
  await page.locator(".dt-check").first().check();
  await button("删除 1 行").waitFor();
  await api("PATCH",path+"/rows/"+first.id,{values:{客户:"保留"}});
  await foot.getByText(/^0 行符合/).waitFor();
  assert.equal(await button("删除 1 行").count(),0);
  console.log("✓ 一千一百行分页浏览到末行，跨端改名后清除隐藏项选择");

  await go("/plan");
  const quick = page.getByLabel("新建待办或日程");
  await quick.fill("买牛奶");
  await quick.press("Enter");
  await modal.getByText(/请先配置模型/).waitFor();
  assert.equal(await quick.inputValue(),"买牛奶");
  await modal.locator('a[href="/settings#providers"]').click();
  await page.waitForURL("**/settings#providers");
  await go("/settings#calendar");
  await page.getByText(/服务器还没有配置 Google 应用.*ICS/).waitFor();
  await go("/settings#sharing");
  await page.getByText(/还没有分享链接.*链接分享/).waitFor();
  await go("/notes");
  const filter = page.getByPlaceholder("按名字筛选").first();
  await filter.fill("no-such-file-378");
  await page.locator(".library-matches").getByText("没有匹配的结果").waitFor();
  await filter.press("Escape");
  console.log("✓ 计划保留输入并指向模型设置、日历与分享说明、目录筛空");

  const original="- [ ] 每日盘点 🔁 every day 📅 "+(await api("GET","/notes/tasks?all=1")).today+"\n";
  const note=(await api("PUT","/notes/file",{path:"撤销.md",baseRev:0,content:original})).note;
  await go("/plan/todo");
  await page.locator(".todo-row").filter({hasText:"每日盘点"}).first().locator("input").click();
  await page.locator(".toast button").waitFor();
  const undone=page.waitForResponse(r=>r.url().endsWith("/tasks/undo"));
  await page.locator(".toast button").click();
  assert.ok((await undone).ok());
  assert.equal((await api("GET","/notes/file?id="+note.id)).content, original);
  console.log("✓ 立即撤销每日重复待办完整恢复 Markdown");

  const today=(await api("GET","/notes/tasks?all=1")).today;
  const two=(await api("PUT","/notes/file",{path:"出行.md",baseRev:0,content:
    "- [ ] 出门 📅 "+today+"\n- [ ] 看电影 📅 "+today+"\n"})).note;
  await go("/plan/todo");
  const refresh=Promise.withResolvers();
  await page.route("**/api/notes/tasks?all=1",async r=>{await refresh.promise;await r.continue();});
  for (const title of ["出门","看电影"]) {
    const saved=page.waitForResponse(r=>r.url().endsWith("/tasks/toggle"));
    await page.locator(".todo-row").filter({hasText:title}).first().locator("input").click();
    assert.ok((await saved).ok());
  }
  refresh.resolve();
  assert.equal((await api("GET","/notes/file?id="+two.id)).content.match(/\[x\]/gi)?.length,2);
  console.log("✓ 刷新前同篇连续勾选不会冲突");

  await page.unroute("**/api/notes/tasks?all=1");
  const repeat = (await api("PUT","/notes/file",{path:"刷新中断.md",baseRev:0,content:
    "- [ ] 每日签到 🔁 every day 📅 "+today+"\n- [ ] 复核行号 📅 "+today+"\n"})).note;
  await go("/plan/todo");
  const failRead = r => r.fulfill({status:503,json:{error:"offline"}});
  await page.route("**/api/notes/tasks?all=1",failRead);
  const failedRead = page.waitForResponse(r=>r.status()===503 && r.url().includes("/notes/tasks?all"));
  await page.locator(".todo-row").filter({hasText:"每日签到"}).first().locator("input").click();
  await failedRead;
  await page.waitForLoadState("networkidle");
  await page.unroute("**/api/notes/tasks?all=1");
  const second = page.waitForResponse(r=>r.url().endsWith("/tasks/toggle"));
  await page.locator(".todo-row").filter({hasText:"复核行号"}).first().locator("input").click();
  assert.ok((await second).ok());
  assert.match((await api("GET","/notes/file?id="+repeat.id)).content,/\[x\] 复核行号/i);
  console.log("✓ 重复待办插行后刷新 503，同篇下一条按已确认版本勾选");

  for (const date of ["2026-03-08","2026-11-01","2026-05-17"]) {
    await go("/plan/calendar?date="+date);
    const col=await page.locator(".cal-col").nth(6).boundingBox();
    await page.mouse.click(col.x+24,col.y+481);
    assert.equal(await page.locator(".cal-times").count(), 0);
    const offset = date === "2026-11-01" ? "-05:00" : "-04:00";
    await openPlanDraft(page, "检查时区", Date.parse(date+"T10:00:00"+offset));
    const times=page.locator(".cal-times input");
    await times.first().waitFor();
    assert.ok((await times.evaluateAll(l=>l.map(i=>i.value))).includes("10:00"));
  }
  console.log("✓ 纽约切换周和普通周，周日 10:00 空白点击不创建，输入框草稿时间一致");

  await go("/plan/calendar?date=2026-11-01");
  const sunday=page.locator(".cal-col").nth(6);
  await page.locator(".cal-scroll").evaluate(el=>el.scrollTop=0);
  for (const i of [1,2]) {
    await openPlanDraft(page, "重复时间"+i, Date.parse("2026-11-01T03:00:00-05:00"));
    const title=page.getByLabel("标题",{exact:true});
    await title.fill("重复时间"+i);
    const times=page.locator(".cal-times input[type=time]");
    await times.first().fill("01:00");
    await times.last().fill("01:30");
    const offsets=page.locator("select").filter({hasText:"选择偏移量"});
    await offsets.last().waitFor();
    for (const select of await offsets.all()) await select.selectOption({index:i});
    await page.getByRole("button",{name:"保存",exact:true}).last().click();
    await title.waitFor({state:"hidden"});
    await sunday.locator(".cal-ev").nth(i-1).waitFor();
  }
  const cards=sunday.locator(".cal-ev");
  assert.ok(await cards.evaluateAll(list=>list.length===2 && list.every(el=>{
    const b=el.getBoundingClientRect();
    return document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)?.closest(".cal-ev")===el;
  })));
  assert.equal(new Set(await cards.locator("small").allTextContents()).size,2);
  console.log("✓ 秋季回拨同一墙钟时刻两张卡分别可点，偏移不同");

  await openPlanDraft(page, "跨回拨", Date.parse("2026-11-01T03:00:00-05:00"));
  const cross = page.getByLabel("标题",{exact:true});
  await cross.fill("跨回拨");
  const times = page.locator(".cal-times input[type=time]");
  await times.first().fill("01:15");
  await times.last().fill("01:15");
  const offsets = page.locator("select").filter({hasText:"选择偏移量"});
  await offsets.first().selectOption({index:1});
  await offsets.last().selectOption({index:2});
  await page.getByRole("button",{name:"保存",exact:true}).last().click();
  const crossing = cards.filter({hasText:"跨回拨"});
  await crossing.waitFor();
  assert.match(await crossing.getAttribute("title"),/60 分钟.*-04:00.*-05:00/);
  assert.equal(await crossing.evaluate(el=>el.style.height),"46px");
  console.log("✓ 跨回拨 60 分钟日程显示真实高度和双偏移");

  const past=await api("POST","/tasks",{title:"旧提醒",prompt:"仅测试",schedule:{type:"once",at:Date.now()+3600000}});
  const expired=await api("PATCH","/tasks/"+past.id,{enabled:false,schedule:{type:"once",at:Date.now()-86400000}});
  await go("/tasks");
  const oldRow=page.locator(".task-list .row").filter({hasText:"旧提醒"});
  await oldRow.getByTitle("编辑").click();
  await modal.locator("input.input").first().fill("旧提醒归档");
  await button("保存",modal).click();
  await modal.waitFor({state:"hidden"});
  const renamed=await api("GET","/tasks/"+past.id);
  assert.equal(renamed.schedule.at,expired.schedule.at);
  assert.equal(renamed.enabled,false);
  assert.equal(renamed.title,"旧提醒归档");
  await oldRow.getByTitle("立即运行").click();
  await page.locator(".run-notice.error").getByText("任务出错了").waitFor();
  await oldRow.getByText("上次出错").waitFor();
  await oldRow.getByText(/^上次 \d/).waitFor();
  await go("/c/"+past.convId);
  await page.locator('.msg-note-error a[href="/settings#providers"]').first().waitFor();
  await go("/chats");
  await page.locator('.conv-preview[href="/settings#providers"]').first().waitFor();
  console.log("✓ 停用的过期任务只改名，运行失败显示时间及设置入口");

  const group={kind:"llm",service:"Test",model:"Model-A",note:null,calls:1,errors:0,avgMs:5,p95Ms:5,avgTtfbMs:2,bytesIn:25,inputTokens:7,outputTokens:10};
  await page.route("**/api/api-calls/summary?*",route=>route.fulfill({json:{since:1772600400000,items:[group]}}));
  const run={id:"r1",model:"最近模型",startedAt:Date.now(),steps:1,status:"ok",inputTokens:1,outputTokens:2};
  await page.route("**/api/runs?limit=50",r=>r.fulfill({json:[run,{...run,id:"r2"}]}));
  await page.route("**/api/runs?limit=50",failRead,{times:1});
  await page.route("**/api/runs/r1",r=>r.fulfill({json:run}));
  await page.route("**/api/runs/r1",failRead,{times:1});
  await go("/stats");
  await button("重试",main.getByRole("alert")).click();
  const recent=page.locator(".run-row");
  await recent.first().focus();
  await page.keyboard.press("Tab");
  assert.ok(await recent.last().evaluate(el=>el===document.activeElement));
  await recent.first().press("Space");
  await button("重试",modal).click();
  await button("完成",modal).waitFor();
  await page.keyboard.press("Escape");
  await modal.waitFor({state:"hidden"});
  assert.ok(await recent.first().evaluate(el=>el===document.activeElement));
  await recent.first().press("Enter");
  await button("完成",modal).click();
  console.log("✓ 最近任务列表和详情 503 可重试，键盘打开并返回原行");
  const periods=page.locator(".stats-heading button");
  await periods.last().click();
  const axis=page.locator(".bars-x").first();
  await axis.locator("span").nth(29).waitFor();
  const delayed=Promise.withResolvers();
  await page.route("**/api/stats?days=7",route=>delayed.resolve(route),{times:1});
  await periods.first().click();
  const late=await delayed.promise;
  await periods.last().click();
  await axis.locator("span").nth(29).waitFor();
  await late.continue();
  await page.waitForLoadState("networkidle");
  for (const width of [320,390,844,1366]) {
    await page.setViewportSize({width,height:800});
    assert.ok(await axis.evaluate(el=>el.childElementCount===30 && el.scrollWidth<=el.clientWidth &&
      [...el.children].every((span,i)=>Math.abs(span.getBoundingClientRect().x-el.previousElementSibling.children[i].getBoundingClientRect().x)<1)));
  }
  const detail=page.waitForRequest(r=>r.url().includes("/api/api-calls?"));
  const bars=page.locator(".bars").first();
  assert.equal(await bars.locator('[tabindex="0"]').count(),1);
  await bars.locator("button").nth(2).click();
  const value=page.locator(".day-value").first();
  assert.equal(await value.innerText(),await bars.locator("button").nth(2).getAttribute("aria-label"));
  await page.keyboard.press("ArrowRight");
  assert.equal(await value.innerText(),await bars.locator("button").nth(3).getAttribute("aria-label"));
  const open=page.getByRole("button",{name:/Test.*Model-A/});
  await open.press("Enter");
  const params=new URL((await detail).url()).searchParams;
  assert.equal(params.get("model"),group.model);
  assert.equal(params.get("noteNull"),"1");
  assert.equal(Number(params.get("since")),1772600400000);
  await page.locator('[role="dialog"]').waitFor();
  await page.keyboard.press("Escape");
  await page.locator('[role="dialog"]').waitFor({state:"hidden"});
  assert.ok(await open.evaluate(el=>el===document.activeElement));
  console.log("✓ 统计周期乱序、窄屏日期轴对齐、明细查询范围");

  await page.goto("about:blank");
  await api("POST","/config/ops",{ops:[{op:"settings",patch:{language:"en"}}]});
  await page.addInitScript(()=>localStorage.setItem("ardelva.lang","en"));
  deployed = "fedcba9876543210";
  for (const width of [320,360,390]) {
    await page.setViewportSize({width,height:740});
    await go("/settings");
    await page.locator(".settings-tabs button").first().waitFor();
    const mobile = page.locator(".mmenu-ver");
    assert.deepEqual(await mobile.locator("code").allTextContents(), ["1234567", "fedcba9"]);
    assert.ok(await mobile.evaluate(el => el.nextElementSibling.getBoundingClientRect().left - el.getBoundingClientRect().right >= 6));
    assert.ok(await page.locator(".settings-tabs button").evaluateAll(l=>l.every(b=>b.scrollWidth<=b.clientWidth+1)));
    await go("/plan/calendar");
    const label=page.locator(".cal-hours span").nth(10);
    assert.equal(await label.evaluate(el=>getComputedStyle(el).whiteSpace),"nowrap");
    assert.ok(await page.locator(".cal-head").evaluate(el => {
      const visible = [...el.children].filter(x => x.offsetWidth && !x.matches(".spacer"));
      return el.scrollWidth <= el.clientWidth && !el.querySelector(".primary") &&
        new Set(visible.map(x => Math.round(x.getBoundingClientRect().y + x.offsetHeight/2))).size === 1;
    }));
    await page.locator(".cal-actions .mobile-only").click();
    assert.equal(await page.getByRole("menuitem").count(), width <= 380 ? 3 : 2);
    await page.keyboard.press("Escape");
  }
  for (const [path,title,resource] of [["/tasks","旧提醒归档","task"],["/memory","另一端的新记忆","memory"]]) {
    await go(path);
    await page.locator(".row").filter({hasText:title}).first().getByTitle("Delete").click();
    await modal.waitFor();
    await page.route("**/api/"+(resource==="task"?"tasks":"memory")+"/*",r=>r.fulfill({
      status:409,json:{code:resource+"_changed",error:"记录已变化"}
    }),{times:1});
    await button("Delete",modal).click();
    await main.getByRole("alert").filter({hasText:"was not deleted"}).waitFor();
    await button("Refresh list").click();
  }
  console.log("✓ 英文任务和记忆删除冲突提示与刷新入口");
  await page.route("**/api/tasks",r=>r.fulfill({json:[{...paused,title:"Weekly activity report",lastStatus:"skipped"}]}));
  await go("/tasks");
  const chip=page.locator(".task-list .chip").first();
  await chip.waitFor();
  assert.ok(await chip.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth));
  await go("/memory");
  await button("Add").click();
  await modal.locator("textarea").fill("另一端的新记忆");
  await button("Save",modal).click();
  await modal.getByText(/This memory already exists/).waitFor();
  console.log("✓ 窄屏英文设置和日历操作分组、任务状态及记忆提示");
  assert.deepEqual(errors,[]);
} catch (e) {
  console.error(browser?.contexts()[0]?.pages()[0]?.url());
  console.error(await browser?.contexts()[0]?.pages()[0]?.locator("body").innerText().then(s=>s.slice(-500)));
  throw e;
} finally {
  await browser?.close();
  dev.stop();
}
