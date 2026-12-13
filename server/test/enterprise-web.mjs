import assert from "node:assert/strict";
import {forwardApi,launchBrowser,startDevServer,startEmbedServer,openEmbed} from "./embed/host.mjs";
const ids=Array.from({length:200},(_,i)=>"colleague"+i);
const dev=await startDevServer(18998,"boss",Object.fromEntries(ids.map(x=>[x,x])),"ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\n");
const browser=await launchBrowser(), server=await startEmbedServer();
const page=await browser.newPage({locale:"zh-CN",viewport:{width:390,height:844}});
page.on("pageerror",e=>console.error(e.message));
try{
 await page.goto(dev.base+"/settings#org");
 const click=name=>page.getByRole("button",{name,exact:true}).first().click();
 await page.getByPlaceholder("访问令牌").fill(dev.token);await click("进入");
 await click("新建组织");
 await page.getByLabel("企业名称").fill("北辰");
 await page.getByLabel("部门与团队").fill("产品\n工程");
 await click("下一步");await click("查看我的可导入资料");
 await page.getByRole("dialog").getByText(/Apple/).first().waitFor();
 await click("下一步");await click("确认创建并发布");
 await page.getByText("组织运行概览").waitFor();
 const org=(await dev.api("GET","/orgs")).orgs[0],o="/o/"+org.id;
 for(const width of [390,1440]){
   await page.setViewportSize({width,height:900});
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   const e=await openEmbed(browser,server.origin,"screen",{api:forwardApi(dev.base,dev.token),viewport:{width,height:900}});
   await e.call("go","/enterprise");
   await e.page.getByText("北辰",{exact:true}).click();
   await e.page.getByText("组织运行概览").waitFor();
   for(const view of [page,e.page])assert.ok(await view.locator(".ent-center .section-head h2").evaluate(h=>h.offsetHeight<50),"center heading must fit a line");
   await e.page.locator(".ent-room").first().click();
   await e.page.getByText("询问企业知识库",{exact:false}).first().waitFor();
   await e.page.locator(".ent-home").getByText("README.md").click();
   await e.page.getByRole("button",{name:"编辑",exact:true}).click();
   await e.page.locator(".library-note .cm-content[contenteditable=true]").fill("# 欢迎加入 "+width);
   await e.page.getByRole("button",{name:"保存",exact:true}).click();
   await e.page.locator(".library-note .cm-h1").filter({hasText:"欢迎加入 "+width}).waitFor();
   await e.page.getByRole("button",{name:"下载 Markdown",exact:true}).waitFor();
   assert.equal(await e.page.getByRole("button",{name:"移入回收站"}).count(),0);
   const history=e.page.locator(".document-versions");
   await history.locator("summary").click();
   await history.getByRole("button",{name:"载入为草稿"}).last().click();
   await e.page.getByText("正在预览历史版本",{exact:false}).waitFor();
   // Wait beyond the debounce interval, then leave the editor. No version
   // should be published merely by viewing a historical draft.
   await e.page.waitForTimeout(1400);
   await e.call("go","/enterprise");
   await e.page.getByText("北辰",{exact:true}).click();
   await e.page.locator(".ent-room").first().click();
   await e.page.locator(".ent-home .cm-h1").filter({hasText:"欢迎加入 "+width}).waitFor();
   assert.deepEqual(e.errors,[]); await e.close();
   console.log("WebEmbed",width,"ok");
 }
 const {code}=await dev.api("POST",o+"/invite-links",{days:1,maxUses:200,role:"member"});
 const join=token=>fetch(dev.base+"/api/orgs/join",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify({code})});
 for(let i=0;i<200;i+=10){
   const responses=await Promise.all(ids.slice(i,i+10).map(join));
   if(i<190)assert.ok(responses.every(x=>x.ok));
   else assert.equal(responses.filter(x=>x.ok).length,9);
 }
 assert.equal((await dev.api("GET",o+"/members")).length,200);
 console.log("200 active, overflow refused");
} catch(e){console.error((await page.locator("body").innerText()).slice(-430));throw e}
finally{await browser.close();await server.close();dev.stop()}
