import assert from "node:assert/strict";
import {startDevServer,launchBrowser} from "./embed/host.mjs";

const dev=await startDevServer(19296,"attachment-owner");
let browser;
try {
  const {org}=await dev.api("POST","/orgs",{name:"附件验证"});
  const {id:space}=await dev.api("POST",`/o/${org.id}/spaces`,{name:"研发"});
  const base=`/o/${org.id}/spaces/${space}`;
  const {id}=await dev.api("POST",base+"/create",{kind:"note",title:"项目/品牌规范",text:"# 品牌规范\n\n正文"});
  browser=await launchBrowser();
  const p=await browser.newPage({locale:"zh-CN",viewport:{width:1280,height:900}});
  p.setDefaultTimeout(15000);
  p.on("pageerror",e=>console.error(e.message));
  await p.goto(dev.base+`/spaces?org=${org.id}&space=${space}&item=${id}`);
  await p.getByPlaceholder("访问令牌").fill(dev.token);
  await p.getByRole("button",{name:"进入",exact:true}).click();
  const footer=p.locator(".document-attachments");
  await footer.waitFor();
  const sidebar=p.locator(".sidebar .library-nav");
  await sidebar.getByLabel("选择知识库").selectOption(org.id);
  const folder=sidebar.locator('button.tree-row[title="项目"]');
  await folder.waitFor();
  if (await folder.getAttribute("aria-expanded")==="false") await folder.click();
  // Chromium's external file drag, including the interval before autosave.
  const cdp=await p.context().newCDPSession(p);
  const rect=await p.locator(".note-editor .cm-content").boundingBox();
  const data={items:[],files:[new URL("../package.json",import.meta.url).pathname],dragOperationsMask:1};
  const saved=p.waitForResponse(r=>r.url().endsWith("/save/"+id)&&r.ok());
  await sidebar.evaluate(root=>{
    window.standalone=false;
    new MutationObserver(()=>{
      if ([...root.querySelectorAll(".tree-row")].some(row=>!row.closest(".document-files") && row.innerText.includes("package.json"))) window.standalone=true;
    }).observe(root,{childList:true,subtree:true});
  });
  for(const type of ["dragEnter","dragOver","drop"]) await cdp.send("Input.dispatchDragEvent",{type,data,x:rect.x+20,y:rect.y+rect.height-10});
  await saved;
  await sidebar.locator(".attachment-toggle").first().click();
  await sidebar.locator(".document-files").getByText("package.json").waitFor();
  assert.equal(await p.evaluate(()=>window.standalone),false,"Standalone file flashed in navigation");
  await footer.getByText("package.json").waitFor();
  const read=async()=>(await dev.api("GET",base+"/detail/"+id)).text;
  assert.equal((await read()).split("[[项目/package.json]]").length,2);
  // Some drag sources omit the MIME type. A drop on the editor wrapper
  // must still embed images and attach other files in their original order.
  await p.locator(".note-editor").evaluate(el=>{
    const dataTransfer=new DataTransfer();
    dataTransfer.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg" width="30" height="10"/>'],"brand.svg"));
    dataTransfer.items.add(new File(["plain text"],"extra.txt"));
    const rect=el.getBoundingClientRect();
    el.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer,clientX:rect.left+20,clientY:rect.bottom-5}));
  });
  await footer.getByText("extra.txt").waitFor();
  assert.ok((await read()).includes("![[项目/brand.svg]]\n[[项目/extra.txt]]"));
  await p.reload();
  await footer.getByText("brand.svg").waitFor();
  await p.locator('.cm-image img[src^="data:image/svg+xml"]').evaluate(img=>img.decode());
  console.log("PASS external drop, navigation before autosave, image fallback, multiple attachments and reload");
} finally {await browser?.close();dev.stop()}
