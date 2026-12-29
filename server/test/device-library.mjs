import assert from "node:assert/strict";
import {startDevServer,launchBrowser} from "./embed/host.mjs";
const dev=await startDevServer(18975,"boss",{member:"member"},"ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=local\n");
const browser=await launchBrowser();
const page=await browser.newPage({locale:"zh-CN"});
const leaks=[];
page.on("request",req=>{
  if(/\/api\/(notes|tables)(?:\/|\?|$)/.test(req.url())||req.postData()?.includes("private-only"))leaks.push(new URL(req.url()).pathname);
});
page.on("pageerror",e=>console.log("Page error",e.message.slice(0,140)));
const signIn=async token=>{
 await page.goto(dev.base+"/settings#org");
 await page.getByPlaceholder("访问令牌").fill(token);
 await page.getByRole("button",{name:"进入",exact:true}).click();
 await page.getByText("用链接加入",{exact:false}).first().waitFor({timeout:2000}).catch(()=>{});
 await page.evaluate(async()=>{window.vault=(await import("/web/lib/api.ts")).auth});await page.waitForFunction(()=>window.vault.localLibrary);
};
try{
 const {org}=await dev.api("POST","/orgs",{name:"示例机构"});
 const {spaces}=await dev.api("GET","/o/"+org.id+"/spaces");
 const dest="/o/"+org.id+"/spaces/"+spaces[0].id;
 assert.equal((await fetch(dev.base+"/api/notes",{headers:{Authorization:"Bearer "+dev.token}})).status,403);
 const headers={Authorization:"Bearer "+dev.token};
 const identity=await fetch(dev.base+"/api/me",{headers});
 assert.equal((await identity.json()).personalStorage,"local");
 assert.match(identity.headers.get("cache-control"),/no-store/);
 for(const path of ["notes/file","notes/blob","tables","tables/import"]){
   const refused=await fetch(dev.base+"/api/"+path,{headers,method:"POST",body:"{}"});
   assert.equal(refused.status,403);
   assert.match(refused.headers.get("cache-control"),/no-store/);
 }
 await signIn(dev.token);
 await page.goto(dev.base+"/notes");
 const side=page.locator(".sidebar .library-nav");
 const choose=side.getByRole("combobox",{name:"选择知识库"});
 await choose.waitFor();
 assert.equal(await choose.inputValue(),"");
 await side.locator('.library-choice svg[aria-label="本机"]').waitFor();
 await choose.selectOption(org.id);
 await side.locator('.library-choice svg[aria-label="网络"]').waitFor();
 await page.locator(".notes-home .library-spaces").getByText("全员空间").waitFor();
 assert.equal(await side.locator(".personal-tree").count(),0);
 await page.setViewportSize({width:390,height:844});
 const home=page.locator(".notes-home");
 const picker=page.locator(".main .topbar").getByRole("combobox",{name:"选择知识库"});
 const checkTemplates=async expected=>{
   const bar=page.locator(".main .topbar");
   await bar.getByRole("button",{name:"更多",exact:true}).click();
   await bar.getByRole("button",{name:"模板",exact:true}).click();
   await page.waitForURL(dev.base+expected);
   await page.goBack();
   await picker.waitFor();
 };
 await picker.waitFor();
 assert.deepEqual(await picker.locator("option").allTextContents(),["个人知识库","企业知识库"]);
 assert.equal(await picker.inputValue(),org.id);
 await picker.selectOption("");
 assert.equal(await home.locator(".ent-nav").count(),0);
 await checkTemplates("/templates");
 await picker.selectOption(org.id);
 const common=home.getByText("全员空间",{exact:true});
 await common.waitFor();
 assert.equal(await home.locator(".home-tree").count(),0);
 await checkTemplates("/spaces?org="+org.id+"&tab=templates");
 assert.equal(await common.evaluate(b=>getComputedStyle(b.parentElement).borderTopWidth),"0px");
 await common.click();
 const tree=page.locator(".notes-home .ent-tree .library-children");
 await tree.getByText("README.md",{exact:true}).waitFor();
 await page.locator(".notes-home .library-tabs").getByRole("tab",{name:"表格"}).click();
 await tree.getByText("成员名录",{exact:true}).waitFor();
 assert.deepEqual((await tree.locator(".tree-row .name").allTextContents()).slice(0,2),["部门名录","成员名录"]);
 await tree.getByText("成员名录",{exact:true}).click();
 await page.locator(".network-grid").filter({hasText:"未分配部门"}).waitFor();
 assert.equal(await page.locator(".mtabs [aria-label=团队]").count(),1);
 await page.locator(".mtabs [aria-label=资料]").click();
 await tree.getByText("成员名录",{exact:true}).waitFor();
 assert.equal(await picker.inputValue(),org.id);
 await page.reload();
 await tree.getByText("部门名录",{exact:true}).waitFor();
 assert.equal(await picker.inputValue(),org.id);
 await picker.selectOption("");
 await home.locator(".side-tables").waitFor();
 assert.equal(await home.locator(".ent-nav").count(),0);
 await picker.selectOption(org.id);
 await tree.getByText("部门名录",{exact:true}).waitFor();
 await home.getByRole("tab",{name:"文件"}).click();
 await picker.selectOption("");
 await page.setViewportSize({width:1440,height:900});
 const ids=await page.evaluate(async()=>{
   const {api}=await import("/web/lib/api.ts");
   const note=(await api("PUT","/notes/file",{path:"旅行/行程.md",baseRev:0,content:"# private-only"})).note;
   const file=(await api("PUT","/notes/blob?path=map.txt",new Blob(["map"]))).note;
   const table=await api("POST","/tables",{name:"预算",columns:[{name:"项目",type:"text"}]});
   await api("POST","/tables/"+table.id+"/rows",{rows:[{"项目":"住宿"}]});
   return [note.id,file.id,table.id];
 });
 await page.reload();
 await page.evaluate(async()=>{window.vault=(await import("/web/lib/api.ts")).auth});await page.waitForFunction(()=>window.vault.localLibrary);
 const actual=await page.evaluate(async([id,file,tid])=>{
  const {api,apiResponse}=await import("/web/lib/api.ts");
  const note=await api("GET","/notes/file?id="+id);
  const blob=await (await apiResponse("GET","/notes/raw?id="+file)).text();
  const {tables,seq}=await api("GET","/tables");
  const selected=await api("POST","/tables/_selected",{ids:[tid],seq});
  const descriptor=await api("GET","/tables/"+tid+"/descriptor");
  const stored=await new Promise((resolve,reject)=>{
    const open=indexedDB.open("ardelva.library."+window.vault.userId);
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result;
      const r=db.transaction("vault").objectStore("vault").get(tid+".table.json");
      r.onerror=()=>reject(r.error);
      r.onsuccess=()=>{db.close();resolve(JSON.parse(r.result))};
    };
  });
  return [note.content,blob,tables.find(t=>t.id===tid).name,selected.snapshots[0].rows.length,descriptor,stored];
 },ids);
 assert.deepEqual(actual.slice(0,4),["# private-only","map","预算",1]);
 assert.deepEqual(actual[4],actual[5]);
 assert.equal(actual[4].title,"预算");
 assert.ok(!("rows" in actual[4])&&!JSON.stringify(actual[4]).includes("住宿"));
 assert.deepEqual(leaks,[]);
 await page.evaluate(async([path,id])=>{
  const {api}=await import("/web/lib/api.ts");
  await api("POST",path+"/copyTables",{ids:[id],seq:(await api("GET","/tables")).seq});
 },[dest,ids[2]]);
 const room=await dev.api("GET",dest);
 assert.ok(room.items.some(x=>x.kind==="table"&&x.title==="预算"));
 assert.ok(!room.items.some(x=>x.title.includes("行程")));
 const budget=room.items.find(x=>x.kind==="table"&&x.title==="预算");
 const path=dest+"/page/"+budget.id;
 const record=await dev.api("POST",path,{});
 const field=record.fields[0].id;
 await dev.api("POST",dest+"/cell/"+budget.id,{row:record.rows[0].id,field,value:"团队培训",version:record.rows[0].versions[field]??0});
 await dev.api("POST",dest+"/create",{kind:"note",title:"团队任务",text:"---\nsecret: 属性不要显示\n---\n**任务说明**\n#培训\n- [ ] 核对培训账单"});
 const rowsSpec={version:1,source:{kind:"table",tableId:budget.id},query:{kind:"rows"},presentation:{kind:"table"}};
 const chartSpec={...rowsSpec,query:{kind:"aggregate",groupBy:[{columnId:field}],metrics:[{id:"count",fn:"count"}]},presentation:{kind:"chart",chartType:"bar"}};
 const dashboard=await dev.api("POST",dest+"/create",{kind:"note",title:"团队总览",text:[
  "# 本月工作","","![[团队任务]]","", "```pages","tag: 培训","```","","```tasks","","```","",
  "```view",JSON.stringify(rowsSpec),"```","","```view",JSON.stringify(chartSpec),"```"
 ].join("\n")});
 await dev.api("POST",dest+"/create",{kind:"note",title:"培训资料/入门",text:"#培训"});
 await page.goto(dev.base+"/notes");
 const tabs=side.getByRole("tab");
 const folder=(name)=>side.getByRole("button",{name,exact:true});
 await folder("旅行").click();
 await choose.selectOption(org.id);
 await side.getByText("培训资料",{exact:true}).click();
 await side.getByText("入门.md",{exact:true}).waitFor();
 const headings=side.locator(".library-root");
 assert.equal(await headings.count(),1);
 assert.ok(await headings.evaluateAll(roots=>roots.every(root=>{
   const title=root.querySelector(":scope > .library-heading > .library-choice").getBoundingClientRect();
   const icons=root.querySelector(":scope > .library-heading > .kb-shortcuts").getBoundingClientRect();
   return title.right <= icons.left && Math.abs((title.top+title.bottom)-(icons.top+icons.bottom))<2;
 })));
 const folderOffset=await side.getByText("培训资料",{exact:true}).evaluate(label=>{
   const parent=label.closest(".library-children").parentElement.querySelector(":scope > .tree-row.dir .name");
   return label.getBoundingClientRect().left-parent.getBoundingClientRect().left;
 });
 assert.equal(folderOffset,14,"A nested folder must be indented one level from its space");
 await page.mouse.move(500,20);
 const opened=side.locator(":is(.library-folder,.library-heading) > .tree-row.dir.open");
 assert.ok(await opened.count()>=2);
 // Wait for the pointer-leave transition, then inspect every expanded ancestor.
 await page.waitForFunction(()=>Array.from(document.querySelectorAll(".sidebar :is(.library-folder,.library-heading) > .tree-row.dir.open"))
   .every(row=>getComputedStyle(row).backgroundColor==="rgba(0, 0, 0, 0)"),null,{timeout:3000});
 await side.getByText("入门.md",{exact:true}).click();
 await side.locator('a[aria-current="page"]').filter({hasText:"入门.md"}).waitFor();
 assert.equal(page.context().pages().length,1);
 assert.equal(await side.locator(".tree-row.active").count(),1);
 assert.equal(await side.getByText("map.txt",{exact:true}).count(),0);
 await choose.selectOption("");
 assert.equal(await side.locator(".ent-tree").count(),0);
 await side.getByText("行程",{exact:true}).click({button:"right"});
 const popup=page.context().waitForEvent("page");
 await side.getByText("在新窗口中打开",{exact:true}).click();
 const separate=await popup;
 await separate.waitForURL("**/notes/"+ids[0]);
 await separate.close();
 await side.locator(".personal-tree").getByText("map.txt",{exact:true}).waitFor();
 assert.equal(await side.getByText("预算",{exact:true}).count(),0);
 await tabs.nth(1).click();
 await side.locator(".side-tables").getByText("预算",{exact:true}).waitFor();
 await choose.selectOption(org.id);
 assert.equal(await side.locator(".side-tables").count(),0);
 await side.locator(".ent-tree").getByText("预算",{exact:true}).waitFor();
 assert.equal(await side.getByText("README.md").count(),0);
 await tabs.nth(2).click();
 await choose.selectOption("");
 await side.getByText("未归档",{exact:true}).click();
 await side.getByText("map.txt",{exact:true}).waitFor();
 await choose.selectOption(org.id);
 await side.locator(".ent-tree").getByText("培训",{exact:true}).click();
 await side.getByText("团队任务.md",{exact:true}).waitFor();
 await page.reload();
 await side.getByText("团队任务.md",{exact:true}).waitFor();
 assert.equal(await choose.inputValue(),org.id);
 await choose.selectOption("");
 await side.getByText("map.txt",{exact:true}).waitFor();
 assert.equal(await tabs.nth(2).getAttribute("aria-selected"),"true");
 await tabs.nth(0).click();
 await choose.selectOption(org.id);
 await side.getByText("入门.md",{exact:true}).waitFor();
 await side.getByText("培训资料",{exact:true}).click();
 await choose.selectOption("");
 assert.equal(await folder("旅行").getAttribute("aria-expanded"),"true");
 await folder("旅行").click();
 await page.reload();
 assert.equal(await folder("旅行").getAttribute("aria-expanded"),"false");
 await choose.selectOption(org.id);
 await side.getByText("培训资料",{exact:true}).waitFor();
 assert.equal(await side.getByText("入门.md",{exact:true}).count(),0);
 await choose.selectOption("");
 console.log("Three tabs, tags, and nested folder preferences passed");
 await page.goto(dev.base+"/spaces?org="+org.id+"&space="+spaces[0].id+"&item="+dashboard.id);
 const doc=page.locator(".notes.has-note");
 await doc.locator(".dt-embed td").filter({hasText:"团队培训"}).first().waitFor();
 await doc.locator(".data-view .chart").filter({hasText:"团队培训"}).waitFor();
 await doc.locator(".todo-row").filter({hasText:"核对培训账单"}).waitFor();
 assert.ok(await doc.locator(".todo-row .cm-task").isDisabled());
 await doc.locator(".cm-embed strong").filter({hasText:"任务说明"}).waitFor();
 assert.doesNotMatch(await doc.innerText(),/住宿|private-only|属性不要显示/);
 assert.ok((await doc.innerText()).includes("团队任务"));
 assert.deepEqual(leaks,[]);
 console.log("scoped pages, tasks, table and chart passed");
 // Compare actual layout, including ancestors above the editor, for the same Markdown.
 const sample="# 青岚试点周报\n\n本周完成首批客户访谈，梳理了三个团队共同关注的问题。\n\n## 进展\n\n- 项目资料已归档\n- 确认了下一轮访谈时间\n\n## 下周计划\n\n整理反馈，完善交付清单。";
 const localId=await page.evaluate(async content=>{
   const {api}=await import("/web/lib/api.ts");
   return (await api("PUT","/notes/file",{path:"青岚试点周报.md",baseRev:0,content})).note.id;
 },sample);
 const shared=await dev.api("POST",dest+"/create",{kind:"note",title:"青岚试点周报",text:sample});
 const paths={local:"/notes/"+localId,network:"/spaces?org="+org.id+"&space="+spaces[0].id+"&item="+shared.id};
 const button=name=>doc.getByRole("button",{name,exact:true});
 for(const width of [1440,390,320]){
   await page.setViewportSize({width,height:width>820?900:844});
   const layouts=[];
   for(const [source,path] of Object.entries(paths)){
     await page.goto(dev.base+path);
     await doc.locator(".cm-content[contenteditable=true]").filter({hasText:"访谈"}).waitFor();
     assert.equal(await page.locator(".team-scope").count(),0);
     const sizes=[];
     for(const mode of ["edit","read"]){
       if(mode==="read"){
         await button("阅读").click();
         await doc.locator(".cm-content[contenteditable=false]").waitFor();
       }
       await page.evaluate(()=>document.fonts.ready);
       sizes.push(await doc.evaluate(el=>{
         const rect=selector=>{
           const n=el.querySelector(selector);
           if(!n)return null;
           const {x,y,width,height}=n.getBoundingClientRect();
           const {fontSize,fontFamily,lineHeight}=getComputedStyle(n);
           return {x,y,width,height,fontSize,fontFamily,lineHeight};
         };
         return [".topbar",".format-bar",".notes-scroll",".notes-page",".cm-content",".notes-outline"].map(rect);
       }));
       assert.ok(await doc.locator(".topbar").evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.querySelector("h1").clientWidth>=30));
       if(process.env.DOC_SHOTS)await page.screenshot({path:process.env.DOC_SHOTS+"/"+source+"-"+width+"-"+mode+".png",animations:"disabled"});
     }
     layouts.push(sizes);
   }
   assert.deepEqual(layouts[0],layouts[1]);
   if(width<=820){
     await button("大纲").click();
     await page.getByRole("dialog").getByText("下周计划",{exact:true}).waitFor();
     await page.keyboard.press("Escape");
   }
   await button("问助理").click();
   await doc.locator(".agent-panel").getByLabel("询问当前文档").waitFor();
   if(width===1440){
     // Only the current organisation is allowed to answer, even for rendered charts.
     const endpoint="**"+dest+"/synthesize/"+shared.id;
     let query;
     await page.route(endpoint,async route=>{
       query=route.request().postDataJSON();
       await route.fulfill({json:{answer:"**团队答复**\n\n```view\n"+JSON.stringify(chartSpec)+"\n```"}});
     });
     await button("总结这篇的要点").click();
     await doc.locator(".agent-panel .md strong").filter({hasText:"团队答复"}).waitFor();
     await doc.locator(".agent-panel .data-view").filter({hasText:"团队培训"}).waitFor();
     assert.equal(query.mode,"document");
     assert.equal(query.draft,undefined);
     assert.equal(await button("插入正文").count(),0);
     await page.unroute(endpoint);
   }
   await button("关闭助理").click();
   console.log("Matching document layout",width);
 }
 // Mobile navigation remains usable at both ends of a long tree.
 const rooms=["产品工作区","研发工作区","海棠升级","成本控制","运营工作区","交付工作区","财务工作区","销售工作区"];
 for(const name of rooms)await dev.api("POST","/o/"+org.id+"/spaces",{name});
 await page.goto(dev.base+"/notes");
 const scroll=page.locator(".notes-scroll");
 await picker.waitFor();
 assert.equal(await picker.inputValue(),"");
 const unfiled=home.getByRole("button",{name:/未归档/});
 if(await unfiled.getAttribute("aria-expanded")==="false")await unfiled.click();
 await home.getByText("青岚试点周报",{exact:true}).waitFor();
 await picker.selectOption(org.id);
 await home.getByText(rooms[0],{exact:true}).waitFor();
 assert.equal(await home.getByText("青岚试点周报",{exact:true}).count(),0);
 assert.deepEqual(await home.locator(".ent-tree .with-overview > button.dir .name").allTextContents(),["全员空间",...rooms.slice().sort(new Intl.Collator("zh-CN",{numeric:true}).compare)]);
 for(const width of [390,320]){
   await page.setViewportSize({width,height:670});
   await page.waitForFunction(()=>{const el=document.querySelector(".notes-scroll");return el.scrollHeight>el.clientHeight+100;});
   for(const top of [130,10000]){
     // 全员空间的内容单独加载，晚到时列表会变长、底部下移：每次检查前重新滚到位
     const reachable=()=>scroll.evaluate((el,[y,atEnd])=>{
       el.scrollTop=y;
       const tabs=el.querySelector(".library-tabs");
       const heading=document.querySelector(".main .topbar");
       const visible=node=>{
         const r=node.getBoundingClientRect();
         return r.left>=0 && r.right<=innerWidth && r.top>=0 &&
           r.bottom<=el.getBoundingClientRect().bottom && node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
       };
       return el.scrollWidth<=el.clientWidth && heading.getBoundingClientRect().bottom<=tabs.getBoundingClientRect().top &&
         [...tabs.children,...heading.querySelectorAll("select")].every(visible) &&
         (!atEnd || visible([...el.querySelectorAll(".ent-tree .with-overview > button.dir")].at(-1)));
     },[top,top===10000]);
     const deadline=Date.now()+10000;
     while(!await reachable()){
       assert.ok(Date.now()<deadline,"Tabs, shortcuts and last space must remain reachable at "+width+"px, scroll "+top);
       await page.waitForTimeout(100);
     }
   }
 }
 await picker.selectOption("");
 await home.getByText("青岚试点周报",{exact:true}).waitFor();
 assert.equal(await scroll.evaluate(el=>el.scrollTop),0);
 assert.equal(await home.locator(".ent-tree").count(),0);
 await home.getByRole("tab",{name:"表格"}).click();
 await home.getByText("预算",{exact:true}).first().waitFor();
 assert.equal(await scroll.evaluate(el=>el.scrollTop),0);
 await picker.selectOption(org.id);
 await tree.getByText("成员名录",{exact:true}).waitFor();
 await page.locator(".menu-btn:visible").click();
 assert.equal(await page.locator(".mmenu, .sidebar").getByText("组织管理中心").count(),0);
 await page.locator(".mmenu-foot").getByRole("button",{name:"设置"}).click();
 await page.getByRole("tab",{name:"组织",exact:true}).click();
 const admin=page.locator(".settings-admin").getByRole("link",{name:"组织管理中心"});
 await admin.click();
 await page.waitForURL(dev.base+"/org/"+org.id);
 await page.evaluate(async ()=>(await import("/web/lib/api.ts")).auth.logout());
 await page.goto("about:blank");
 await signIn("member");
 await page.locator(".settings-page").waitFor();
 assert.equal(await page.locator(".settings-page, .mmenu").getByText("组织管理中心").count(),0);
 await page.goto(dev.base+"/notes");
 await home.getByText("笔记库还是空的。",{exact:true}).waitFor();
 assert.equal(await home.locator(".ent-nav").count(),0);
 assert.deepEqual(await page.evaluate(async()=> (await (await import("/web/lib/api.ts")).api("GET","/tables")).tables.map(t=>t.name).sort()),["人","组织"]);
 assert.deepEqual(leaks,[]);
 console.log("device OK: markdown + attachment + table reload, no library HTTP; explicit copy, two accounts");
}finally{await browser.close();dev.stop()}
