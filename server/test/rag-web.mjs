// Real space + UI, deterministic stream so reading, abort and interruption
// can be tested independently of provider speed.
import assert from "node:assert/strict";
import { startDevServer,launchBrowser } from "./embed/host.mjs";
const dev=await startDevServer(19057,"boss",{},"ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=sync\n");
let browser;
try {
  const {org}=await dev.api("POST","/orgs",{name:"阅读测试"});
  const room=(await dev.api("GET","/o/"+org.id+"/spaces")).spaces[0];
  browser=await launchBrowser();
  for(const width of [1440,390]){
    const p=await browser.newPage({locale:"zh-CN",viewport:{width,height:844}});
    const errors=[];
    p.on("pageerror",e=>errors.push(e.message));
    p.setDefaultTimeout(15000);
    await p.addInitScript(()=>{
      const original=window.fetch;
      // The synthetic NDJSON handler never writes to the real server. Mirror
      // its saved turn on refresh until the test simulates loss of access.
      let saved;
      window.fetch=(url,init)=>{
        if(window.holdHistory && String(url).includes("/knowledge-history"))
          return new Promise(resolve=>{window.resumeHistory=()=>resolve(original(url,init));});
        if(saved && String(url).includes("/knowledge-history"))
          return Promise.resolve(Response.json({turns:[saved],before:null}));
        if(!String(url).includes("/knowledge/"))return original(url,init);
        return Promise.resolve(new Response(new ReadableStream({start(controller){
          let meta;
          window.feed=event=>{
            if(event?.meta)meta=event.meta;
            if(event?.done && meta) saved={...meta.turn,scope:"current",rooms:[],state:"complete",
              question:JSON.parse(init.body).text,result:{...meta,answer:event.text}};
            if(event)controller.enqueue(new TextEncoder().encode(JSON.stringify(event)+"\n"));
            if(!event||event.done)controller.close();
          };
          init.signal.addEventListener("abort",()=>controller.error(init.signal.reason),{once:true});
        }}),{headers:{"Content-Type":"application/x-ndjson"}}));
      };
    });
    await p.goto(dev.base+"/spaces?org="+org.id+"&space="+room.id);
    await p.getByPlaceholder("访问令牌").fill(dev.token);
    await p.getByRole("button",{name:"进入",exact:true}).click();
    const ask=p.locator(".agent-main");
    const button=name=>ask.getByRole("button",{name,exact:true});
    const feed=e=>p.evaluate(event=>window.feed(event),e);
    const box=ask.locator(".chat");
    const input=ask.locator("textarea");
    await input.fill("请总结资料");
    await button("发送").click();
    await ask.getByText("查找资料中…").waitFor();
    await feed({phase:"generating"});
    await ask.getByText("正在生成回答…").waitFor();
    const first="## 摘要\n\n|编号|金额|\n|---|---|\n|1|38|\n\n~~~js\nlet n=1;\n\nn++;\n~~~\n\n";
    await feed({delta:first});
    await box.locator("table").waitFor();
    await box.locator("pre").first().waitFor();
    const long=Array.from({length:160},(_,i)=>"**段落 "+i+"** 内容与结论。\n\n").join("");
    await feed({delta:long});
    await p.waitForFunction(()=>document.querySelector(".agent-main .chat")?.scrollTop>500);
    assert.ok(await box.evaluate(el=>el.scrollTop>500 && el.scrollWidth<=el.clientWidth+1));
    await box.evaluate(el=>el.scrollTop=0);
    await button("回到最新消息").waitFor();
    await feed({delta:"补充材料"});
    await box.getByText("补充材料").waitFor({state:"attached"});
    assert.equal(await box.evaluate(el=>el.scrollTop),0);
    await button("回到最新消息").click();
    await p.waitForFunction(()=>document.querySelector(".agent-main .chat")?.scrollTop>500);
    await box.evaluate(el=>el.scrollTop=0);
    await button("回到最新消息").waitFor();
    assert.equal(await ask.locator(".ent-sources").count(),0);
    await feed({meta:{sources:[],methods:["全文"],previous:"one",turn:{id:"one",session:"s",created:1}}});
    await feed({done:true,text:first+long+"补充材料"});
    await ask.locator(".ent-sources").waitFor();
    assert.equal(await box.evaluate(el=>el.scrollTop),0);
    for(const cancel of [true,false]){
      await ask.getByRole("button",{name:"新对话",exact:true}).click();
      await input.fill("再问一次");
      await button("发送").click();
      await button("停止").waitFor();
      // 来源在开始生成时先到：答案还没写完就能看到、能点开
      await feed({phase:"generating",sources:[{space:room.id,room:"测试空间",id:"d1",rev:2,title:"预算说明",part:0}]});
      assert.equal(await ask.getByRole("button",{name:/预算说明/}).count(),0);
      await ask.getByText("查看来源（1）",{exact:true}).click();
      await ask.getByRole("button",{name:"测试空间 / 预算说明 · v2",exact:true}).waitFor();
      await feed({delta:"未完成的草稿"});
      await box.getByText("未完成的草稿").waitFor();
      if(cancel)await button("停止").click();
      else {await feed(null);await ask.getByRole("alert").waitFor();}
      await box.waitFor({state:"detached"});
      await p.waitForFunction(()=>!document.querySelector(".agent-main textarea").disabled);
      assert.equal(await input.inputValue(),"再问一次");
      assert.equal(await ask.locator(".ent-sources").count(),0);
    }
    await input.fill("请读一首词");
    await button("发送").click();
    await button("停止").waitFor();
    const sources=[{space:room.id,room:"测试空间",id:"d2",rev:1,part:0,
      title:"09. Chinese Literature/P09/诗词曲赋/全宋詞/0107.md"}];
    const text="**10. 宋·黄人杰《满江红》（原序826，ci.song.20000.json）【⑥】**\n老子生朝，萧然坐离骚窟宅。  \n更莫诧、才雄屈宋。";
    await feed({phase:"generating",sources});
    await feed({delta:text});
    await ask.getByText("查看来源（1）",{exact:true}).waitFor();
    assert.equal((await ask.innerText()).includes("0107.md"),false);
    await feed({meta:{sources,methods:["全文","向量","重排"],partial:true,turn:{id:"two",session:"s2",created:2}}});
    await p.evaluate(()=>{window.holdHistory=true;});
    await feed({done:true,text});
    await p.waitForFunction(()=>!!window.resumeHistory);
    await ask.locator(".ent-sources .hint").waitFor({state:"attached"});
    assert.equal(await ask.locator(".ent-sources").count(),1);
    assert.equal(await ask.getByText(/老子生朝/).count(),1);
    const visible=await ask.innerText();
    assert.doesNotMatch(visible,/全文检索|仅覆盖部分资料|检索不完整|\.md|\.json/);
    assert.match(visible,/满江红》【⑥】\s*\n\s*老子生朝/);
    await ask.getByText("查看来源（1）",{exact:true}).click();
    await button("《全宋詞》第 107 册 · v1").waitFor();
    await ask.getByText("全文检索 · 向量检索 · 重排 · 仅覆盖部分资料",{exact:true}).waitFor();
    // The unmocked server has no visible turns. Previously displayed answers
    // should disappear when the authoritative response excludes them.
    await p.evaluate(()=>window.resumeHistory());
    await ask.getByText(/老子生朝/).waitFor({state:"detached"});
    await p.waitForFunction(()=>!document.querySelector(".agent-main textarea").disabled);
    assert.deepEqual(errors,[]);
    await p.close();
    console.log(width,"stream, reading, completion, stop and disconnect OK");
  }
} finally {
  await browser?.close();
  dev.stop();
}
