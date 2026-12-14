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
 await click("语音词库");
 await page.getByLabel("热词").fill("青岚");
 await click("添加替换词");
 await page.getByLabel("识别结果 1").fill("青兰");
 await page.getByLabel("正确写法 1").fill("青岚");
 const saved=page.waitForResponse(r=>r.url().endsWith("/vocabulary")&&r.request().method()==="PUT");
 await click("保存");
 assert.equal((await saved).status(),200);
 assert.equal((await dev.api("GET",o+"/vocabulary")).fixes[0].right,"青岚");
 await click("管理中心");
 await page.getByText("组织运行概览").waitFor();
 await dev.api("POST",o+"/config/ops",{baseRev:(await dev.api("GET",o+"/config")).rev,ops:[{op:"put",coll:"services",item:{id:"VOICE",kind:"openaiTranscription",model:"test-asr",baseURL:"http://127.0.0.1:18998/v1",name:"Test ASR",extraHeaders:""}}]});
 const rooms=(await dev.api("GET",o+"/spaces")).spaces;
 const common=rooms.find(s=>s.category==="common"),department=rooms.find(s=>s.id!==common.id&&!s.archived);
 const base=o+"/spaces/"+common.id;
 const people=(await dev.api("GET",base)).items.find(i=>i.directory==="people");
 for(const width of [390,1440]){
   await page.setViewportSize({width,height:900});
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   const forward=forwardApi(dev.base,dev.token);
   let asked;
   const e=await openEmbed(browser,server.origin,"screen",{api:(method,path,...args)=>{
     if(path.startsWith(o+"/spaces/")&&path.includes("/transcribe/"))return {body:{text:"会议试音"}};
     if(path.startsWith(o+"/spaces/")&&path.includes("/knowledge/")){
       asked=args[0];
       assert.ok(args.at(-1).stream);
       const answer="**检索结果**\n\n项目进展";
       const chunks=[{phase:"generating"},{delta:"**检索结果**\n\n"},{delta:"项目进展"},
         {meta:{previous:"thread",methods:["全文"],partial:false,sources:[]}},{done:true,text:answer}];
       return {gap:100,chunks:chunks.map(c=>JSON.stringify(c)+"\n")};
     }
     return forward(method,path,...args);
   },viewport:{width,height:900}});
   await e.call("go","/enterprise");
   await e.page.getByText("北辰",{exact:true}).click();
   await e.page.getByText("组织运行概览").waitFor();
   for(const view of [page,e.page])assert.ok(await view.locator(".ent-center .section-head h2").evaluate(h=>h.offsetHeight<50),"center heading must fit a line");
   for(const view of [page,e.page]){
     const card=view.locator(".ent-index");
     await card.getByText("未配置向量模型").waitFor();
     assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
     assert.ok(await card.getByRole("button",{name:"重建知识索引"}).isDisabled());
     await card.getByRole("button",{name:"刷新索引状态"}).click();
     await card.getByText("未配置向量模型").waitFor();
   }
   await e.page.locator(".ent-room").first().click();
   const ask=e.page.locator(".ent-ask");
   const input=ask.getByRole("textbox"),scope=ask.getByLabel("知识范围");
   await input.waitFor();
   assert.equal(await scope.inputValue(),"common");
   await scope.selectOption("custom");
   const selected=ask.getByRole("checkbox",{checked:true}).first();
   await selected.uncheck();
   await input.fill("项目进度");
   assert.ok(await ask.getByRole("button",{name:"发送"}).isDisabled());
   await ask.getByRole("checkbox",{name:department.name,exact:true}).check();
   await input.press("Shift+Enter");
   await input.press("Enter");
   await ask.locator(".ent-stream strong").filter({hasText:"检索结果"}).waitFor();
   await ask.locator(".ent-reader:not(.ent-stream) strong").waitFor();
   assert.deepEqual(asked,{text:"项目进度",scope:"custom",rooms:[department.id]});
   await input.fill("继续");
   await input.press("Enter");
   await ask.locator(".ent-reader:not(.ent-stream) strong").waitFor();
   assert.equal(asked.previous,"thread");
   await scope.selectOption("current");
   assert.equal(await ask.locator("details").count(),0);
   assert.equal(await ask.locator(".ent-answer").count(),0);
   await e.page.locator(".ent-home").getByText("README.md").click();
   await e.page.locator(".notes.has-note .cm-content[contenteditable=false]").waitFor();
   await e.page.getByRole("button",{name:"编辑",exact:true}).click();
   await e.page.locator(".notes.has-note .cm-content[contenteditable=true]").waitFor();
   const start=e.messages.length;
   await e.page.getByRole("button",{name:"听写",exact:true}).click();
   await e.wait("mic",m=>m.on,{from:start});
   await e.call("micStarted");
   const pcm=Int16Array.from({length:16000},(_,j)=>Math.round(10000*Math.sin(2*Math.PI*440*j/16000)));
   await e.call("pcm",Buffer.from(pcm.buffer).toString("base64"));
   await e.page.getByRole("button",{name:"结束听写"}).click();
   await e.wait("api",m=>m.path.startsWith(o+"/spaces/")&&m.path.includes("/tidy/"),{from:start});
   await e.page.getByRole("button",{name:"听写",exact:true}).waitFor();
   assert.match(await e.page.locator(".notes .cm-content").innerText(),/会议试音/);
   const messages=e.messages.slice(start);
   assert.ok(messages.some(m=>m.type==="api"&&m.path.includes("/transcribe/")&&m.base64&&m.contentType.startsWith("audio/")));
   assert.ok(!messages.some(m=>m.type==="speechOpen"||m.path?.startsWith("/speech/")));
   await e.page.locator(".notes.has-note .cm-content[contenteditable=true]").fill("# 欢迎加入 "+width);
   await e.page.getByRole("button",{name:"阅读",exact:true}).click();
   await e.page.locator(".notes.has-note .cm-h1").filter({hasText:"欢迎加入 "+width}).waitFor();
   await e.page.locator(".notes .topbar").getByRole("button",{name:"更多",exact:true}).click();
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
   for(const view of [page,e.page]){
     const card=view.locator(".ent-index");
     await card.getByText("未配置向量模型").waitFor();
     assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
     assert.ok(await card.getByRole("button",{name:"重建知识索引"}).isDisabled());
     await card.getByRole("button",{name:"刷新索引状态"}).click();
     await card.getByText("未配置向量模型").waitFor();
   }
   await e.page.locator(".ent-room").first().click();
   await e.page.locator(".ent-home .cm-h1").filter({hasText:"欢迎加入 "+width}).waitFor();
   await e.call("go","/spaces?org="+org.id+"&space="+common.id+"&item="+people.id);
   await e.page.locator(".network-grid").filter({hasText:"未分配部门"}).waitFor();
   await e.page.locator(".roster-edit").first().click();
   const member=e.page.getByRole("dialog",{name:"编辑成员部门"});
   await member.getByLabel("产品",{exact:true}).waitFor();
   await member.getByRole("button",{name:"取消"}).click();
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
 const roster=await dev.api("GET",base+"/item/"+people.id);
 assert.equal(roster.text.match(/^- \*\*/gm).length,200);
 await page.goto(dev.base+"/spaces?org="+org.id+"&space="+common.id+"&item="+people.id);
 const directory=page.locator(".network-grid .member-tree");
 await directory.getByRole("searchbox").fill("colleague189");
 await directory.getByText("colleague189",{exact:true}).click();
 await page.getByRole("dialog",{name:"成员详情"}).getByText("未分配部门").waitFor();
 console.log("200 active and listed, overflow refused, directory search beyond first page");
} catch(e){console.error((await page.locator("body").innerText()).slice(-430));throw e}
finally{await browser.close();await server.close();dev.stop()}
