// Real space + UI, deterministic stream so reading, abort and interruption
// can be tested independently of provider speed.
import assert from "node:assert/strict";
import { startDevServer,launchBrowser } from "./embed/host.mjs";
const dev=await startDevServer(19057,"boss",{},"ORG_SINGLE=on\nORG_CREATE=allowlist\nORG_CREATORS=tester\nPERSONAL_STORAGE=local\n");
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
      window.fetch=(url,init)=>{
        if(!String(url).includes("/knowledge/"))return original(url,init);
        return Promise.resolve(new Response(new ReadableStream({start(controller){
          window.feed=event=>{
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
    const ask=p.locator(".ent-ask");
    const button=name=>ask.getByRole("button",{name,exact:true});
    const feed=e=>p.evaluate(event=>window.feed(event),e);
    const box=ask.locator(".ent-reader");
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
    await button("回到开头").waitFor();
    assert.ok(await box.evaluate(el=>el.scrollTop>500 && el.scrollWidth<=el.clientWidth+1));
    await box.evaluate(el=>el.scrollTop=0);
    await button("跟随回答").waitFor();
    await feed({delta:"补充材料"});
    await box.getByText("补充材料").waitFor({state:"attached"});
    assert.equal(await box.evaluate(el=>el.scrollTop),0);
    await button("跟随回答").click();
    await button("回到开头").click();
    await button("跟随回答").waitFor();
    assert.equal(await ask.locator(".ent-sources").count(),0);
    await feed({meta:{sources:[],methods:["全文"],previous:"one"}});
    await feed({done:true,text:first+long+"补充材料"});
    await button("到末尾").waitFor();
    assert.equal(await box.evaluate(el=>el.scrollTop),0);
    await ask.locator(".ent-sources").waitFor();
    for(const cancel of [true,false]){
      await input.fill("再问一次");
      await button("发送").click();
      await button("停止").waitFor();
      await feed({delta:"未完成的草稿"});
      await box.getByText("未完成的草稿").waitFor();
      if(cancel)await button("停止").click();
      else {await feed(null);await ask.getByRole("alert").waitFor();}
      await box.waitFor({state:"detached"});
      assert.equal(await input.inputValue(),"再问一次");
      assert.equal(await ask.locator(".ent-sources").count(),0);
    }
    assert.deepEqual(errors,[]);
    await p.close();
    console.log(width,"stream, reading, completion, stop and disconnect OK");
  }
} finally {
  await browser?.close();
  dev.stop();
}
