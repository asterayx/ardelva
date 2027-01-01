import assert from "node:assert/strict";
import { createServer } from "node:http";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

const generated = [];
const llm = createServer(async (req,res)=>{
  let data="";
  for await (const chunk of req) data+=chunk;
  const model=JSON.parse(data);
  const generating=data.includes("可重复执行的具体步骤");
  if(generating) generated.push(data);
  const quote=data.includes("目录价");
  const content=generating ? JSON.stringify({
    name:data.includes("改为团队周报")?"团队周报":quote?"销售报价":"行政周报",
    inputs:[{label:quote?"数量":"报告周期",kind:quote?"number":"text",value:quote?"1":"本周"}],
    instructions:quote?"计算折后金额":"汇总各部门材料",output:quote?"pdf":"document",
  }) : data.includes("执行保存的轻应用") ? (data.includes("追加示例")?JSON.stringify([{名称:"待确认产品",目录价:null}]):data.includes("private product")?"产品报价 1476":data.includes("下周")?"下周计划正文":"本周周报正文") : "整理后的周报";
  if(model.stream){
    res.writeHead(200,{"content-type":"text/event-stream"});
    for(const choice of [{delta:{content}},{delta:{},finish_reason:"stop"}])
      res.write("data: "+JSON.stringify({choices:[choice]})+"\n\n");
    res.end("data: [DONE]\n\n");
  } else {
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({choices:[{message:{role:"assistant",content},finish_reason:"stop"}]}));
  }
});
const dev=await startDevServer(18786,undefined,{"second-tester":"other"});
let browser, page;
try {
  await new Promise(resolve=>llm.listen(0,"127.0.0.1",resolve));
  const id=crypto.randomUUID().toUpperCase();
  const config={
    providers:[{id,name:"Local",format:"openai",baseURL:"http://127.0.0.1:"+llm.address().port+"/v1",
      model:"mock",maxTokens:2000,stream:true,extraHeaders:"",anthropicVersion:"",authStyle:"xApiKey",
      thinkingSummary:false,effort:"",refusalFallback:false,serverWebSearch:false}],
    selectedProviderID:id,settings:{systemPrompt:"",maxSteps:5,confirmAllTools:false,disabledBuiltins:[],timeZone:"Asia/Shanghai"},
    services:[],activeServiceIDs:{},customTools:[],mcpServers:[],clientTools:[],
  };
  await dev.api("PUT","/config",{config,secrets:{["provider."+id]:"test"}});
  const table=await dev.api("POST","/tables",{name:"产品",columns:[{name:"名称",type:"text"},{name:"目录价",type:"number"}]});
  await dev.api("POST","/tables/"+table.id+"/rows",{rows:[{"名称":"private product","目录价":123}]});
  browser=await launchBrowser();
  page=await browser.newPage({locale:"zh-CN",timezoneId:"Asia/Shanghai"});
  page.setDefaultTimeout(12000);
  page.on("pageerror",e=>console.error(e.message));
  page.on("response",r=>{if(r.url().includes("/api/light-apps")&&!r.ok())console.log(r.status(),r.url());});
  const button=(name,scope=page)=>scope.getByRole("button",{name,exact:true});
  const modal=page.getByRole("dialog");
  const exit=async()=>button("关闭",modal).click();
  await page.goto(dev.base+"/tables/"+table.id);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await button("进入").click();
  await page.locator(".dt-toolbar button[aria-label=更多]:visible").last().click();
  await page.getByText("做成小应用",{exact:true}).click();
  await modal.locator("textarea").last().fill("生成报价单");
  await button("生成预览",modal).click();
  await modal.getByLabel("数量",{exact:true}).fill("12");
  await button("保存应用",modal).click();
  await modal.getByText(/已保存到/).waitFor();
  await button("填写并运行",modal).click();
  await button("试跑",modal).click();
  await modal.getByText("产品报价 1476").waitFor();
  await button("打印或另存为 PDF",modal).waitFor();
  await exit();
  assert.equal(generated.length,1);
  assert.doesNotMatch(generated[0],/private product/);

  const conv=crypto.randomUUID().toUpperCase();
  const {note}=await dev.api("POST","/notes/today");
  const text="按部门汇总周报";
  await dev.api("POST","/notes/journal",{text});
  await dev.api("POST","/conversations/"+conv+"/send",{message:{id:crypto.randomUUID().toUpperCase(),
    role:"user",text,toolCalls:[],isError:false,isNote:false,createdAt:Date.now(),context:{source:"home",note:{id:note.id,path:note.path}}}});
  await page.goto(dev.base+"/c/"+conv);
  await button("做成小应用").last().click();
  await button("生成预览",modal).click();
  await modal.getByLabel("报告周期",{exact:true}).waitFor();
  await button("绑定表格",modal).click();
  await modal.locator("select").filter({hasText:"选择来源"}).selectOption({index:1});
  await button("移除绑定",modal).click();
  await button("绑定表格",modal).waitFor();
  await modal.locator("textarea").last().fill("改为团队周报");
  await button("按要求修改",modal).click();
  await page.waitForFunction(()=>document.querySelector('input[aria-label="应用名称"]')?.value==="团队周报");
  assert.doesNotMatch(generated.at(-1),/按部门汇总周报/);
  await button("保存应用",modal).click();
  await modal.getByText(/已保存到/).waitFor();
  await button("填写并运行",modal).click();
  await button("试跑",modal).click();
  await modal.getByText("本周周报正文").waitFor();
  await modal.getByLabel("报告周期",{exact:true}).fill("下周");
  await button("运行",modal).click();
  await modal.getByText("下周计划正文").waitFor();
  const link=await modal.getByText("查看运行对话").getAttribute("href");
  assert.ok(link.startsWith("/c/") && !link.includes(conv));
  await exit();
  await page.goto(dev.base+"/tables");
  await button("我的应用").last().click();
  await modal.getByText("团队周报",{exact:true}).click();
  assert.equal(await modal.getByLabel("报告周期",{exact:true}).inputValue(),"本周");
  await button("填写并运行",modal).click();
  await modal.getByText("下周计划正文").waitFor();
  await exit();
  await page.goto(dev.base+"/notes/"+note.id);
  await page.locator(".journal-tables .backlinks-toggle").click();
  await button("做成小应用",page.locator(".journal-tables")).click();
  await modal.getByText(text,{exact:true}).click();
  await modal.getByText(/产品 ·/).first().click();
  await button("生成预览",modal).click();
  await button("保存应用",modal).waitFor();
  assert.match(generated.at(-1),/汇总周报/);
  assert.match(generated.at(-1),/目录价/);
  await page.goto(dev.base+"/tables");
  await button("我的应用").last().click();
  await page.setViewportSize({width:390,height:844});
  await modal.getByText("销售报价").click();
  assert.ok(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  assert.equal(await modal.getByLabel("数量",{exact:true}).inputValue(),"12");
  await modal.getByRole("textbox",{name:"应用名称"}).fill("新版报价");
  await button("更新应用",modal).click();
  await modal.getByText(/已保存到.*v2/).waitFor();
  assert.equal((await dev.api("GET","/light-apps")).items.length,2);
  await modal.getByLabel("执行说明").fill("追加示例");
  await modal.getByLabel("输出格式").selectOption("table");
  await button("更新应用",modal).click();
  await modal.getByText(/已保存到.*v3/).waitFor();
  await button("填写并运行",modal).click();
  await button("运行",modal).click();
  await modal.getByLabel("名称 1",{exact:true}).fill("已确认产品");
  const price=modal.getByLabel("目录价 1",{exact:true});
  assert.equal(await price.getAttribute("type"),"number");
  await price.fill("99");
  await price.fill("");
  assert.equal(await price.inputValue(),"");
  await price.fill("99.5");
  await button("更新待写入内容",modal).click();
  await button("确认追加 1 行",modal).click();
  await modal.getByText("已追加到表格",{exact:true}).waitFor();
  assert.equal((await dev.api("GET","/tables")).tables.find(v=>v.id===table.id).rows,2);
  await button("运行",modal).click();
  await modal.getByLabel("名称 1",{exact:true}).waitFor();
  assert.equal((await dev.api("GET","/light-apps")).items.find(a=>a.definition.name==="新版报价").version,3);
  await button("试跑",modal).click();
  await modal.getByText("待确认产品",{exact:true}).waitFor();
  assert.equal(await button("确认追加 1 行",modal).count(),0);
  assert.equal((await dev.api("GET","/tables")).tables.find(v=>v.id===table.id).rows,2);
  const other=await fetch(dev.base+"/api/light-apps",{headers:{authorization:"Bearer second-tester"}});
  assert.deepEqual(await other.json(),{items:[]});
  console.log("Both entries, journal selection, versioning, reopening and user isolation passed");
} catch(e) {
  if(page) console.log((await page.locator("body").innerText()).slice(-550));
  throw e;
} finally { await browser?.close(); llm.close(); dev.stop(); }
