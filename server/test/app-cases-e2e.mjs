import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile,writeFile } from "node:fs/promises";
import { launchBrowser, startDevServer } from "./embed/host.mjs";

let release,started;
const waiting=new Promise(resolve=>{started=resolve;});
const gate=new Promise(resolve=>{release=resolve;});
const searches=[];
const llm=createServer(async(req,res)=>{
  let data="";
  for await(const chunk of req)data+=chunk;
  const body=JSON.parse(data);
  res.setHeader("content-type","application/json");
  if(req.url==="/search"){
    searches.push(body.query);
    return res.end(JSON.stringify({results:["Alpha","Beta","Factory","Existing","Alpha"].map((title,i)=>({
      title,url:"https://"+title.toLowerCase()+".example/"+i,content:title==="Factory"?"Manufacturer":"Dealer",
    }))}));
  }
  const gen=data.includes("可重复执行的具体步骤");
  let content="已按要求整理";
  if(gen) {
    const scenario=data.includes("目录价")?"quote":data.includes("搜索经销商")?"leads":"weekly";
    content=JSON.stringify({scenario,name:{quote:"客户报价",weekly:"行政周报",leads:"销售拓客"}[scenario],
      output:"document",instructions:"按栏目整理，获客排除制造商",
      inputs:["进展","问题"].map(label=>({label,kind:"multiline",value:""}))});
  }else if(data.includes("执行保存的轻应用")){
    const payload=JSON.parse(body.messages.at(-1).content);
    if(payload.sections?.some(s=>s.material==="等待刷新")){started();await gate;}
    content=JSON.stringify(payload.sections?payload.sections.map(s=>({id:s.id,text:"已汇总 "+s.material})):
      payload.hits.map((h,index)=>({index,name:h.title,draft:(payload.language==="法语"?"Bonjour ":"Hallo ")+h.title+(payload.language==="法语"?",\nNous souhaitons vous présenter nos équipements industriels. Seriez-vous disponible pour un bref échange cette semaine ?\nCordialement,\nÉquipe commerciale":"")})));
  }
  if(body.stream){
    res.setHeader("content-type","text/event-stream");
    for(const choice of [{delta:{content}},{delta:{},finish_reason:"stop"}])
      res.write("data: "+JSON.stringify({choices:[choice]})+"\n\n");
    res.end("data: [DONE]\n\n");
  }else res.end(JSON.stringify({choices:[{message:{role:"assistant",content},finish_reason:"stop"}]}));
});
const dev=await startDevServer(18782);
let browser,page;
try {
  await new Promise(resolve=>llm.listen(0,"127.0.0.1",resolve));
  const id=crypto.randomUUID().toUpperCase(),base="http://127.0.0.1:"+llm.address().port;
  const config={
    providers:[{id,name:"Local",format:"openai",baseURL:base+"/v1",model:"mock",maxTokens:2000,stream:true,extraHeaders:"",
      anthropicVersion:"",authStyle:"xApiKey",thinkingSummary:false,effort:"",refusalFallback:false,serverWebSearch:false}],
    selectedProviderID:id,settings:{systemPrompt:"",maxSteps:5,confirmAllTools:false,disabledBuiltins:[],timeZone:"Asia/Shanghai"},
    services:[{id:"web",name:"Test",kind:"tavily",baseURL:base,model:"",language:"",extraHeaders:""}],
    activeServiceIDs:{search:"web"},customTools:[],mcpServers:[],clientTools:[],
  };
  await dev.api("PUT","/config",{config,secrets:{["provider."+id]:"test","service.web":"test"}});
  const table=await dev.api("POST","/tables",{name:"产品",columns:[{name:"名称",type:"text"},{name:"目录价",type:"number"}]});
  await dev.api("POST","/tables/"+table.id+"/rows",{rows:[{名称:"Φ50 钢管 ① Ⅱ ≤ 20℃ Ω ™ ￥",目录价:1000},{名称:"型号B",目录价:2000},{名称:"价格待定"}]});
  browser=await launchBrowser();
  page=await browser.newPage({locale:"zh-CN",timezoneId:"Asia/Shanghai"});
  page.setDefaultTimeout(15000);
  page.on("pageerror",e=>console.error(e.message));
  page.on("response",r=>{if(r.url().includes("/api/")&&!r.ok())console.log(r.status(),r.url());});
  const modal=page.getByRole("dialog");
  const click=(name,scope=modal)=>scope.getByRole("button",{name,exact:true}).click();
  const fill=(name,v)=>modal.getByLabel(name,{exact:true}).fill(v);
  async function make() {
    await click("生成预览");await click("保存应用");await click("填写并运行");
  }
  async function download(scope,pattern) {
    const pending=page.waitForEvent("download");
    await scope.getByRole("button",{name:pattern}).click();
    const dl=await pending;
    return readFile(await dl.path(),"utf8");
  }
  await page.goto(dev.base+"/tables/"+table.id);
  await page.getByPlaceholder("访问令牌").fill(dev.token);
  await click("进入",page);
  await page.locator(".dt-toolbar button[aria-label=更多]:visible").last().click();
  await page.getByText("做成小应用",{exact:true}).click();
  await modal.locator("textarea").last().fill("按目录价生成报价");
  await click("生成预览");
  await click("保存应用");
  await modal.getByRole("button",{name:"填写并运行"}).waitFor();
  const viewport = page.viewportSize();
  await page.setViewportSize({width:390,height:844});
  await modal.getByRole("combobox",{name:"价格列"}).waitFor();
  for (const colorScheme of ["dark","light"]) {
    await page.emulateMedia({colorScheme});
    await page.waitForFunction(theme=>document.documentElement.dataset.theme===theme,colorScheme);
    for (const name of ["名称列","价格列","应用类型"]) {
      const arrow = await modal.getByRole("combobox",{name}).evaluate(el=>{
        const css = getComputedStyle(el);
        return {image:css.backgroundImage,repeat:css.backgroundRepeat};
      });
      assert.notEqual(arrow.image,"none");
      assert.equal(arrow.repeat,"no-repeat");
    }
  }
  await page.setViewportSize(viewport);
  await click("填写并运行");
  await fill("客户信息","Müller GmbH, Kölner Straße 5, François à Lyon €");
  await click("添加产品");
  for(const [i,q,p] of [[0,"10","90"],[1,"5","85"]]){
    await modal.getByLabel("产品 "+(i+1),{exact:true}).selectOption({index:i+1});
    await modal.getByLabel("数量",{exact:true}).nth(i).fill(q);
    await modal.getByLabel("成交比例 %",{exact:true}).nth(i).fill(p);
  }
  await click("运行");
  await modal.getByText(/合计 CNY 17,500.00/).waitFor();
  const pdf=await download(modal,/\.pdf$/);
  assert.ok(pdf.startsWith("%PDF-") && pdf.includes(Buffer.from("17,500.00").toString("hex")));
  const href=await modal.getByText("查看运行对话").getAttribute("href");
  await click("关闭");
  await page.goto(dev.base+href);
  assert.equal(await download(page,/下载应用成果/),pdf);
  if(process.env.APP_CASE_DIR)await writeFile(process.env.APP_CASE_DIR+"/quote.pdf",pdf);
  console.log("Quote PDF and total verified");

  const {note}=await dev.api("POST","/notes/today");
  async function chat(text){
    const conv=crypto.randomUUID().toUpperCase();
    await dev.api("POST","/notes/journal",{text});
    await dev.api("POST","/conversations/"+conv+"/send",{message:{id:crypto.randomUUID().toUpperCase(),
      role:"user",text,toolCalls:[],isError:false,isNote:false,createdAt:Date.now(),context:{source:"home",note:{id:note.id,path:note.path}}}});
    return conv;
  }
  const conv=await chat("写行政周报，保留进展和问题");
  await page.goto(dev.base+"/c/"+conv);
  await page.getByRole("button",{name:"做成小应用"}).last().click();
  await make();
  await fill("报告日期","2026-02-10");await fill("进展","等待刷新");
  await click("运行");
  await Promise.race([waiting,new Promise((_,reject)=>setTimeout(()=>reject(Error("model timeout")),10000).unref())]);
  await page.reload();
  await page.goto(dev.base+"/tables");
  await page.getByRole("button",{name:"我的应用",exact:true}).last().click();
  await modal.getByText("行政周报",{exact:true}).click();
  await click("填写并运行");
  await modal.getByText(/上次运行仍在进行|上次运行失败/).waitFor();
  assert.ok(await modal.getByRole("button",{name:"编辑应用"}).isEnabled());
  await fill("报告日期","2026-02-10");await fill("进展","入职三人");
  await click("运行");
  const md=await download(modal,/\.md$/);
  release();
  assert.match(md,/2026-02-10.*入职三人.*缺失材料\n问题/s);
  if(process.env.APP_CASE_DIR)await writeFile(process.env.APP_CASE_DIR+"/weekly.md",md);
  await click("关闭");
  await page.getByRole("button",{name:"我的应用",exact:true}).last().click();
  await modal.locator(".la-choice").filter({hasText:"行政周报"}).getByRole("button",{name:"删除应用"}).click();
  await page.getByRole("dialog").last().getByRole("button",{name:"删除",exact:true}).click();
  await modal.getByText("行政周报",{exact:true}).waitFor({state:"detached"});
  assert.equal((await dev.api("GET","/light-apps")).items.length,1);
  await click("关闭");
  console.log("Refresh during run, retry, report download and deletion verified");

  const customers=await dev.api("POST","/tables",{name:"客户表",columns:[{name:"客户名称",type:"text"},{name:"来源链接",type:"text"}]});
  await dev.api("POST","/tables/"+customers.id+"/rows",{rows:[{客户名称:"Existing",来源链接:"https://existing.example"}]});
  const text="搜索经销商，排除制造商并按客户表去重，只写草稿";
  await chat(text);
  await page.goto(dev.base+"/notes/"+note.id);
  const journal=page.locator(".journal-tables");
  await journal.locator(".backlinks-toggle").click();
  assert.equal(await download(journal,/\.pdf$/),pdf);
  await click("做成小应用",journal);
  await modal.getByText(text,{exact:true}).click();
  await modal.getByText(/客户表 ·/).first().click();
  await make();
  await fill("目标市场","德国");await fill("客户类型","经销商");await fill("邮件语言","德语");await fill("产品介绍","设备");
  await modal.getByRole("checkbox").check();await click("试跑");
  await modal.getByText("Hallo Alpha").waitFor();
  await fill("目标市场","法国");await fill("邮件语言","法语");
  await modal.getByRole("checkbox").check();await click("运行");
  await modal.getByText(/Bonjour Beta/).waitFor();
  if(process.env.APP_CASE_DIR)await writeFile(process.env.APP_CASE_DIR+"/leads.txt",(await modal.locator(".la-result").allInnerTexts()).join("\n\n"));
  assert.deepEqual(searches,["德国 经销商","法国 经销商"]);
  assert.equal(await modal.locator(".la-result").count(),2);
  await modal.getByRole("checkbox",{name:"Beta"}).check();
  await click("确认追加 1 行");
  await modal.getByText("已追加到表格").waitFor();
  assert.equal((await dev.api("GET","/tables")).tables.find(v=>v.id===customers.id).rows,2);
  console.log("Journal, search, deduplication, drafts and selective append verified");
  await click("编辑应用");
  await fill("应用名称","获客新版");
  await click("更新应用");
  await modal.getByText(/已保存到.*v2/).waitFor();
  await click("另存为");
  await modal.getByText(/已保存到.*v1/).waitFor();
  await click("关闭");

  const big=await dev.api("POST","/tables",{name:"仓库",columns:[{name:"型号"},{name:"成本",type:"number"}]});
  await dev.api("POST","/tables/"+big.id+"/rows",{rows:Array.from({length:128},(_,i)=>({型号:"型号"+i,成本:i+1}))});
  for(const [prompt,source,scenario] of [["按目录价制作报价","仓库","quote"],["搜索经销商","客户表","leads"]]){
    const id=await chat(prompt);
    await page.goto(dev.base+"/c/"+id);
    await page.getByRole("button",{name:"做成小应用"}).last().click();
    await click("生成预览");
    await modal.getByRole("button",{name:"绑定表格"}).waitFor();
    assert.ok(await modal.getByRole("button",{name:"保存应用"}).isDisabled());
    await click("绑定表格");
    const picker=modal.locator("select").filter({hasText:"选择来源"});
    const target=await picker.locator("option").filter({hasText:source+" ·"}).getAttribute("value");
    await picker.selectOption(target);
    if(scenario==="quote"){
      await modal.getByRole("combobox",{name:"名称列"}).selectOption({label:"型号"});
      await modal.getByRole("combobox",{name:"价格列"}).selectOption({label:"成本"});
    }
    await click("保存应用");
    await click("填写并运行");
    await modal.getByText(source+" · 当前视图",{exact:true}).waitFor();
    if(scenario==="quote"){
      await fill("客户信息","客户");await fill("搜索产品","型号127");
      await modal.getByLabel("产品 1",{exact:true}).selectOption({index:1});
      await click("试跑");await modal.getByText(/合计 CNY 128.00/).waitFor();
    } else {
      await fill("目标市场","法国");await fill("客户类型","经销商");await fill("邮件语言","法语");await fill("产品介绍","设备");
      await modal.getByRole("checkbox").check();await click("试跑");
      await modal.getByText(/Bonjour Alpha/).waitFor();
      assert.equal(await modal.getByText(/Bonjour Beta/).count(),0);
    }
    await click("关闭");
  }
  console.log("Post-write edit, save as and both chat-only scenarios verified");
} catch(e) {
  if(page)console.log((await page.locator("body").innerText()).slice(-600));
  throw e;
} finally { await browser?.close();llm.close();dev.stop(); }
