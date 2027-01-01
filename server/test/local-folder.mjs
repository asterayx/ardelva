import assert from "node:assert/strict";
import http from "node:http";
import {startDevServer,launchBrowser,waitUntil} from "./embed/host.mjs";
const requests=[];
const synced=process.argv.includes("--sync");
const model=http.createServer(async(req,res)=>{
 let body="";for await(const chunk of req)body+=chunk;
 const input=JSON.parse(body);requests.push(input);
 // The picker can probe before the first folder command. This mock ignores
 // unknown effort values, but probes must never receive tools or note text.
 if(input.reasoning_effort==="unsupported_probe"){
   res.writeHead(200,{"content-type":"application/json"});
   return res.end(JSON.stringify({choices:[{message:{role:"assistant",content:"OK"}}]}));
 }
 const results=input.messages.filter(m=>m.role==="tool");
 const name=(synced?"":"folder_")+(results.length===0?"note_read":"note_append");
 const args=results.length===0?{path:"项目/记录.md"}:{path:"项目/记录.md",content:"整理完成-LOCAL"};
 const message=results.length<2?{role:"assistant",content:"",tool_calls:[{id:"call-"+results.length,type:"function",function:{name,arguments:JSON.stringify(args)}}]}:{role:"assistant",content:"本机文件夹整理完成"};
 res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({choices:[{message,finish_reason:results.length<2?"tool_calls":"stop"}]}));
});
const dev=await startDevServer(18994,"folder",{},"PERSONAL_STORAGE="+(synced?"sync":"local")+"\n");let browser, page;
try{
 await new Promise(resolve=>model.listen(0,"127.0.0.1",resolve));
 const {config}=await dev.api("GET","/config");const id=crypto.randomUUID();
 await dev.api("PUT","/config",{config:{...config,providers:[{id,name:"Mock",format:"openai",model:"mock",baseURL:`http://127.0.0.1:${model.address().port}/v1`,stream:false,extraHeaders:"",effort:"",maxTokens:2000}],selectedProviderID:id},secrets:{["provider."+id]:"mock"}});
 browser=await launchBrowser();page=await browser.newPage({locale:"zh-CN"});page.setDefaultTimeout(20000);
 const leaks=[];page.on("request",r=>{if(/\/api\/(notes|tables)(?:\/|\?|$)/.test(r.url())||r.postData()?.includes("OUTSIDE-SECRET"))leaks.push(r.url());});
 await page.goto(dev.base+"/chat");await page.getByPlaceholder("访问令牌").fill(dev.token);await page.getByRole("button",{name:"进入",exact:true}).click();
 await page.locator(".composer textarea").waitFor();
 await waitUntil(page, async synced=> (synced?(await import("/web/lib/api.ts")).auth.syncedLibrary:(await import("/web/lib/api.ts")).auth.localLibrary) && (await import("/web/lib/store.ts")).useStore.getState().connection==="online",synced);
 const conv=crypto.randomUUID().toUpperCase();
 await page.evaluate(async conv=>{
   const {api,API,newID}=await import("/web/lib/api.ts");
   const {note}=await api("POST","/notes/dir",{path:"项目"});
   await api("PUT","/notes/file",{path:"项目/记录.md",baseRev:0,content:"LOCAL-SOURCE"});
   await api("PUT","/notes/file",{path:"其他/秘密.md",baseRev:0,content:"OUTSIDE-SECRET"});
   await API.send(conv,{id:newID(),role:"user",text:"整理所选文件夹",toolCalls:[],createdAt:Date.now(),context:{folder:{id:note.id,path:note.path}}});
 },conv);
 await page.goto(dev.base+"/c/"+conv);
 console.log("[local-folder] waiting for write approval");
 if(!synced) await page.getByRole("button",{name:"在此设备执行",exact:true}).click();
 await page.getByText("本机文件夹整理完成",{exact:true}).waitFor();
 if(synced)await page.evaluate(async()=> (await import("/web/lib/personalSync.ts")).synchronize());
 const content=await page.evaluate(async()=>{
   const {api}=await import("/web/lib/api.ts");const {changes}=await api("GET","/notes");const note=changes.find(n=>n.path==="项目/记录.md");return (await api("GET","/notes/file?id="+note.id)).content;
 });
 assert.match(content,/LOCAL-SOURCE/);assert.match(content,/整理完成-LOCAL/);
 assert.equal((content.match(/整理完成-LOCAL/g)||[]).length,1);
 for(const probe of requests.filter(r=>r.reasoning_effort==="unsupported_probe")){
   assert.equal(probe.tools,undefined);
   assert.deepEqual(probe.messages,[{role:"user",content:"Reply OK"}]);
 }
 const first=requests.find(r=>r.reasoning_effort!=="unsupported_probe");
 if(!synced) assert.ok(first.tools.length===7 && first.tools.every(t=>t.function.name.startsWith("folder_note_")));
 assert.ok(requests.some(r=>JSON.stringify(r.messages).includes("LOCAL-SOURCE")));
 if(!synced) assert.deepEqual(leaks,[]);
 assert.ok(!requests.some(r=>JSON.stringify(r.messages).includes("OUTSIDE-SECRET")));
 if(synced)assert.match((await dev.api("GET","/notes/file?path="+encodeURIComponent("项目/记录.md"))).content,/整理完成-LOCAL/);
 console.log(`[folder] ${synced?"synced":"local"} read, write, scope and storage passed`);
}catch(e){console.error(e);console.error(await page?.locator("body").innerText());console.error(JSON.stringify(requests.map(r=>r.messages.map(m=>({role:m.role,content:m.content})))));console.error(dev.output().slice(-5000));throw e;}finally{await browser?.close();await dev.stop();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));}
