import assert from "node:assert/strict";
import {createServer} from "node:http";
import {launchBrowser,waitUntil} from "./embed/host.mjs";

// Runs under auth-e2e's local signed OIDC issuer. The test subject is deliberately
// aliased to the owner in non-demo deployments.
export async function testDemo(base,token,setUser,loginPhone) {
  const calls=[];
  const model=createServer(async(req,res)=>{
    let raw="";for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);calls.push({body,key:req.headers.authorization});
    const plan=JSON.stringify(body.messages).includes("本次输入是完整笔记");
    const companyQuestion=body.messages.some(m=>m.role==="user"&&JSON.stringify(m.content).includes("DEMO_COMPANY_SKILL"));
    const system=body.messages.filter(m=>m.role==="system").map(m=>m.content).join("\n");
    const selected=system.match(/- (company:[^ ]+) \| 云杉科技 \/ 演示企业技能:/)?.[1];
    const companyCall=companyQuestion && selected && !body.messages.some(m=>m.role==="tool");
    const searchQuestion=body.messages.some(m=>m.role==="user"&&JSON.stringify(m.content).includes("DEMO_COMPANY_SEARCH"));
    const searchCall=searchQuestion && body.tools?.some(t=>t.function?.name==="company_search") && !body.messages.some(m=>m.role==="tool");
    const brandLink=system.match(/企业品牌规范的可点击来源：(\[\[org:[^\]]+\]\])/)?.[1]??"";
    const content=system.includes("可重复执行的具体步骤")?JSON.stringify({
      name:"个人摘要",output:"document",instructions:"提炼摘要",inputs:[{label:"材料",kind:"text",value:""}],
    }):searchQuestion?(body.messages.some(m=>m.role==="tool")?"企业检索完成":"没有企业检索工具"):companyQuestion?"企业技能已应用\n\n[[品牌规范]]\n\n"+brandLink+"\n\n[[个人品牌规范]]":plan?JSON.stringify({items:[{kind:"task",title:"准备演示方案",due:""}]}):"演示助理已经收到问题";
    res.writeHead(200,{"content-type":"application/json"});
    const save=body.tools?.some(t=>t.function?.name==="note_create") && JSON.stringify(body.messages).includes("请保存演示笔记") && !body.messages.some(m=>m.role==="tool");
    const message=searchCall?{role:"assistant",content:"",tool_calls:[{id:"company_find",type:"function",function:{name:"company_search",arguments:JSON.stringify({query:"访客检索口令"})}}]}:companyCall?{role:"assistant",content:"",tool_calls:[{id:"company_load",type:"function",function:{name:"company_skill_load",arguments:JSON.stringify({name:selected})}}]}:save?{role:"assistant",content:"",tool_calls:[{id:"save_demo",type:"function",function:{name:"note_create",arguments:JSON.stringify({path:"助理保存.md",content:"# 助理写入当前浏览器"})}}]}:{role:"assistant",content};
    res.end(JSON.stringify({choices:[{message,finish_reason:save||companyCall||searchCall?"tool_calls":"stop"}],usage:{prompt_tokens:12,completion_tokens:8}}));
  });
  await new Promise(resolve=>model.listen(18953,"127.0.0.1",resolve));
  const owner=async(path,body,method=body?"POST":"GET")=>{
    const r=await fetch(base+"/api"+path,{method,headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body)});
    assert.equal(r.status,200,path+" "+r.status);
    return r.json();
  };
  const account = await owner("/me");
  assert.equal(account.personalStorage,"sync");
  assert.equal(account.runtime,"workerd");
  assert.equal(account.capabilities.serverAdmin,false);
  assert.equal(account.capabilities.telemetry,false);
  const {org}=await owner("/orgs",{name:"云杉科技"});
  const o="/o/"+org.id;
  const providerID=crypto.randomUUID().toUpperCase();
  await owner("/config/ops",{ops:[{op:"put",coll:"providers",item:{id:providerID,name:"演示模型",format:"openai",authStyle:"bearer",model:"mock",baseURL:"http://127.0.0.1:"+model.address().port+"/v1",stream:false,maxTokens:1000,extraHeaders:""}},{op:"select",providerID}],secrets:{["provider."+providerID]:"demo-model-secret"}});
  await owner(o+"/initialize",{about:"演示企业",copyKeys:true,groups:["市场","交付"],services:["providers:"+providerID],docs:[]});
  const rooms=(await owner(o+"/spaces")).spaces;
  const common=rooms.find(s=>s.category==="common");
  const root=o+"/spaces/"+common.id;
  const enterpriseSkill=await owner(root+"/create",{kind:"note",title:"技能/演示企业技能",text:"---\nname: 演示企业技能\ndescription: 验证企业最新规范\n---\nCOMPANY_VERSION_ONE"});
  await owner(root+"/create",{kind:"note",title:"访客检索口令",text:"访客检索口令是 DEMO-SEARCH-7731，只用于验证只读检索。"});
  const items=(await owner(root)).items;
  const dept=items.find(i=>i.directory==="departments");
  const before=await owner(o+"/members");
  const b=await launchBrowser();
  const p=await b.newPage({locale:"zh-CN",viewport:{width:390,height:844}});
  p.setDefaultTimeout(18000);
  const failures=[];
  p.on("pageerror",e=>failures.push(e.message));
  p.on("response",r=>{if(r.status()>=400&&r.status()!==401)failures.push(r.status()+" "+new URL(r.url()).pathname)});
  const button=name=>p.getByRole("button",{name,exact:true});
  const shot=async name=>{
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if(process.env.TEAM_SHOTS)await p.screenshot({path:process.env.TEAM_SHOTS+"/"+name+".png"});
  };
  try{
    if(process.argv.includes("--apps-only"))return await testVisitorApps(b,base,root,setUser);
    await testPersonalTokens(b,base,setUser,token);
    if (process.argv.includes("--tokens-only")) return;
    calls.length=0;
    const url=path=>base+"/api"+path;
    const api=async(path,method="GET",data)=>{
      return p.request.fetch(url(path),{method,data,headers:{"x-ardelva":"1","x-demo-read":"0","x-user-id":"tester","x-space-ai":"1"}});
    };
    const adminPage=await b.newPage({locale:"zh-CN"});
    try {
      await adminPage.goto(base);
      await adminPage.getByRole("link",{name:"使用令牌登录",exact:true}).click();
      await adminPage.getByLabel("访问令牌",{exact:true}).fill(token);
      await adminPage.getByRole("button",{name:"进入",exact:true}).click();
      await adminPage.locator(".sidebar").waitFor();
      const adminMe=await (await adminPage.request.get(url("/me"))).json();
      assert.ok(!adminMe.demoOrg);
      const created=await adminPage.request.post(url(root+"/create"),{headers:{"x-ardelva":"1"},data:{kind:"note",title:"管理员令牌写入验证",text:"TOKEN_ADMIN_CAN_WRITE"}});
      assert.equal(created.status(),200);
      await owner(root+"/seedSkills",{lang:"zh"});
      const documents=(await owner(root)).items;
      const brandSkill=documents.find(item=>item.title==="技能/品牌规范");
      await owner(root+"/save/"+brandSkill.id,{rev:brandSkill.rev,text:"---\nname: 企业品牌规范\ndescription: 共享规范\n---\n\n- **知识库的 [[品牌规范]] 页面**：文字上的规范和模板文件。"});
      await adminPage.goto(base+"/spaces?org="+org.id+"&space="+common.id+"&item="+brandSkill.id);
      await adminPage.locator(".cm-wikilink-w").filter({hasText:"品牌规范"}).first().click();
      await adminPage.waitForURL(u=>u.searchParams.get("item")!==brandSkill.id,{timeout:10000});
      assert.equal(new URL(adminPage.url()).searchParams.get("item"),documents.find(item=>item.title==="品牌规范").id);
      const brandDocument=documents.find(item=>item.title==="品牌规范");
      await owner(root+"/delete/"+brandDocument.id,{rev:brandDocument.rev});
      await adminPage.goto(base+"/spaces?org="+org.id+"&space="+common.id+"&item="+brandSkill.id);
      await adminPage.locator(".cm-wikilink-w").filter({hasText:"品牌规范"}).first().click();
      await adminPage.getByRole("alert").filter({hasText:"找不到文档或无权访问"}).waitFor();
      assert.equal(new URL(adminPage.url()).searchParams.get("item"),brandSkill.id);
      assert.equal((await (await adminPage.request.get(url("/skills/company-brand"))).json()).pages[0].id,null);
      assert.equal((await adminPage.request.post(url("/skills/company-brand?org="+org.id),{headers:{"x-ardelva":"1"},data:{}})).status(),200);
      const restoredBrand=(await (await adminPage.request.get(url("/skills/company-brand"))).json()).pages[0];
      const otherRoom=await owner(o+"/spaces",{name:"链接边界验证"});
      const remote=await owner(o+"/spaces/"+otherRoom.id+"/create",{kind:"note",title:"仅其他空间存在",text:"REMOTE_TARGET"});
      const template=await owner(root+"/create",{kind:"note",title:"模板/链接验证",text:"[[品牌规范]]\n\n[[仅其他空间存在]]\n\n[[org:"+org.id+"/"+otherRoom.id+"/"+remote.id+"|明确的跨空间链接]]"});
      const templateURL=base+"/spaces?org="+org.id+"&space="+common.id+"&item="+template.id;
      await adminPage.goto(templateURL);
      await adminPage.locator(".cm-wikilink-w").filter({hasText:"品牌规范"}).click();
      await adminPage.waitForURL(u=>u.searchParams.get("item")===restoredBrand.id);
      await adminPage.goto(templateURL);
      await adminPage.locator(".cm-wikilink-w").filter({hasText:"仅其他空间存在"}).click();
      await adminPage.getByRole("alert").filter({hasText:"找不到文档或无权访问"}).waitFor();
      assert.equal(new URL(adminPage.url()).searchParams.get("space"),common.id);
      await adminPage.locator(".cm-wikilink-w").filter({hasText:"明确的跨空间链接"}).click();
      await adminPage.waitForURL(u=>u.searchParams.get("space")===otherRoom.id&&u.searchParams.get("item")===remote.id);
      await adminPage.getByText("REMOTE_TARGET",{exact:true}).waitFor();

    } finally {await adminPage.close();}
    assert.equal((await api("/demo","POST",{})).status(),404);
    assert.equal((await api(o)).status(),401);
    await p.goto(base);
    await button("使用 SSO 登录").click();
    await p.waitForURL(base+"/");
    await p.goto(base+"/notes");
    await p.locator(".notes-home").waitFor();
    const identity=await (await api("/me")).json();
    assert.ok(identity.email);

    // Real Demo SSO: read a published template, use it for personal printing,
    // and observe withdrawal immediately without granting administrator rights.
    const originalBrand=await owner(o+"/brand");
    let demoBrand=await owner(o+"/brand",{...originalBrand,allowPersonal:true,
      brand:{...originalBrand.brand,company:"Demo published brand",enabled:true}},"PUT");
    const publication=await (await api(o+"/brand")).json();
    assert.equal(publication.brand.company,"Demo published brand");
    assert.equal(publication.canEdit,false);
    await p.goto(base+"/settings#brand");
    await p.getByLabel("查看或管理品牌").selectOption(org.id);
    await p.getByText("由组织管理员统一维护",{exact:true}).waitFor();
    assert.equal(await p.getByText("无法读取组织品牌",{exact:true}).count(),0);
    assert.equal(await p.getByRole("button",{name:"保存并发布到组织",exact:true}).count(),0);
    const printed=await p.evaluate(async()=>{
      const {printSelection}=await import("/web/lib/brand.ts");
      return (await printSelection("")).id;
    });
    assert.equal(printed,org.id);
    demoBrand=await owner(o+"/brand",{...demoBrand,allowPersonal:false},"PUT");
    const revoked=await (await api(o+"/brand")).json();
    assert.equal(revoked.rev,0);
    assert.equal(revoked.brand.company,undefined);
    assert.equal(await p.evaluate(async()=>{
      const {printSelection}=await import("/web/lib/brand.ts");
      return (await printSelection("")).id;
    }),"none");
    await owner(o+"/brand",{...originalBrand,rev:demoBrand.rev},"PUT");
    await p.goto(base+"/notes");
    await p.locator(".notes-home").waitFor();

    const sidebar=p.locator(".sidebar");
    await sidebar.locator(".demo-account-email").waitFor({state:"attached"});
    assert.equal(await sidebar.locator(".demo-account-email").textContent(),identity.email);
    assert.equal(await sidebar.getByRole("button",{name:"退出登录",exact:true,includeHidden:true}).count(),0);
    assert.equal(await sidebar.locator(".sidebar-nav").getByRole("link",{name:"设置",exact:true,includeHidden:true}).count(),0);
    assert.equal(await sidebar.locator(".conn").getByRole("link",{name:"设置",exact:true,includeHidden:true}).count(),1);
    await shot("sso-personal-mobile");
    const picker=p.locator(".main .topbar").getByRole("combobox",{name:"选择知识库"});
    await picker.selectOption(org.id);
    await p.locator(".notes-home").getByText(common.name,{exact:true}).waitFor();
    await picker.selectOption("");
    const personal=await p.evaluate(async()=>{
      const {api,auth}=await import("/web/lib/api.ts");
      if(!auth.localLibrary)throw Error("Personal library must be local");
      const note=(await api("PUT","/notes/file",{path:"私人测试.md",baseRev:0,content:"# 私人内容"})).note;
      const table=await api("POST","/tables",{name:"个人表格",columns:[{name:"项目",type:"text"}]});
      await api("POST","/tables/"+table.id+"/rows",{rows:[{"项目":"个人记录"}]});
      return {note,table};
    });
    await p.reload();
    await p.locator(".notes-home").waitFor();
    assert.equal(await p.evaluate(async id=>{
      const {api}=await import("/web/lib/api.ts");
      const saved=await api("GET","/notes/file?id="+id);
      await api("PUT","/notes/file",{id,path:"私人测试.md",baseRev:saved.note.rev,content:"# 修改后的私人内容"});
      return (await api("GET","/notes/file?id="+id)).content;
    },personal.note.id),"# 修改后的私人内容");
    await p.goto(base+"/notes/"+personal.note.id);
    const editor=p.locator(".cm-content[contenteditable=true]");
    await editor.fill("# 界面保存的私人内容");
    await p.getByText("已存至本机",{exact:true}).waitFor();
    await p.reload();
    await p.getByText("界面保存的私人内容",{exact:true}).first().waitFor();
    const tables=await p.evaluate(async()=>{
      const {api}=await import("/web/lib/api.ts");
      return (await api("GET","/tables")).tables;
    });
    assert.ok(tables.some(t=>t.id===personal.table.id));
    // SSO uses the standard workspace, a real per-account conversation and the
    // organization's managed model without exposing its credential to the client.
    await p.goto(base+"/chat");
    await waitUntil(p, async()=>(await import("/web/lib/store.ts")).useStore.getState().connection==="online");
    const config=await (await api("/config")).json();
    assert.ok(config.config.providers.some(x=>x.managedBy?.id===org.id || x.managedBy===org.id),JSON.stringify(config));
    assert.ok(!JSON.stringify(config).includes("demo-model-secret"));
    const conversation=await p.evaluate(async()=>{
      const {API,newID}=await import("/web/lib/api.ts");
      const c=await API.createConversation(newID());
      await API.send(c.id,{id:newID(),role:"user",text:"演示个人问题",createdAt:Date.now(),toolCalls:[],isError:false,isNote:false});
      return c;
    });
    await p.goto(base+"/c/"+conversation.id);
    await p.getByText("演示助理已经收到问题",{exact:true}).first().waitFor();
    await p.evaluate(async()=>{
      const {API,newID}=await import("/web/lib/api.ts");
      const c=await API.createConversation(newID());
      await API.send(c.id,{id:newID(),role:"user",text:"请保存演示笔记",createdAt:Date.now(),toolCalls:[],isError:false,isNote:false});
    });
    await waitUntil(p, async()=>{
      const {api}=await import("/web/lib/api.ts");
      return (await api("GET","/notes?since=0")).changes.some(n=>n.path==="助理保存.md");
    });
    await p.goto(base+"/skills");
    await p.getByRole("heading",{name:"企业共享技能",exact:true}).waitFor();
    await p.getByRole("link",{name:"演示企业技能",exact:true}).waitFor();
    const shared=(await (await api("/skills/company")).json()).skills;
    assert.ok(shared.some(s=>s.brand),"Company brand is available without personal installation");
    const useCompanySkill=async()=>{
      const c=await p.evaluate(async()=>{
        const {API,newID}=await import("/web/lib/api.ts");
        const c=await API.createConversation(newID());
        await API.send(c.id,{id:newID(),role:"user",text:"DEMO_COMPANY_SKILL",createdAt:Date.now(),toolCalls:[],isError:false,isNote:false});
        return c;
      });
      await p.goto(base+"/c/"+c.id);
      await p.getByText("企业技能已应用",{exact:true}).first().waitFor();
      return c.id;
    };
    await useCompanySkill();
    assert.ok(calls.some(c=>JSON.stringify(c.body.messages.filter(m=>m.role==="system")).includes("COMPANY_VERSION_ONE")));
    // SSO visitors are not members, yet their private assistant can search the demo company read-only.
    const searched=await p.evaluate(async()=>{
      const {API,newID}=await import("/web/lib/api.ts");
      const c=await API.createConversation(newID());
      await API.send(c.id,{id:newID(),role:"user",text:"DEMO_COMPANY_SEARCH",createdAt:Date.now(),toolCalls:[],isError:false,isNote:false});
      return c;
    });
    await p.goto(base+"/c/"+searched.id);
    await p.getByText("企业检索完成",{exact:true}).first().waitFor();
    const found=calls.flatMap(c=>c.body.messages).filter(m=>m.role==="tool"&&m.tool_call_id==="company_find").map(m=>JSON.stringify(m.content)).join("\n");
    assert.match(found,/DEMO-SEARCH-7731/);
    assert.match(found,/\[\[org:/);
    await owner(root+"/save/"+enterpriseSkill.id,{rev:1,text:"---\nname: 演示企业技能\ndescription: 验证企业最新规范\n---\nCOMPANY_VERSION_TWO"});
    const firstCall=calls.length;
    await useCompanySkill();
    assert.ok(calls.slice(firstCall).some(c=>JSON.stringify(c.body.messages.filter(m=>m.role==="system")).includes("COMPANY_VERSION_TWO")));
    assert.ok(calls.slice(firstCall).every(c=>!JSON.stringify(c.body).includes("COMPANY_VERSION_ONE")));
    assert.equal((await api(root+"/save/"+enterpriseSkill.id,"POST",{rev:2,text:"tampered"})).status(),403);
    const pages=(await (await api("/skills/company-brand")).json()).pages;
    const brandPage=pages.find(page=>page.org===org.id);
    const brandSkillDocument=(await owner(root)).items.find(item=>item.title==="技能/品牌规范");
    await p.goto(base+"/spaces?org="+org.id+"&space="+common.id+"&item="+brandSkillDocument.id);
    await p.locator(".cm-wikilink-w").filter({hasText:"品牌规范"}).first().click();
    await p.waitForURL(u=>u.searchParams.get("item")===brandPage.id);
    const title = p.locator(".network-crumb .path-title");
    await title.waitFor();
    assert.equal(await title.getAttribute("title"),"企业知识库 / "+common.name+" / 品牌规范.md");
    assert.ok(await title.evaluate(el=>{const label=el.querySelector("span");return label.clientWidth>0&&label.scrollWidth<=label.clientWidth;}));
    const docURL = p.url();
    await title.click();
    const pathDialog = p.getByRole("dialog",{name:"文件路径"});
    assert.deepEqual(await pathDialog.locator("nav button").allTextContents(),["企业知识库",common.name,"品牌规范.md"]);
    await pathDialog.getByRole("button",{name:"品牌规范.md"}).click();
    await p.locator('.sidebar.open .ent-tree .tree-row[aria-current="page"]').filter({hasText:"品牌规范.md"}).waitFor();
    assert.equal(p.url(),docURL);
    await p.locator(".scrim.mobile-only").click({position:{x:380,y:180}});
    await title.click();
    await pathDialog.getByRole("button",{name:common.name,exact:true}).click();
    await p.locator('.sidebar.open .ent-tree button[aria-expanded="true"]').filter({hasText:common.name}).first().waitFor();
    await p.locator(".scrim.mobile-only").click({position:{x:380,y:180}});
    assert.equal(brandPage.space,common.id);assert.ok(brandPage.id);assert.equal(brandPage.canCreate,false);
    assert.equal((await api("/skills/company-brand?org="+org.id,"POST",{})).status(),403);
    await owner(root+"/save/"+brandPage.id,{rev:1,text:"# 企业品牌规范\nCOMPANY_BRAND_SOURCE"});
    const brandConv=await useCompanySkill();
    for(const label of ["品牌规范","企业品牌规范"]) {
      await p.getByRole("link",{name:label,exact:true}).last().click();
      await p.waitForURL(u=>u.pathname==="/spaces"&&u.searchParams.get("item")===brandPage.id&&u.searchParams.get("space")===common.id);
      await p.getByText("COMPANY_BRAND_SOURCE",{exact:false}).first().waitFor();
      assert.equal(await p.getByRole("button",{name:"编辑",exact:true}).count(),0);
      await p.goto(base+"/c/"+brandConv);
    }
    await p.getByRole("link",{name:"个人品牌规范",exact:true}).last().click();
    const createPersonal=p.getByRole("dialog",{name:"在个人知识库创建品牌规范？"});
    await createPersonal.getByRole("button",{name:"确定",exact:true}).click();
    await p.waitForURL(/\/notes\/[^/]+$/);
    const personalBrandId=new URL(p.url()).pathname.split('/').at(-1);
    const personalBrand=await p.evaluate(async id=>(await import("/web/lib/notes.ts")).NotesAPI.read(id),personalBrandId);
    assert.equal(personalBrand.note.path,"品牌规范.md");
    assert.ok(!personalBrand.content.includes("COMPANY_BRAND_SOURCE"));
    await p.goto(base+"/c/"+brandConv);
    await p.getByRole("link",{name:"品牌规范",exact:true}).last().click();
    await p.waitForURL(u=>u.searchParams.get("item")===brandPage.id);
    await p.goto(base+"/c/"+brandConv);
    await p.getByRole("link",{name:"个人品牌规范",exact:true}).last().click();
    await p.waitForURL(u=>u.pathname==="/notes/"+personalBrandId);
    await p.goto(base+"/plan");
    await p.locator(".plan-input input").fill("准备演示方案");
    await button("添加到计划").click();
    await p.getByText("已添加待办 · 准备演示方案",{exact:true}).waitFor();
    await p.goto(base+"/plan/todo");
    await p.getByText("准备演示方案",{exact:true}).first().waitFor();
    await p.reload();
    await p.getByText("准备演示方案",{exact:true}).first().waitFor();
    assert.ok(calls.length>=2);
    assert.ok(
      calls.every(c=>!c.body.tools?.some(t=>t.function?.name.startsWith("table_") && t.function.name !== "table_list" && t.function.name !== "table_query")),
      "Do not write invisible server tables from a local trial library",
    );
    assert.ok(calls.every(c=>c.key==="Bearer demo-model-secret"));
    assert.equal((await api("/calendar/accounts")).status(),200);
    await p.goto(base+"/settings#org");
    assert.equal(await p.locator(".settings-admin").getByRole("link",{name:"组织管理中心"}).count(),0,"Demo SSO 标准成员不应看到组织管理中心入口");
    const me=await (await api("/me")).json();
    assert.match(me.userId,/^visit-/);
    assert.equal(me.demoOrg,org.id);
    const phone=await loginPhone();
    const mobileMe=await (await phone.api("GET","/me")).json();
    assert.equal(mobileMe.userId,me.userId);
    assert.equal(mobileMe.demoOrg,org.id);
    assert.ok(mobileMe.sessionId);
    assert.notEqual(mobileMe.sessionId,me.sessionId);
    assert.ok((await (await phone.api("GET","/config")).json()).config);
    assert.equal((await phone.api("GET",root+"/detail/"+brandPage.id)).status,200);
    assert.equal((await phone.api("POST",root+"/create",{kind:"note",title:"mobile write"})).status,403);
    assert.equal(me.personalStorage,"local");
    assert.equal((await (await api("/links")).json()).publicAllowed,false);
    assert.equal((await phone.api("POST","/notes/tasks/feed",{})).status,403);
    assert.equal((await (await api(o)).json()).role,"member");
    for(const room of rooms){
      const s=await (await api(o+"/spaces/"+room.id)).json();
      assert.equal(s.role,"reader");
      assert.equal(s.manager,false);
    }
    for(const [path,method] of [[o,"PATCH"],[o+"/config","GET"],[o+"/audit","GET"],[o+"/invite-links","GET"],
      [o+"/dashboard","GET"],[o+"/usage","GET"],[o+"/index-status","GET"],
      [o+"/im/admin/channels","GET"],[o+"/contacts","POST"],[o+"/forum/settings","PUT"],[o+"/forum/topics","POST"],
      [o+"/members/tester","DELETE"],[o+"/dashboard","PUT"],[o+"/reindex","POST"],[o+"/spaces/directory","POST"],
      [o+"/spaces","POST"],[root+"/create","POST"],[root+"/cell/"+dept.id,"POST"],[root+"/review/"+dept.id,"POST"],
      ["/notes/file","PUT"],["/tables","POST"],["/personal/tables","POST"],["/o/o-other/spaces","GET"],
      ["/orgs","POST"],[root+"/retrieve/"+common.id,"POST"],[root+"/verify/"+common.id,"POST"],[root+"/ask/"+common.id,"POST"]]){
      assert.equal((await api(path,method,method==="GET"?undefined:{})).status(),403,path);
    }
    // Demo SSO 标准成员可以在「团队」中发起私聊并实时互发消息，同时保留只读知识库边界
    const membersNow=await owner(o+"/members");
    const visitorRow=membersNow.find(m=>m.userId===me.userId);
    assert.equal(visitorRow?.role,"member","Demo SSO 账号应以标准成员身份加入演示组织");
    const forum=await api(o+"/forum/settings");
    assert.equal(forum.status(),200);
    assert.deepEqual(await forum.json(),{enabled:false,admin:false,boards:[],readOnly:true});
    await owner(o+"/forum/settings",{enabled:true},"PUT");
    const sample=await owner(o+"/forum/topics",{board:"general",title:"演示论坛指南",body:"这是一篇只读帖子",requestId:"demo-forum-topic"});
    await owner(o+"/forum/topics/"+sample.id+"/replies",{body:"这是一条只读回复",requestId:"demo-forum-reply"});
    await p.goto(base+"/team/"+org.id+"/forum");
    await p.locator(".forum-row").getByText("演示论坛指南").waitFor();
    assert.equal(await p.getByRole("button",{name:/发起讨论|论坛设置|版块管理|论坛通知|精选审核/}).count(),0);
    await p.locator(".forum-row").getByText("演示论坛指南").click();
    await p.getByText("这是一条只读回复",{exact:true}).waitFor();
    await owner(o+"/forum/topics/"+sample.id+"/replies",{body:"刷新后的只读回复",requestId:"demo-forum-refresh"});
    await p.getByRole("button",{name:"刷新论坛",exact:true}).click();
    await p.getByText("刷新后的只读回复",{exact:true}).waitFor();
    assert.equal(await p.locator(".team-forum button").count(),0);
    assert.equal((await api(o+"/forum/topics","POST",{})).status(),403);
    await owner(o+"/forum/settings",{enabled:false},"PUT");
    const contacts=await api(o+"/contacts");
    assert.equal(contacts.status(),200);
    assert.deepEqual(await contacts.json(),{policy:{directory:"all",directMessages:"allow",calls:"allow"},contacts:[],readOnly:true});
    await p.goto(base+"/team/"+encodeURIComponent(org.id)+"/contacts");
    const ownerId=membersNow.find(m=>m.role==="owner").userId;
    const ownerSeen=(await (await api(o+"/members")).json()).find(m=>m.userId===ownerId);
    const ownerName=ownerSeen.name||ownerSeen.email||ownerId;
    await p.getByPlaceholder("搜索同事、部门或助手").fill(ownerName);
    await p.locator(".team-contacts .team-person").filter({hasText:ownerName}).first().click();
    const peer=p.getByRole("dialog",{name:"成员名片"});
    for(const name of ["语音通话","视频通话"])await peer.getByRole("button",{name,exact:true}).waitFor();
    await peer.getByRole("button",{name:"发消息",exact:true}).click();
    const imComposer=p.locator(".team-composer textarea");
    await imComposer.waitFor();
    await imComposer.fill("Demo SSO 成员发送的实时消息");
    await imComposer.press("Enter");
    await p.locator(".team-feed").getByText("Demo SSO 成员发送的实时消息").waitFor();
    const dmChId=decodeURIComponent(new URL(p.url()).pathname.split("/c/")[1]);
    const ownerReply=await fetch(base+"/api"+o+"/im/channels/"+dmChId+"/messages",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify({content:"组织所有者回复给 SSO 成员"})});
    assert.equal(ownerReply.status,201,"组织所有者回复 IM 消息应返回 201");
    await p.locator(".team-feed").getByText("组织所有者回复给 SSO 成员").waitFor();
    assert.equal(await p.locator("a[href='/team/"+encodeURIComponent(org.id)+"/admin']").count(),0,"标准成员不应看到组织管理入口");

    await p.goto(base+"/spaces?org="+org.id);
    await button(common.name+" · 空间概览").click();
    await p.locator(".ent-home").first().waitFor();
    await shot("sso-room");
    assert.equal(await button("通知").count(),0);
    assert.equal((await api(root+"/knowledge-history")).status(),200);
    const knowledge=await api(root+"/knowledge/"+common.id,"POST",{text:"演示企业",scope:"current"});
    assert.equal(knowledge.status(),200,await knowledge.text());
    assert.ok(!/"error"/.test(await knowledge.text()),await knowledge.text());
    assert.equal((await (await api(root+"/knowledge-history")).json()).turns.length,1);
    await button("成员").click();
    await p.getByText(/成员 · \d+/).waitFor();
    assert.equal(await p.getByText("访问权限",{exact:true}).count(),0,"标准成员在只读知识库中不应看到管理员授权表");
    assert.equal(await button("新建内容").count(),0);
    await p.setViewportSize({width:1366,height:840});
    await p.goto(base+"/spaces?org="+org.id+"&space="+common.id+"&item="+dept.id);
    await p.locator(".network-grid tbody tr").first().waitFor();
    await shot("sso-table");
    assert.equal(await p.locator(".roster-edit").count(),0);
    assert.equal(await button("新增部门").count(),0);
    assert.deepEqual(failures,[]);
    await p.locator(".sidebar .conn").getByRole("link",{name:"设置",exact:true}).click();
    await p.getByRole("tab",{name:"账号",exact:true}).click();
    await button("退出登录").click();
    await button("使用 SSO 登录").waitFor();
    assert.equal((await api(o)).status(),401);
    await button("使用 SSO 登录").click();
    await p.waitForURL(base+"/");
    await p.goto(base+"/notes");
    await p.locator(".notes-home").waitFor();
    assert.equal((await (await api("/me")).json()).userId,me.userId);
    assert.equal(await p.evaluate(async id=>{
      const {NotesAPI}=await import("/web/lib/notes.ts");
      const note=await NotesAPI.read(id);
      await NotesAPI.remove({id});
      return note.content;
    },personal.note.id),"# 界面保存的私人内容");
    setUser({sub:"second-visitor",email:"second@example.com",name:"Second"});
    await p.locator(".sidebar .conn").getByRole("link",{name:"设置",exact:true}).click();
    await p.getByRole("tab",{name:"账号",exact:true}).click();
    await button("退出登录").click();
    await button("使用 SSO 登录").click();
    await p.waitForURL(base+"/");
    assert.notEqual((await (await api("/me")).json()).userId,me.userId);
    await p.locator(".sidebar .demo-account-email").filter({hasText:"second@example.com"}).waitFor({state:"attached"});
    // 另一位 SSO 成员在成员列表中可以看到第一位成员，但绝不能泄露对方私人邮箱
    const secondViewMembers=await (await api(o+"/members")).json();
    const firstFromSecond=secondViewMembers.find(m=>m.userId===me.userId);
    assert.ok(firstFromSecond,"另一位 SSO 成员应在通讯录看到同组织成员");
    assert.equal(firstFromSecond.email,null,"不得向其他演示 SSO 成员泄露私人邮箱");
    assert.deepEqual(await (await api("/conversations")).json(),[]);
    assert.equal((await api("/conversations/"+conversation.id)).status(),404);
    assert.equal(await p.evaluate(async()=>{
      const {api}=await import("/web/lib/api.ts");
      return (await api("GET","/notes?since=0")).changes.some(n=>n.path==="助理保存.md" || n.path==="私人测试.md");
    }),false);
    assert.deepEqual((await (await api(root+"/knowledge-history")).json()).turns,[]);
    await testVisitorApps(b,base,root,setUser);
    await testPersonalSync(b, base, root, setUser, loginPhone);
    const finalMembers=await owner(o+"/members");
    assert.ok(finalMembers.every(m=>before.some(x=>x.userId===m.userId) || (/^visit-/.test(m.userId) && m.role==="member")),"演示组织只允许初始成员与标准成员角色的 SSO 访客");
    console.log("Demo administrator token login/write, SSO standard member IM, read-only library, assistant, plan, managed model and account isolation passed");
  }catch(e){
    console.error(failures,(await p.locator("body").innerText()).slice(0,500));
    throw e;
  }finally{await b.close();await new Promise(resolve=>model.close(resolve))}
}

