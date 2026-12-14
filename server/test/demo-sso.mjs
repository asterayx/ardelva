import assert from "node:assert/strict";
import {launchBrowser} from "./embed/host.mjs";

// Runs under auth-e2e's local signed OIDC issuer. The test subject is deliberately
// aliased to the owner in non-demo deployments.
export async function testDemo(base,token) {
  const owner=async(path,body)=>{
    const r=await fetch(base+"/api"+path,{method:body?"POST":"GET",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body)});
    assert.equal(r.status,200,path+" "+r.status);
    return r.json();
  };
  assert.equal((await owner("/me")).personalStorage,"sync");
  const {org}=await owner("/orgs",{name:"云杉科技"});
  const o="/o/"+org.id;
  await owner(o+"/initialize",{about:"演示企业",groups:["市场","交付"],services:[],docs:[]});
  const rooms=(await owner(o+"/spaces")).spaces;
  const common=rooms.find(s=>s.category==="common");
  const root=o+"/spaces/"+common.id;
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
    const url=path=>base+"/api"+path;
    const api=async(path,method="GET",data)=>{
      return p.request.fetch(url(path),{method,data,headers:{"x-ardelva":"1","x-demo-read":"0","x-user-id":"tester","x-space-ai":"1"}});
    };
    assert.equal((await api("/demo","POST",{})).status(),404);
    assert.equal((await api(o)).status(),401);
    await p.goto(base);
    await button("使用 SSO 登录").click();
    await p.waitForURL(base+"/notes");
    await p.locator(".notes-home").waitFor();
    await shot("sso-personal-mobile");
    const picker=p.locator(".notes-home").getByRole("combobox",{name:"选择知识库"});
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
    await p.goto(base+"/org/"+org.id);
    await p.locator(".demo-bar").getByText("只读管理员").waitFor();
    await p.getByText("组织运行概览").waitFor();
    await shot("sso-center");
    assert.equal(await button("更新额度").count(),0);
    assert.equal(await button("重建知识索引").count(),0);
    const me=await (await api("/me")).json();
    assert.match(me.userId,/^visit-/);
    assert.equal(me.demoOrg,org.id);
    assert.equal(me.personalStorage,"local");
    assert.equal((await (await api(o)).json()).role,"admin");
    for(const room of rooms){
      const s=await (await api(o+"/spaces/"+room.id)).json();
      assert.equal(s.role,"reader");
      assert.equal(s.manager,false);
    }
    for(const [path,method] of [[o,"PATCH"],[o+"/config","GET"],[o+"/audit","GET"],[o+"/invite-links","GET"],
      [o+"/members/tester","DELETE"],[o+"/dashboard","PUT"],[o+"/reindex","POST"],[o+"/spaces/directory","POST"],
      [root+"/create","POST"],[root+"/cell/"+dept.id,"POST"],[root+"/review/"+dept.id,"POST"],
      ["/notes/file","PUT"],["/tables","POST"],["/personal/tables","POST"],["/o/o-other/spaces","GET"],
      ["/ws","GET"],["/orgs","POST"],["/config","GET"],["/sessions","GET"],["/conversations","POST"]]){
      assert.equal((await api(path,method,method==="GET"?undefined:{})).status(),403,path);
    }
    await p.locator(".demo-bar a[href='/members']").click();
    await p.locator(".demo-member").first().waitFor();
    await p.locator(".demo-bar a[href='/usage']").click();
    await p.locator(".section .list").first().waitFor();
    await p.locator(".demo-bar a[href^='/spaces']").click();
    await button(common.name+" · 空间概览").click();
    await p.locator(".ent-home").first().waitFor();
    await shot("sso-room");
    assert.equal(await button("通知").count(),0);
    assert.equal(await button("问助理").count(),0);
    await button("成员").click();
    await p.getByText("访问权限",{exact:true}).waitFor();
    assert.equal(await button("新建内容").count(),0);
    await p.setViewportSize({width:1366,height:840});
    await p.goto(base+"/spaces?org="+org.id+"&space="+common.id+"&item="+dept.id);
    await p.locator(".network-grid tbody tr").first().waitFor();
    await shot("sso-table");
    assert.equal(await p.locator(".roster-edit").count(),0);
    assert.equal(await button("新增部门").count(),0);
    assert.deepEqual(await owner(o+"/members"),before);
    assert.deepEqual(failures,[]);
    await p.locator(".sidebar").getByRole("button",{name:"退出登录",exact:true}).click();
    await button("使用 SSO 登录").waitFor();
    assert.equal((await api(o)).status(),401);
    await button("使用 SSO 登录").click();
    await p.waitForURL(base+"/notes");
    await p.locator(".notes-home").waitFor();
    assert.equal((await (await api("/me")).json()).userId,me.userId);
    assert.equal(await p.evaluate(async id=>{
      const {NotesAPI}=await import("/web/lib/notes.ts");
      const note=await NotesAPI.read(id);
      await NotesAPI.remove({id});
      return note.content;
    },personal.note.id),"# 界面保存的私人内容");
    console.log("Demo SSO, local personal CRUD/persistence, viewer isolation, dashboard, members, spaces, table and logout passed");
  }catch(e){
    console.error(failures,(await p.locator("body").innerText()).slice(0,500));
    throw e;
  }finally{await b.close()}
}
