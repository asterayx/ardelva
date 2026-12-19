// Run with node --import tsx test/document-preview.mjs
import {webkit} from "playwright";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {launchBrowser,startDevServer} from "./embed/host.mjs";
import {makePDF} from "./fixtures.mjs";
import {makeFile} from "../src/export/index.ts";

const dev=await startDevServer(process.env.WEBKIT_PATH?19219:19218,"document-preview",{},"PERSONAL_STORAGE="+(process.env.PERSONAL_TEST_MODE||"server")+"\n");
let browser,p;
try {
  if(process.env.PERSONAL_TEST_MODE!=="local") await dev.api("POST","/notes/dir",{path:"Asterfusion"});
  browser=process.env.WEBKIT_PATH?await webkit.launch({executablePath:process.env.WEBKIT_PATH}):await launchBrowser();
  p=await browser.newPage({locale:"zh-CN",viewport:{width:1350,height:860}});
  p.setDefaultTimeout(20000);
  const errors=[];
  p.on("pageerror",e=>{errors.push(e.message);console.error(e.message)});
  await p.goto(dev.base+"/notes");
  await p.getByPlaceholder("访问令牌").fill(dev.token);
  const button=name=>p.getByRole("button",{name,exact:true});
  await button("进入").click();
  if(process.env.PERSONAL_TEST_MODE==="local"){
    await p.locator(".sidebar-main .nav-actions button").first().waitFor();
    await p.evaluate(async()=> (await import("/web/lib/notes.ts")).NotesAPI.mkdir("Asterfusion"));
  }
  const pages=["Asterfusion project","Asterfusion architecture"];
  const ppt=makeFile("pptx",{title:"Report",content:"",slides:pages.map(title=>({title,bullets:["Report"]}))});
  const files=[["Project.pdf","application/pdf",makePDF(pages)],["Report.pptx",ppt.mimeType,ppt.bytes]];
  // Optional Apache POI basic_test_ppt_file.ppt fixture.
  if(process.env.LEGACY_PPT) files.push(["Legacy.ppt","application/vnd.ms-powerpoint",readFileSync(process.env.LEGACY_PPT)]);
  for(const [name,mimeType,data] of files) {
    const legacy=name.endsWith(".ppt");
    const picker=p.waitForEvent("filechooser");
    await p.locator(".sidebar-main .nav-actions button").first().click();
    await p.getByText("导入文档…").click();
    await (await picker).setFiles({name,mimeType,buffer:Buffer.from(data)});
    await p.locator(".doc-notice").getByText("查看结果").click();
    const modal=p.locator(".modal");
    await modal.locator(".row-button").filter({hasText:name}).filter({hasText:legacy?"待整理":"Asterfusion"}).waitFor();
    await modal.locator(".row-button").filter({hasText:name}).click();
    const canvas=p.locator(".doc-stage canvas");
    const pptx=name.endsWith("pptx");
    if(pptx) await p.locator(".doc-stage").getByText(pages[0]).first().waitFor();
    else await canvas.waitFor();
    await p.locator(".doc-point").first().waitFor();
    if(!pptx) assert.ok(await canvas.evaluate(c=>c.width>100 && c.getContext("2d").getImageData(0,0,c.width,c.height).data.some((v,i,a)=>i%4===0 && v<150 && a[i+3]>128)));
    await p.locator(".doc-bar [aria-label=下一页]").click();
    if(pptx) await p.locator(".doc-stage").getByText(pages[1]).first().waitFor(); else await p.locator('.doc-stage canvas[aria-label="第 2 页"]').waitFor();
    await p.locator(".doc-bar [aria-label=搜索]").click();
    await p.getByPlaceholder("搜索文档").fill(legacy?"formatting":"architecture");
    await p.locator(".doc-search button").first().waitFor();
    if(process.env.DOC_SHOTS)await p.screenshot({path:process.env.DOC_SHOTS+name+".png"});
    await p.setViewportSize({width:390,height:844});
    await p.locator(".doc-bar [aria-label=搜索]").click();
    await p.locator(".doc-point").first().click();
    await p.locator(".doc-reader.expanded").waitFor();
    if(pptx) await p.locator(".doc-stage").getByText(pages[0]).first().waitFor();
    else await p.locator('.doc-stage canvas[aria-label="第 1 页"]').waitFor();
    await button("退出全屏").click();
    assert.ok(await p.locator(".doc-container").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    if(pptx) await p.locator(".doc-stage").getByText(pages[0]).first().waitFor();
    else await canvas.waitFor();
    if(process.env.DOC_SHOTS)await p.screenshot({path:process.env.DOC_SHOTS+"mobile"+name+".png"});
    await p.setViewportSize({width:844,height:390});
    await button("放大").click();
    await button("缩小").click();
    await p.setViewportSize({width:390,height:844});
    if(!legacy) await button("撤销归档").click();
    await p.locator(".doc-path").filter({hasText:"待整理"}).waitFor();
    await p.setViewportSize({width:1350,height:860});
    console.log("PASS",name);
  }
  const openOrganizer=async()=>{
    await p.locator(".sidebar-main .nav-actions button").first().click();
    await p.getByText("整理历史资料",{exact:true}).click();
    return p.locator(".organizer");
  };
  const panel=await openOrganizer();
  await panel.locator("select").first().selectOption("Asterfusion");
  await p.getByRole("button",{name:/预览方案/}).click();
  await panel.getByText(/→ Asterfusion/).waitFor();
  await button("返回修改").click();
  await p.getByRole("button",{name:/预览方案/}).click();
  await button("确认移动 1 个文件").click();
  await panel.getByText("已处理 1 个文件").waitFor();
  await button("关闭").click();
  // Simulate Safari quitting after journaling a move but before sending it.
  await p.evaluate(()=>{
    const key=Object.keys(localStorage).find(k=>k.includes("documents.undo.v1"));
    if(!key)throw Error("missing journal");
    const stale=JSON.parse(localStorage.getItem(key));
    stale[0].rev++;
    localStorage.setItem(key.slice(0,key.lastIndexOf(":"))+":zzzz",JSON.stringify(stale));
  });
  await openOrganizer();
  await panel.getByText(/撤销上次整理/).click();
  await panel.getByText(/文件已变化/).waitFor();
  await panel.getByText(/撤销上次整理/).click();
  await panel.getByText("已处理 1 个文件").waitFor();
  await button("关闭").click();
  console.log("PASS preview, confirm and undo");
  if((process.env.PERSONAL_TEST_MODE||"server")==="server"){
    await openOrganizer();
    const first=panel.locator("select").first();
    const original=await first.getAttribute("aria-label");
    await first.selectOption("Asterfusion");
    await p.getByRole("button",{name:/预览方案/}).click();
    await p.route("**/api/notes/move",async route=>{
      const accepted=await route.fetch();
      assert.ok(accepted.ok());
      await route.abort();
    },{times:1});
    await button("确认移动 1 个文件").click();
    await panel.getByText(/撤销上次整理/).click();
    await panel.getByText("已处理 1 个文件").waitFor();
    await panel.locator("select").filter({visible:true}).first().waitFor();
    assert.ok(await panel.locator("select").evaluateAll(nodes=>nodes.map(n=>n.getAttribute("aria-label"))).then(paths=>paths.includes(original)));
    await button("关闭").click();
    console.log("PASS undo after committed move with lost response");
  }
  if(process.env.PERSONAL_TEST_MODE==="sync"){
    // Background replication may already be scheduled after undo. Isolate the
    // reading request and ensure it reaches fetch before any replica work.
    await p.evaluate(async()=>{
      const {personalRequest,synchronize}=await import("/web/lib/personalSync.ts");
      await synchronize();
      const original=window.fetch;
      let direct=false;
      try {
        window.fetch=(url,init)=>{
          if(url!=="/api/notes/reading")return original(url,init);
          direct=true;
          return Promise.resolve(new Response("{}"));
        };
        const probe=personalRequest("/notes/reading",{method:"POST",body:"{}"});
        const immediate=direct;
        await probe;
        if(!immediate)throw Error("reading triggered replica preparation");
      } finally {window.fetch=original;}
    });
    const saved=p.waitForResponse(r=>r.url().endsWith("/api/notes/reading")&&r.request().method()==="POST"&&r.ok());
    await p.locator(".doc-bar [aria-label=下一页]").click();
    assert.equal((await saved).request().headers()["x-ardelva-revisions"],undefined);
    console.log("PASS page change without replica sync");
  } else await p.locator(".doc-bar [aria-label=下一页]").click();
  await button("摘录本页").click();
  await p.getByPlaceholder("我的批注").fill("review this page");
  await p.locator(".reading-notes").getByText("保存",{exact:true}).click();
  await p.locator(".reading-notes blockquote").waitFor();
  await p.waitForTimeout(1250);
  await p.reload();
  await p.locator(".reading-notes").getByText("review this page").waitFor();
  await p.locator(".doc-bar").getByText("2 / 2").waitFor();
  console.log("PASS reading progress and annotation");
  if(process.env.STRESS_DIR && (process.env.PERSONAL_TEST_MODE||"server")==="server"){
    for(const name of ["chart.pptx","images.pdf"]){
      const picker=p.waitForEvent("filechooser");
      await p.locator(".sidebar-main .nav-actions button").first().click();
      await p.getByText("导入文档…").click();
      await (await picker).setFiles(process.env.STRESS_DIR+"/"+name);
      await p.locator(".doc-notice").getByText("查看结果").click();
      const ranges=[];
      if(name==="images.pdf"){
        await p.route("**/api/notes/raw?*",route=>route.fulfill({status:503,body:"temporary"}),{times:1});
      }
      p.on("response",r=>{if(r.url().includes("/notes/raw?")&&r.status()===206)ranges.push(r.headers()["content-range"])});
      await p.locator(".modal .row-button").filter({hasText:name}).click();
      if(name==="chart.pptx"){
        await p.locator(".doc-slide").getByText("Quarterly report").first().waitFor();
        await p.waitForTimeout(1300);
        if(process.env.DOC_SHOTS)await p.screenshot({path:process.env.DOC_SHOTS+"chart.png"});
        assert.ok(await p.locator(".doc-slide svg").count());
      }else{
        await p.locator(".doc-stage canvas").waitFor();
        await p.locator(".doc-bar [aria-label=下一页]").click();
        await p.locator('.doc-stage canvas[aria-label="第 2 页"]').waitFor();
        console.log("ranges",ranges.length,ranges.slice(0,3));
        assert.ok(ranges.length && ranges.every(Boolean));
      }
      console.log("PASS",name);
    }
  }
  if((process.env.PERSONAL_TEST_MODE||"server")==="server"){
    await p.evaluate(async()=>{(await import("/web/lib/documentImports.ts")).autoArchive(false)});
    const briefs=[];
    p.on("request",req=>{if(req.url().endsWith("/api/notes/brief"))briefs.push(req.url())});
    const picker=p.waitForEvent("filechooser");
    await p.locator(".sidebar-main .nav-actions button").first().click();
    await p.getByText("导入文档…").click();
    await (await picker).setFiles({name:"Manual.pdf",mimeType:"application/pdf",buffer:Buffer.from(makePDF(["manual"]))});
    await p.locator(".doc-notice").getByText("查看结果").click();
    await p.locator(".modal .row-button").filter({hasText:"Manual.pdf"}).click();
    await p.locator(".doc-stage canvas").waitFor();
    await button("生成摘要").waitFor();
    assert.deepEqual(briefs,[]);
    console.log("PASS disabled automatic summaries");
  }
  assert.deepEqual(errors,[]);
} catch(e){console.error((await p?.locator("body").innerText())?.slice(-800));throw e} finally {await browser?.close(); dev.stop();}
