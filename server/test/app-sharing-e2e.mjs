import assert from "node:assert/strict";
import { startDevServer, launchBrowser } from "./embed/host.mjs";
const {api,base,stop}=await startDevServer(18779,"owner-token",{"reader-token":"reader","other-token":"outsider"});
let browser,page;
async function request(path,body,token="reader-token",expected=200) {
  const response=await fetch(base+"/api"+path,{method:body?"POST":"GET",headers:{
    ...(token?{authorization:"Bearer "+token}:{}),"content-type":"application/json",
  },body:body?JSON.stringify(body):undefined});
  const data=await response.json();
  assert.equal(response.status,expected,path+" "+JSON.stringify(data).slice(0,120));
  return data;
}
async function products(token,name,price) {
  const t=await request("/tables",{name,columns:[{name:"名称",type:"text"},{name:"目录价",type:"number"}]},token);
  const rows=(await request("/tables/"+t.id+"/rows",{rows:[{名称:name+"货品",目录价:price}]},token)).rows;
  const {seq}=await request("/light-apps/sources",null,token);
  return {id:t.id,name,view:t.views[0].id,seq,rows:[],product:rows[0].id};
}
async function login(token) {
  const p=await browser.newPage({locale:"zh-CN"});
  p.setDefaultTimeout(16000);
  p.on("pageerror",e=>console.log(e.message));
  await p.goto(base+"/tables");
  await p.getByPlaceholder("访问令牌").fill(token);
  await p.getByRole("button",{name:"进入",exact:true}).click();
  await p.getByRole("button",{name:"我的应用",exact:true}).last().waitFor();
  return p;
}
try {
  const {org}=await api("POST","/orgs",{name:"报价团队"});
  const prefix="/o/"+org.id;
  const {code}=await api("POST",prefix+"/invite-links",{role:"member",days:1,maxUses:2});
  await request("/orgs/join",{code});
  const a=await products("owner-token","私有目录",1000), b=await products("reader-token","同事目录",25);
  const def={name:"销售报价",scenario:"quote",inputs:[{label:"客户信息",kind:"multiline",value:"private@example.org"}],
    instructions:"读取私有目录，按成交比例报价",output:"pdf"};
  const original=await api("POST","/light-apps",{definition:def,bindings:[a]});
  const run=await api("POST","/light-apps/runs",{id:original.id,version:1,trial:false,run:crypto.randomUUID(),
    values:["机密客户"],lines:[{product:a.product,quantity:"1",percent:"100"}]});
  const target={kind:"app",source:original.id,appVersion:1};
  const {revision}=await api("POST","/links/preview",target);
  const publish={...target,org:org.id,mode:"fixed",public:false,reviewed:true,revision};
  for(const patch of [{public:true},{reviewed:false},{mode:"publish"},{mode:"live"},{files:["x"]},{org:"other"}])
    await request("/links",{...publish,...patch},"owner-token",403);
  await request("/links/preview",target,"reader-token",404);
  console.log("Owner check, fixed snapshots and audience restrictions passed");
  browser=await launchBrowser();
  page=await login("owner-token");
  const dialog=()=>page.getByRole("dialog");
  const click=(name,scope=dialog())=>scope.getByRole("button",{name,exact:true}).click();
  await page.getByRole("button",{name:"我的应用",exact:true}).last().click();
  await dialog().getByText("销售报价",{exact:true}).click();
  await click("分享给同事");
  await click("预览分享内容");
  assert.ok(await dialog().getByRole("button",{name:"创建链接"}).isDisabled());
  await dialog().getByLabel(/我已核对副本内容/).check();
  await click("创建链接");
  const url=await dialog().getByLabel("分享地址").inputValue();
  const key=new URL(url).hash.slice(1);
  const {links}=await api("GET","/links");
  assert.equal(links.length,1);
  await request("/link/read",{key,viewer:"reader"},null,401);
  await request("/links/read",{key,viewer:"reader"},"other-token",404);
  const view=await request("/links/read",{key});
  assert.deepEqual(view.files,[]);
  for(const value of [a.id,a.product,a.view,a.name,original.id,run.run,run.conv,"机密客户","private@example.org","私有目录货品"])
    assert.ok(!JSON.stringify(view).includes(value),value);
  assert.equal(view.content.app.definition.inputs[0].value,"");
  assert.deepEqual(await request("/light-apps/runs?run="+run.run),{item:null});
  const payload={key,appVersion:1,version:1,reviewed:true,bindings:[b]};
  await request("/light-apps/import",{...payload,viewer:"reader"},"other-token",404);
  await request("/light-apps/import",{...payload,bindings:[a]},"reader-token",409);
  await request("/light-apps/import",{...payload,bindings:[]},"reader-token",400);
  await request("/light-apps/import",{...payload,reviewed:false},"reader-token",400);
  await request("/light-apps/import",{...payload,appVersion:2},"reader-token",409);
  await request("/links/continue",{key,version:1},"reader-token",400);
  await api("POST","/light-apps",{...original,definition:{...def,name:"改版报价"}});
  await request("/links",publish,"owner-token",409);
  assert.equal((await request("/links/read",{key})).content.title,"销售报价");
  console.log("Sanitization, isolation, stale publication and immutable version passed");
  page=await login("reader-token");
  await page.goto(base+"/l/#"+key);
  const select=page.getByRole("combobox",{name:/资料 1/});
  await select.selectOption({value:JSON.stringify([b.id,b.view])});
  await page.getByRole("combobox",{name:"名称列"}).selectOption({label:"名称"});
  await page.getByRole("combobox",{name:"价格列"}).selectOption({label:"目录价"});
  await page.getByLabel(/我已核对执行说明/).check();
  await click("确认接收副本",page);
  await page.getByRole("link",{name:"打开我的副本"}).click();
  await click("填写并运行");
  assert.equal(await dialog().getByLabel("客户信息").inputValue(),"");
  await dialog().getByLabel("客户信息").fill("乙方客户");
  await dialog().getByLabel("产品 1").selectOption({index:1});
  await click("运行");
  await dialog().getByText(/合计 CNY 25.00/).waitFor();
  const copies=(await request("/light-apps")).items;
  assert.equal(copies.length,1);
  assert.equal(copies[0].bindings[0].id,b.id);
  assert.notEqual(copies[0].id,original.id);
  assert.equal((await request("/light-apps/import",payload)).existing,true);
  assert.equal((await request("/light-apps")).items.length,1);
  assert.equal((await api("GET","/light-apps")).items.length,1);
  console.log("Recipient UI and run used recipient catalog. Repeated imports did not duplicate.");
  const weekly=await api("POST","/light-apps",{definition:{name:"周报模板",scenario:"weekly",inputs:[
    {label:"日期",kind:"date",value:"2026-01-02"},{label:"进展",kind:"multiline",value:"内部材料"}],
    output:"document",instructions:"按栏目汇总"},bindings:[]});
  const w={kind:"app",source:weekly.id,appVersion:1};
  const pw=await api("POST","/links",{...publish,...w,password:"test-only-pass",revision:(await api("POST","/links/preview",w)).revision});
  const wk=new URL(pw.url).hash.slice(1);
  const receiveWeekly={...payload,key:wk,bindings:[]};
  await request("/light-apps/import",receiveWeekly,"reader-token",423);
  const unlocked=await request("/links/read",{key:wk,password:"test-only-pass"});
  assert.ok(unlocked.ticket);
  assert.doesNotMatch(JSON.stringify(unlocked),/内部材料|2026-01-02/);
  await request("/light-apps/import",{...receiveWeekly,ticket:unlocked.ticket},"other-token",404);
  await request("/light-apps/import",{...receiveWeekly,ticket:unlocked.ticket,definition:def});
  assert.equal((await request("/light-apps")).items[0].definition.scenario,"weekly");
  await api("POST","/links/"+pw.link.id+"/policy",{expires:0,password:"changed-password",policyRev:pw.link.policyRev});
  await request("/light-apps/import",{...receiveWeekly,ticket:unlocked.ticket},"reader-token",423);
  console.log("Password, policy changes and no-table import verified");
  const v2={...target,appVersion:2};
  const second=await api("POST","/links",{...publish,...v2,revision:(await api("POST","/links/preview",v2)).revision});
  const key2=new URL(second.url).hash.slice(1);
  await request("/links/read",{key:key2});
  await api("DELETE","/links/"+links[0].id);
  await request("/light-apps/import",payload,"reader-token",404);
  await api("DELETE",prefix+"/members/reader");
  await request("/light-apps/import",{...payload,key:key2,appVersion:2},"reader-token",404);
  const after=await request("/light-apps/runs",{id:copies[0].id,version:1,trial:true,run:crypto.randomUUID(),
    values:["客户B"],lines:[{product:b.product,quantity:"2",percent:"100"}]});
  assert.match(after.text,/50.00/);
  console.log("Revocation and membership changes blocked access, independent copy still works");
} catch(e) {
  if(page)console.log((await page.locator("body").innerText()).slice(-650));
  throw e;
} finally {await browser?.close();stop();}