// One subject across the browser and the device session, without joining the demo company.
async function testPersonalSync(b, base, root, setUser, loginPhone) {
  const web = await b.newPage({locale:"zh-CN"});
  const settings = await b.newPage({locale:"zh-CN"});
  const member = {sub:"sync-user",email:"test@ardelva.com",name:"Sync"};
  try {
    setUser(member);
    await web.goto(base+"/auth/login?return=/notes");
    await web.locator(".notes-home").waitFor();
    const me = async () => (await web.request.get(base+"/api/me")).json();
    const local = await me();
    assert.equal(local.personalStorage,"local");
    await web.evaluate(async () => {
      const {api} = await import("/web/lib/api.ts");
      await api("PUT","/notes/file",{path:"local.md",baseRev:0,content:"local draft"});
    });
    // Existing private preferences must survive enabling server sync.
    for (const [path,data] of [["/calendar/prefs",{workStart:"08:15"}],["/mail/prefs",{instructions:"before sync"}]]) {
      const result = await web.request.put(base+"/api"+path,{headers:{"x-ardelva":"1"},data});
      assert.equal(result.status(),200);
    }
    setUser({...member,email_verified:true});
    await web.goto(base+"/auth/login?return=/notes");
    await web.locator(".notes-home").waitFor();
    const linked = await me();
    assert.equal(linked.userId,local.userId);
    assert.equal(linked.personalStorage,"sync");
    const phone = await loginPhone();
    const appMe = await (await phone.api("GET","/me")).json();
    assert.equal(appMe.userId,linked.userId);
    assert.equal(appMe.personalStorage,"sync");
    const mac = await loginPhone("mac");
    assert.equal((await (await mac.api("GET","/me")).json()).userId,linked.userId);
    assert.equal((await mac.api("POST","/handoff",{path:"/settings?embed=1#calendar"})).status,200);
    assert.equal((await mac.api("POST","/handoff",{path:"/settings?embed=1#services/other"})).status,403);
    assert.equal((await mac.api("GET","/skills")).status,200);
    assert.equal((await phone.api("POST",root+"/create",{kind:"note",title:"denied"})).status,403);
    assert.equal((await phone.api("POST","/shares",{})).status,403);
    assert.equal((await phone.api("POST","/personal/tables",{since:0})).status,200);
    const manifest = async () => (await (await phone.api("GET","/notes?since=0")).json()).changes;
    await waitUntil(web, async () => (await import("/web/lib/personalSync.ts")).useReplica.getState().phase==="migration");
    await web.locator('.sidebar .replica-indicator[data-phase="migration"]').waitFor();
    await web.locator(".sidebar .replica-status").getByText("确认同步本机资料").waitFor();
    assert.equal((await manifest()).some(n=>n.path==="local.md"),false);
    await web.evaluate(async () => (await import("/web/lib/personalSync.ts")).synchronize(true));
    assert.ok((await manifest()).some(n=>n.path==="local.md"));
    assert.equal((await phone.api("PUT","/notes/file",{path:"Projects/nested.md",baseRev:0,content:"nested"})).status,200);
    const saved = await (await phone.api("PUT","/notes/file",{path:"mobile.md",baseRev:0,content:"from phone"})).json();
    assert.equal(await web.evaluate(async id=>{
      const {synchronize} = await import("/web/lib/personalSync.ts");
      await synchronize();
      const {api}=await import("/web/lib/api.ts");
      return (await api("GET","/notes/file?id="+id)).content;
    }, saved.note.id),"from phone");

    assert.equal((await (await mac.api("GET","/notes/file?id="+saved.note.id)).json()).content,"from phone");
    const tree = web.locator(".sidebar .personal-tree");
    for (const name of ["local.md","mobile.md","Projects"]) {
      await tree.getByRole("button",{name,exact:true}).waitFor();
    }
    await tree.getByRole("button",{name:"Projects",exact:true}).click();
    await tree.getByRole("button",{name:"nested.md",exact:true}).waitFor();
    await tree.getByRole("button",{name:"nested.md",exact:true}).click();
    const nested = web.locator('.path-title[title="个人知识库 / Projects / nested.md"]');
    await nested.hover();
    await tree.getByRole("button",{name:"Projects",exact:true}).click();
    await web.locator(".path-ancestors").getByRole("button",{name:"Projects"}).click();
    await tree.getByRole("button",{name:"nested.md",exact:true}).waitFor();
    await tree.getByRole("button",{name:"Projects",exact:true}).click();
    await web.locator(".sidebar .side-filter input").fill("unrelated");
    await nested.click();
    await web.locator(".file-path").getByRole("button",{name:"nested.md"}).click();
    await tree.locator('.tree-row:has(> .name[aria-current="page"])').filter({hasText:"nested"}).waitFor();
    // A second browser may already have initialized an empty database.
    // It should download the library without a migration click, even after reload.
    const fresh = await b.newPage({locale:"zh-CN",viewport:{width:340,height:780}});
    try {
      await fresh.goto(base);
      await fresh.evaluate(async user=>{
        const {engine,prepare,withLibrary}=await import("/web/lib/device.ts");
        const db=new (await engine).Database();
        try {
          await prepare(db);
          await withLibrary(user,store=>store.write(new Map([["sqlite",db.export()]])));
        } finally { db.close(); }
      },linked.userId);
      // Cold mobile SSO: distinguish a blocked manifest from a genuinely empty library.
      const manifestGate = Promise.withResolvers();
      await fresh.route(/\/api\/notes\?.*replica=1/, async route=>{
        await manifestGate.promise;
        await route.continue();
      },{times:1});
      try {
        await fresh.goto(base+"/auth/login?return=/notes");
        await fresh.locator('.notes-home [data-stage="manifest"]').waitFor();
        assert.equal(await fresh.getByText("笔记库还是空的。").count(),0);
      } finally { manifestGate.resolve(); }
      const icon=fresh.locator('.main .topbar .replica-indicator[data-phase="synced"]');
      for (const reload of [false,true]) {
        if (reload) await fresh.reload();
        await icon.waitFor();
        assert.match(await icon.getAttribute("aria-label"),/已同步/);
        assert.equal(await icon.textContent(),"");
        assert.equal(await fresh.locator(".replica-status").count(),0);
        await waitUntil(fresh, async id=>!!(await import("/web/lib/notes.ts")).useNotes.getState().notes[id],saved.note.id);
      }
    } finally { await fresh.close(); }
    const ref = {source:saved.note.id,kind:"note"};
    const preview = await (await phone.api("POST","/links/preview",ref)).json();
    const options = await (await phone.api("GET","/links")).json();
    assert.deepEqual(options.orgs,[]);
    assert.deepEqual(options.links,[]);
    assert.equal((await (await mac.api("GET","/notes/tasks/feed")).json()).url,null);
    const publish = () => phone.api("POST","/links",{...ref,revision:preview.revision,mode:"fixed",public:true});
    const readShare = url => {
      const u = new URL(url);
      const key = u.hash ? u.hash.slice(1) : u.pathname.replace(/^\/l\//, "");
      return fetch(base+"/api/link/read",{method:"POST",body:JSON.stringify({key})});
    };
    const share = await (await publish()).json();
    assert.equal((await readShare(share.url)).status,200);
    const anonPage = await b.newPage({locale:"zh-CN"});
    try {
      await anonPage.goto(share.url);
      await anonPage.locator(".link-document").waitFor();
      assert.equal(await anonPage.getByRole("button",{name:"使用 SSO 登录"}).count(),0);
    } finally { await anonPage.close(); }
    const feed = await (await mac.api("POST","/notes/tasks/feed",{})).json();
    assert.match(await (await fetch(feed.url)).text(),/BEGIN:VCALENDAR/);
    assert.equal((await phone.api("DELETE","/links/"+share.link.id)).status,200);
    assert.equal((await readShare(share.url)).status,404);
    await mac.api("DELETE","/notes/tasks/feed");
    assert.equal((await fetch(feed.url)).status,404);

    await web.goto(base+"/settings");
    for (const [name,id,path,key,value] of [
      ["日历","calendar","calendar/accounts","workStart","08:15"],
      ["邮件","mail","mail","instructions","before sync"],
    ]) {
      const load = web.waitForResponse(r=>r.url()===base+"/api/"+path);
      const tab = web.getByRole("tab",{name,exact:true});
      await tab.click();
      assert.equal((await (await load).json()).prefs[key],value);
      assert.equal(await tab.getAttribute("aria-selected"),"true");
      await web.locator("#"+id).getByText("当前使用 Demo 单点登录",{exact:false}).waitFor();
    }

    // No real mail account or outbound mail. Confirm the same private settings are read.
    const prefs = await web.request.put(base+"/api/mail/prefs",{headers:{"x-ardelva":"1"},data:{instructions:"personal settings"}});
    assert.equal(prefs.status(),200);
    assert.equal((await phone.api("POST","/handoff",{path:"/"})).status,403);
    const link = await (await phone.api("POST","/handoff",{path:"/settings?embed=1#mail"})).json();
    await settings.goto(link.url);
    const load = settings.waitForResponse(r=>r.url()===base+"/api/mail");
    await settings.locator("form button").click();
    await settings.locator("#mail").waitFor();
    assert.equal((await (await load).json()).prefs.instructions,"personal settings");
    assert.equal((await settings.request.get(link.url)).status(),400);

    // A changed SSO email must also disable existing links and old device sessions' sync access.
    const live = await (await publish()).json();
    const calendar = await (await mac.api("POST","/notes/tasks/feed",{})).json();
    setUser({...member,email:"test@example.com",email_verified:true});
    const outside = await loginPhone();
    assert.equal((await (await outside.api("GET","/me")).json()).personalStorage,"local");
    assert.equal((await phone.api("GET","/notes?since=0")).status,403);
    assert.equal((await readShare(live.url)).status,404);
    assert.equal((await fetch(calendar.url)).status,404);
    console.log("Verified SSO migration, two-way sync, read-only organization, mail handoff and personal link permissions passed");
  } finally {
    await web.close();
    await settings.close();
  }
}

async function testPersonalTokens(browser, base, setUser, admin) {
  // 手机浏览器登录的会话记成 web_mobile，和电脑网页一样能生成令牌
  const page = await browser.newPage({locale:"zh-CN",viewport:{width:375,height:812},
    userAgent:"Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"});
  const desktop = await browser.newPage({locale:"zh-CN"});
  const url = path => base + "/api" + path;
  try {
    setUser({sub:"token-visitor",email:"tokens@ardelva.com",email_verified:true,name:"Token test"});
    await desktop.goto(base+"/auth/login?return=/settings%23account");
    await desktop.getByRole("button",{name:"生成令牌"}).waitFor();
    assert.equal((await (await desktop.request.get(url("/sessions"))).json()).find(x=>x.current).platform,"web");
    await desktop.close();
    await page.goto(base+"/auth/login?return=/settings%23account");
    assert.equal((await (await page.request.get(url("/sessions"))).json()).find(x=>x.current).platform,"web_mobile");
    const name = page.getByLabel("令牌名称",{exact:true});
    await name.fill("记忆验收");
    await page.getByLabel("有效期",{exact:true}).selectOption("1");
    await page.getByRole("button",{name:"生成令牌"}).click();
    const modal = page.getByRole("dialog",{name:"令牌仅显示一次"});
    const token = await modal.getByLabel("测试令牌").inputValue();
    assert.ok(/^visit-[\w-]{43}~TEST-[A-F0-9-]{36}~[\w-]{43}$/.test(token));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await modal.getByRole("button",{name:"关闭"}).click();
    await page.reload();
    await page.getByText("记忆验收",{exact:true}).waitFor();
    assert.equal(await page.getByLabel("测试令牌",{exact:true}).count(),0);
    const item = (await (await page.request.get(url("/sessions"))).json()).find(x=>x.platform==="test");
    assert.ok(item.expires-item.created>3599000 && item.expires-item.created<=3600000);
    assert.ok(!("token" in item || "secret_hash" in item));
    const call = (path,method="GET",data,extra={})=>fetch(url(path),{method,headers:{authorization:"Bearer "+token,"content-type":"application/json",...extra},body:JSON.stringify(data)});
    const me = await (await page.request.get(url("/me"))).json();
    assert.equal((await (await call("/me")).json()).userId,me.userId);
    const exchange = await call("/me","GET",undefined,{"x-ardelva-browser":"1"});
    assert.equal(exchange.status,200);
    assert.ok(exchange.headers.get("set-cookie")?.includes("HttpOnly"));
    assert.equal((await call("/me","GET",undefined,{"x-ardelva-user":"other"})).status,401);
    assert.equal((await fetch(url("/test-tokens"),{method:"POST",headers:{authorization:"Bearer "+admin}})).status,403);
    assert.equal((await call("/test-tokens","POST",{name:"no",hours:1})).status,403);
    assert.equal((await call("/handoff","POST",{})).status,403);
    for(const path of ["/orgs","/memory","/config","/conversations","/sessions"]) {
      const r = await call(path);
      assert.equal(r.status,200,path);
      const data = await r.json();
      if(path==="/orgs") assert.deepEqual(data,await (await page.request.get(url(path))).json());
      if(path==="/config") assert.ok(data.config.providers.length);
    }
    assert.equal((await call("/o/"+me.demoOrg+"/config","GET")).status,403);
    const note = await call("/notes/file","PUT",{content:"自动化验收笔记",path:"令牌测试.md",baseRev:0});
    assert.equal(note.status,200);
    const saved = (await note.json()).note;
    assert.equal(saved.path,"令牌测试.md");
    const chat = "/conversations/"+crypto.randomUUID().toUpperCase();
    const data = {message:{id:crypto.randomUUID(),text:"记忆测试对话"}};
    assert.equal((await call(chat+"/send","POST",data)).status,200);
    assert.ok((await (await call(chat+"/send","POST",data)).json()).duplicate);
    let response;
    for(let n=0;n<60;n++) {
      response = await (await call(chat)).json();
      if(!response.run) break;
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    assert.ok(response.messages.some(m=>m.role==="assistant" && m.text==="演示助理已经收到问题"));
    const ws = new WebSocket(base.replace("http:", "ws:")+"/api/ws",{headers:{authorization:"Bearer "+token}});
    const closed = new Promise(resolve=>ws.onclose=e=>resolve(e.code));
    const hello = new Promise((resolve,reject)=>{
      ws.onopen=()=>ws.send(JSON.stringify({type:"hello",lastSeq:0}));
      ws.onmessage=e=>{ const m=JSON.parse(e.data); if(m.type==="hello_ack") resolve(m.sessionId); };
      ws.onerror=()=>reject(new Error("WebSocket connection failed"));
    });
    const deadline = () => new Promise(resolve=>setTimeout(resolve,15000).unref());
    assert.equal(await Promise.race([hello,deadline()]),item.id);
    await page.getByRole("button",{name:"撤销令牌"}).click();
    const revoked = page.waitForResponse(r=>r.url()===url("/sessions/"+item.id) && r.request().method()==="DELETE");
    await page.getByRole("dialog").getByRole("button",{name:"撤销令牌"}).click();
    assert.equal((await revoked).status(),200);
    assert.equal((await call("/me")).status,401);
    await page.getByText("记忆验收",{exact:true}).waitFor({state:"detached"});
    assert.equal(await Promise.race([closed,deadline()]),4001);
    assert.equal((await fetch(url("/me"),{headers:{cookie:"ardelva_session="+token}})).status,401);
    assert.equal((await page.request.get(url(chat))).status(),200);
    assert.equal((await page.request.get(url("/notes/file?id="+saved.id))).status(),200);
    console.log("Demo SSO test token lifecycle, account parity, live revocation and retained chat/note passed");
  } finally {
    await page.close();
    setUser({sub:"old-owner",email:"alice@example.com",name:"Alice"});
  }
}

async function testVisitorApps(browser,base,root,setUser){
  const login=async(sub,sync)=>{
    setUser({sub,email:sub+(sync?"@ardelva.com":"@example.org"),email_verified:true,name:sub});
    const page=await browser.newPage({locale:"zh-CN"});
    page.setDefaultTimeout(15000);
    page.on("pageerror",e=>console.error(e.message));
    await page.goto(base+"/auth/login?return=/tables");
    await page.getByRole("button",{name:"我的应用",exact:true}).last().click();
    const code=await page.getByLabel("我的轻应用接收码").inputValue();
    assert.match(code,/^[a-f0-9]{24}$/);
    return {page,code};
  };
  const local=await login("local-sales",false), synced=await login("synced-sales",true);
  try {
    for(const [sender,receiver] of [[local,synced],[synced,local]]){
      const p=sender.page;
      const {conv,quote}=await p.evaluate(async()=>{
        const {api,API,newID}=await import("/web/lib/api.ts");
        const c=await API.createConversation(newID()), id=newID();
        await API.send(c.id,{id,role:"user",text:"演示个人问题",createdAt:Date.now(),toolCalls:[],isError:false,isNote:false});
        const table=await api("POST","/tables",{name:"私人目录",columns:[{name:"名称"},{name:"目录价",type:"number"}]});
        const {rows}=await api("POST","/tables/"+table.id+"/rows",{rows:[{名称:"私人型号",目录价:500}]});
        const {seq}=await api("GET","/light-apps/sources");
        const binding={id:table.id,view:table.views[0].id,seq,rows:[]};
        const quote=await api("POST","/light-apps",{definition:{name:"私人报价"+table.id,scenario:"quote",output:"pdf",
          inputs:[{label:"客户资料",kind:"multiline",value:"私人客户"}],instructions:"按目录报价"},bindings:[binding]});
        const r=await api("POST","/light-apps/runs",{run:newID(),id:quote.id,version:1,values:["客户"],trial:false,
          lines:[{product:rows[0].id,quantity:"2",percent:"90"}]});
        if(!r.text.includes("900.00"))throw Error("wrong quote");
        return {conv:c.id,quote};
      });
      const modal=p.getByRole("dialog");
      const button=(name,scope=modal)=>scope.getByRole("button",{name,exact:true}).last();
      await p.goto(base+"/tables/"+quote.bindings[0].id);
      await p.getByText("私人型号",{exact:true}).waitFor();
      await p.locator(".dt-toolbar button[aria-label=更多]:visible").last().click();
      await p.getByText("做成小应用",{exact:true}).click();
      await modal.locator("textarea").last().fill("提炼产品摘要");
      await button("生成预览").click();
      await button("保存应用").click();
      await button("填写并运行").waitFor();
      await p.goto(base+"/c/"+conv);
      await button("做成小应用",p).click();
      await button("生成预览").click();
      await button("保存应用").click();
      await button("填写并运行").click();
      await modal.getByLabel("材料",{exact:true}).fill("工作材料");
      await button("运行").click();
      await modal.getByText("演示助理已经收到问题",{exact:true}).waitFor();
      await p.goto(base+"/tables");
      await button("我的应用",p).click();
      await modal.getByText(quote.definition.name,{exact:true}).click();
      await button("分享给同事").click();
      await modal.getByLabel("同事的轻应用接收码").fill(receiver.code);
      await button("预览分享内容").click();
      await modal.getByLabel(/我已核对副本内容/).check();
      const publishing=p.waitForRequest(req=>req.url()===base+"/api/links" && req.method()==="POST");
      await button("创建链接").click();
      const published=(await publishing).postDataJSON();
      const url=await modal.getByLabel("分享地址").inputValue(),key=new URL(url).hash.slice(1);
      const post=(page,path,data)=>page.request.post(base+"/api"+path,{headers:{"x-ardelva":"1"},data});
      for(const patch of [{public:true},{org:"o-other"},{reviewed:false},{recipient:sender.code},{mode:"live"},{files:["x"]}]){
        assert.equal((await post(p,"/links",{...published,...patch})).status(),403);
      }
      assert.equal((await post(p,"/link/read",{key})).status(),401);
      assert.equal((await post(p,"/links/read",{key})).status(),404);
      const view=await (await post(receiver.page,"/links/read",{key})).json();
      assert.ok(view.content?.app);
      assert.doesNotMatch(JSON.stringify(view),/私人客户|私人型号|私人目录/);
      assert.equal((await post(p,root+"/create",{kind:"note",title:"denied"})).status(),403);
      await receiver.page.goto(url);
      await receiver.page.getByText("保存为我的副本",{exact:true}).waitFor();
      await receiver.page.evaluate(async({key,version,quote})=>{
        const {api}=await import("/web/lib/api.ts");
        const t=await api("POST","/tables",{name:"自己的产品",columns:[{name:"名称"},{name:"目录价",type:"number"}]});
        const {rows}=await api("POST","/tables/"+t.id+"/rows",{rows:[{名称:"自有产品",目录价:25}]});
        const {seq}=await api("GET","/light-apps/sources");
        const receive=bindings=>api("POST","/light-apps/import",{key,version,reviewed:true,appVersion:1,bindings});
        if(await receive(quote.bindings).then(()=>true,()=>false))throw Error("owner binding accepted");
        const result=await receive([{id:t.id,view:t.views[0].id,seq,rows:[]}]);
        if(!result.id)throw Error("missing copy");
        const run=await api("POST","/light-apps/runs",{run:crypto.randomUUID(),id:result.id,version:1,trial:false,values:["收件人"],
          lines:[{product:rows[0].id,quantity:"1",percent:"100"}]});
        if(!run.text.includes("25.00"))throw Error("recipient table not used");
      },{key,version:view.version,quote});
      const links=await (await p.request.get(base+"/api/links")).json();
      const share=links.links.find(l=>l.source===quote.id);
      assert.equal(share.org,null);
      assert.equal(share.public,false);
      assert.equal((await p.request.delete(base+"/api/links/"+share.id,{headers:{"x-ardelva":"1"}})).status(),200);
      assert.equal((await post(receiver.page,"/links/read",{key})).status(),404);
    }
    console.log("SSO local and synced personal apps, directed copies, rebinding and revocation passed");
  } finally {await local.page.close();await synced.page.close();}
}
