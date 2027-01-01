import assert from "node:assert/strict";
import {startDevServer,launchBrowser,waitUntil} from "./embed/host.mjs";

const dev=await startDevServer(18896,"attachment-owner");
let browser;
try {
  const {org}=await dev.api("POST","/orgs",{name:"附件验证"});
  const {id:space}=await dev.api("POST",`/o/${org.id}/spaces`,{name:"研发"});
  const base=`/o/${org.id}/spaces/${space}`;
  const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 120" width="800" height="120"><rect width="800" height="120" fill="#147d80"/></svg>';
  await dev.api("POST",base+"/create",{kind:"file",title:"legacy.png",bytes:png});
  await dev.api("POST",base+"/create",{kind:"file",title:"logo.svg",bytes:btoa(svg)});
  await dev.api("POST",base+"/create",{kind:"note",title:"项目/指南/素材/图标",text:"![[logo.svg]]"});
  const {id}=await dev.api("POST",base+"/create",{kind:"note",title:"项目/品牌规范",text:"# 品牌规范\n\n![[legacy.png]]"});
  for (const title of ["10/示例","2/示例","1/示例","README.md","1","2","10"]) {
    await dev.api("POST",base+"/create",{kind:"note",title:"项目/"+title,text:"测试"});
  }
  browser=await launchBrowser();
  const p=await browser.newPage({locale:"zh-CN",viewport:{width:1280,height:900}});
  p.setDefaultTimeout(15000);
  p.on("pageerror",e=>console.error(e.message));
  await p.goto(dev.base+`/spaces?org=${org.id}&space=${space}&item=${id}`);
  await p.getByPlaceholder("访问令牌").fill(dev.token);
  await p.getByRole("button",{name:"进入",exact:true}).click();
  const footer=p.locator(".document-attachments");
  await footer.getByText("legacy.png").waitFor();
  const sidebar=p.locator(".sidebar .library-nav");
  await sidebar.getByLabel("选择知识库").selectOption(org.id);
  const folder=sidebar.locator('button.tree-row[title="项目"]');
  await folder.waitFor();
  if (await folder.getAttribute("aria-expanded")==="false") await folder.click();
  const order=()=>folder.locator("..").locator(".library-children .tree-row .name").allTextContents();
  const expected=["README.md","1","2","10","指南","1.md","2.md","10.md","品牌规范.md"];
  assert.deepEqual(await order(),expected);
  const toggle=sidebar.locator(".attachment-toggle").first();
  await toggle.waitFor();
  assert.equal(await sidebar.getByText("legacy.png").count(),0);
  await toggle.click();
  await sidebar.locator(".document-files").getByText("legacy.png").waitFor();
  const input=p.waitForEvent("filechooser");
  await footer.getByText("添加附件").click();
  await (await input).setFiles({name:"logo.txt",mimeType:"text/plain",buffer:Buffer.from("brand asset")});
  await footer.getByText("logo.txt").waitFor();
  await sidebar.locator(".document-files").getByText("logo.txt").waitFor();
  const detail=()=>dev.api("GET",base+"/detail/"+id);
  assert.equal((await detail()).text,"# 品牌规范\n\n![[legacy.png]]\n[[项目/logo.txt]]\n");
  const download=p.waitForEvent("download");
  await footer.getByRole("button",{name:"下载 项目/logo.txt"}).click();
  assert.equal((await download).suggestedFilename(),"logo.txt");
  await footer.getByRole("button",{name:"删除 项目/logo.txt"}).click();
  await p.getByRole("button",{name:"删除",exact:true}).last().click();
  await footer.getByText("logo.txt").waitFor({state:"detached"});
  await waitUntil(p, async ({base,token})=>{
    const res=await fetch("/api"+base+"?page=1",{headers:{authorization:"Bearer "+token}});
    return (await res.json()).items.some(i=>i.title==="项目/logo.txt"&&i.deleted);
  },{base,token:dev.token});
  await sidebar.getByText("logo.txt").waitFor({state:"detached"});
  const text=(await detail()).text;
  assert.doesNotMatch(text,/logo.txt/);
  assert.match(text,/legacy.png/);
  await toggle.click();
  assert.deepEqual(await order(),expected,"Editing the document must not move it");
  await toggle.click();
  const left = locator => locator.evaluate(el=>el.getBoundingClientRect().left);
  const names = ["项目","指南","素材","图标.md"];
  let previous;
  for (const name of names) {
    const label=sidebar.getByText(name,{exact:true});
    const x=await left(label);
    if (previous!==undefined) assert.equal(x-previous,14,name);
    if (name==="指南" || name==="素材") await label.click();
    previous=x;
  }
  await sidebar.getByText("图标.md",{exact:true}).click();
  await p.locator('.cm-image img[src^="data:image/svg+xml"]').evaluate(img=>img.decode());
  await footer.getByText("logo.svg").click();
  const image=p.locator(".attachment-canvas img");
  await image.evaluate(img=>img.decode());
  assert.equal(await image.evaluate(img=>img.naturalWidth),800);
  await p.getByRole("button",{name:"深色",exact:true}).click();
  assert.equal(await p.locator(".attachment-canvas").getAttribute("data-background"),"dark");
  for(const width of [1280,390]) {
    await p.setViewportSize({width,height:800});
    const box=await image.boundingBox();
    assert.ok(box.width>width*0.4 && box.x>=0 && box.x+box.width<=width);
  }
  await p.setViewportSize({width:1280,height:900});
  await sidebar.getByText("legacy.png").click();
  await p.locator('.attachment-canvas img[alt="legacy.png"]').evaluate(img=>img.decode());
  console.log("PASS document attachments and nested folder layout");
} finally {await browser?.close();dev.stop()}
