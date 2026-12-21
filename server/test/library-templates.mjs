import assert from "node:assert/strict";
import { startDevServer, launchBrowser } from "./embed/host.mjs";
const dev = await startDevServer(
  18976,
  "boss",
  { member: "member" },
  "ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=local\n",
);
const browser = await launchBrowser();
const page = await browser.newPage({ locale: "zh-CN" });
const leaks = [];
page.on("request", (req) => {
  if (/\/api\/(notes|tables)(?:\/|\?|$)/.test(req.url()) || req.postData()?.includes("private-only"))
    leaks.push(new URL(req.url()).pathname);
});
page.on("pageerror", (e) => console.log("Page error", e.message.slice(0, 140)));
const signIn = async (token) => {
  await page.goto(dev.base + "/settings#org");
  await page.getByPlaceholder("访问令牌").fill(token);
  await page.getByRole("button", { name: "进入", exact: true }).click();
  await page
    .getByText("用链接加入", { exact: false })
    .first()
    .waitFor({ timeout: 2000 })
    .catch(() => {});
  await page.evaluate(async () => {
    window.vault = (await import("/web/lib/api.ts")).auth;
  });
  await page.waitForFunction(() => window.vault.localLibrary);
};
try {
  const { org } = await dev.api("POST", "/orgs", { name: "示例机构" });
  const { spaces } = await dev.api("GET", "/o/" + org.id + "/spaces");
  const dest = "/o/" + org.id + "/spaces/" + spaces[0].id;

  const root = "/o/" + org.id + "/spaces";
  const templates = await dev.api("GET", root + "/templates");
  assert.equal(templates.length, 10);
  const weekly = templates.find((x) => x.title === "模板/工作周报");
  assert.ok(weekly);
  await signIn(dev.token);
  await page.goto(dev.base + "/notes");
  const side = page.locator(".sidebar");
  const button = (name) => page.getByRole("button", { name, exact: true }).first();
  await side.getByPlaceholder("按名字筛选").fill("周报");
  const choose = side.getByRole("combobox",{name:"选择知识库"});
  await choose.selectOption(org.id);
  await side.locator(".library-matches").getByText("模板/工作周报.md").waitFor();
  await choose.selectOption("");
  assert.equal(await side.getByText("模板/工作周报.md").count(),0);
  await choose.selectOption(org.id);
  await side.getByPlaceholder("按名字筛选").fill("");
  await side.getByText("全员空间", { exact: true }).click();
  await side.getByText("README.md", { exact: true }).waitFor();
  assert.equal(await side.locator(".ent-tree").getByText("模板", {exact:true}).count(),0);
  assert.equal(await side.locator(".kb-shortcuts").count(),1);
  await side.locator(".library-root .kb-shortcut").first().click();
  await page.locator(".room-tree").getByText("工作周报",{exact:true}).waitFor();
  await side.locator(".library-root .kb-shortcut").last().click();
  await page.getByRole("heading",{name:"企业技能"}).waitFor();
  await side.getByText("README.md", { exact: true }).click();
  await page.locator(".notes.has-note .cm-content[contenteditable=false]").waitFor();
  await page.goto(dev.base + "/notes");
  await page.locator(".notes .topbar").getByRole("button", { name: "新建页面", exact: true }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByRole("radio", { name: "会议", exact: true }).waitFor();
  await dlg.getByLabel("组织模板").selectOption({ label: "工作周报" });
  await dlg.getByPlaceholder("标题").fill("私有周报");
  await dlg.getByRole("button", { name: "新建", exact: true }).click();
  await page.locator(".notes.has-note .cm-content").filter({ hasText: "本周成果" }).waitFor();
  assert.equal(await page.getByText("知识创作",{exact:true}).count(),0);
  await page.goto(dev.base+"/notes");
  await page.locator(".notes .topbar").getByRole("button",{name:"新建页面",exact:true}).click();
  await dlg.getByRole("radio",{name:"分章长文",exact:true}).click();
  await dlg.getByPlaceholder("标题").fill("春季调研");
  await dlg.getByRole("button",{name:"新建",exact:true}).click();
  const writer=page.locator(".notes.has-note .agent-panel .writing-assistant");
  await writer.getByLabel("章节数").waitFor({timeout:12000});
  await page.route("**/api/ask",async route=>{
    const q=route.request().postDataJSON().prompt;
    const text=q.startsWith("为主题规划")?'["概览","方案"]':"实践".repeat(120);
    await new Promise(r=>setTimeout(r,300));
    return route.fulfill({contentType:"application/x-ndjson",body:JSON.stringify({done:true,text})+"\n"});
  });
  await writer.getByLabel("写作内容").fill("调研方法");
  // 写作助理按文档身份找回：改名后回来，填的内容还在；删掉后在同一路径新建，不会拿到旧的（PR #173 R6）
  {
    const nav=path=>page.evaluate(p=>{history.pushState(null,"",p);dispatchEvent(new PopStateEvent("popstate"));},path);
    const notesAPI=(fn,...a)=>page.evaluate(async([fn,a])=>{const {NotesAPI}=await import("/web/lib/notes.ts");return NotesAPI[fn](...a);},[fn,a]);
    const id=new URL(page.url()).pathname.split("/").pop();
    await nav("/chat");
    await page.locator(".composer textarea").first().waitFor();
    await notesAPI("move",{id},"调研/春季调研（改名）.md");
    await nav("/notes/"+id);
    assert.equal(await writer.getByLabel("写作内容").inputValue({timeout:12000}),"调研方法");
    const {note:moved,content}=await notesAPI("read",id);
    await nav("/chat");
    await page.locator(".composer textarea").first().waitFor();
    await notesAPI("remove",{id},moved.rev);
    const {note:fresh}=await notesAPI("save",{path:moved.path,baseRev:0,content});
    assert.notEqual(fresh.id,id);
    await nav("/notes/"+fresh.id);
    await writer.getByLabel("章节数").waitFor({timeout:12000});
    assert.notEqual(await writer.getByLabel("写作内容").inputValue(),"调研方法");
    await writer.getByLabel("写作内容").fill("调研方法");
    console.log("Writing assistant follows the note id across rename and delete");
  }
  await writer.getByLabel("章节数").fill("2");
  await writer.getByLabel("每节最少汉字").fill("200");
  await writer.getByRole("button",{name:"开始写作"}).click();
  // 进行中切到对话再回来：流程接着跑，进度和结果还在（#167）
  const writingNote=new URL(page.url()).pathname;
  const go=path=>page.evaluate(p=>{history.pushState(null,"",p);dispatchEvent(new PopStateEvent("popstate"));},path);
  await go("/chat");
  await page.locator(".composer textarea").first().waitFor();
  assert.equal(await writer.count(),0);
  await go(writingNote);
  await writer.getByRole("button",{name:"追加到当前文档"}).click({timeout:8000});
  await writer.getByText("已写入当前文档").waitFor({timeout:8000});
  await page.reload();
  await page.locator(".notes.has-note .cm-content").filter({hasText:"实践实践"}).waitFor({timeout:8000});
  await writer.getByRole("button",{name:"切换到文档问答"}).click();
  await page.locator(".agent-panel .composer").first().waitFor();
  console.log("Personal defaults and authorized organization template OK");
  await page.goto(dev.base + "/spaces?org=" + org.id + "&space=" + spaces[0].id);
  await button("新建内容").click();
  await dlg.getByLabel("标题").fill("组织周会");
  await dlg.getByLabel("模板", { exact: true }).selectOption({ label: "会议" });
  await dlg.getByRole("button", { name: "应用模板" }).click();
  await dlg.locator(".cm-content").filter({ hasText: "组织周会" }).waitFor();
  await dlg.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".notes.has-note .cm-content").filter({ hasText: "组织周会" }).waitFor();
  await page.goto(dev.base+"/spaces?org="+org.id+"&space="+spaces[0].id);
  await button("新建内容").click();
  await dlg.getByLabel("标题").fill("组织讨论");
  await dlg.getByLabel("模板",{exact:true}).selectOption({label:"讨论纪要"});
  await dlg.getByRole("button",{name:"应用模板"}).click();
  await dlg.locator(".cm-content").filter({hasText:"组织讨论"}).waitFor();
  await dlg.getByRole("button",{name:"保存",exact:true}).click();
  await writer.getByLabel("写作内容").waitFor({timeout:12000});
  await page.setViewportSize({width:390,height:844});
  assert.ok(await writer.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.route("**/synthesize/*",async route=>{
    const {mode}=route.request().postDataJSON();
    assert.equal(mode,"writing");
    await route.fulfill({json:{answer:"周五开放，仍待审批"}});
  });
  for(const text of ["周四开放","改到周五"]){
    await writer.getByLabel("写作内容").fill(text);
    await writer.getByRole("button",{name:"发送",exact:true}).click();
    await writer.getByText(text,{exact:true}).waitFor({timeout:8000});
  }
  await writer.getByRole("button",{name:"生成并复核纪要"}).click();
  await writer.getByRole("button",{name:"追加到当前文档"}).click({timeout:8000});
  await writer.getByText("已写入当前文档").waitFor({timeout:8000});
  await page.reload();
  await page.locator(".notes.has-note .cm-content").filter({hasText:"周五开放"}).waitFor({timeout:8000});
  await page.setViewportSize({width:1280,height:800});
  await dev.api("POST",dest+"/create",{kind:"note",title:"资料/培训/指南"});
  await dev.api("POST",dest+"/create",{kind:"table",title:"资料/预算",fields:["内容"]});
  await dev.api("POST",dest+"/create",{kind:"note",title:"资料库/保留"});
  await page.goto(dev.base + "/spaces?org=" + org.id + "&space=" + spaces[0].id);
  await page.locator(".space-welcome").waitFor();
  await page.locator(".room-tabs").getByText("目录",{exact:true}).click();
  const tree=page.locator(".team .room-tree");
  await tree.getByText("资料",{exact:true}).click();
  await tree.getByText("培训",{exact:true}).click();
  await page.reload();
  await tree.getByText("指南.md",{exact:true}).waitFor();
  await side.getByText("指南.md",{exact:true}).waitFor();
  await tree.getByRole("button",{name:"删除文件夹「资料」",exact:true}).click();
  await dlg.getByText(/共 2 项，含 1 张表格/).waitFor();
  await dlg.getByRole("button",{name:"移入回收站"}).click();
  await tree.getByText("资料",{exact:true}).waitFor({state:"detached"});
  await tree.getByText("资料库",{exact:true}).waitFor();
  await button("回收站").click();
  await page.locator(".team-row").filter({hasText:"资料/预算"}).waitFor();
  await page.locator(".team-row").filter({hasText:"资料/培训/指南"}).waitFor();
  assert.deepEqual(leaks, []);
  console.log("Template applied to organization note, no device API traffic");
} catch (e) {
  console.error((await page.locator("body").innerText()).slice(-550));
  throw e;
} finally {
  await browser.close();
  dev.stop();
}
