// 普通聊天 → 浏览器个人库。使用真实 Worker、模拟模型和手机宽度的浏览器。
import assert from "node:assert/strict";
import http from "node:http";
import { startDevServer, launchBrowser, waitUntil } from "./embed/host.mjs";

const uuid = () => crypto.randomUUID().toUpperCase();
const noteCall = (path, content) => ({id: uuid(), name:"note_create", arguments:JSON.stringify({path, content})});
const call = noteCall("文章/新的文章.md", "# 新的文章\n\n内容已整理");
const requests = [];
const model = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  const generate = input.tools?.length && input.messages.at(-1).role === "user";
  if (input.tools?.length) requests.push(input);
  const message = generate
    ? {role:"assistant", content:"", tool_calls:[{id:call.id, type:"function", function:{name:call.name, arguments:call.arguments}}]}
    : {role:"assistant", content:"已收到保存结果"};
  res.writeHead(200, {"content-type":"application/json"});
  res.end(JSON.stringify({choices:[{message, finish_reason: generate ? "tool_calls" : "stop"}]}));
});
const dev = await startDevServer(18993, "writer", {}, "PERSONAL_STORAGE=local\n");
let browser;
try {
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  const {config} = await dev.api("GET","/config");
  const id = uuid();
  const provider = {id, name:"Mock", format:"openai", model:"mock", baseURL:`http://127.0.0.1:${model.address().port}/v1`,
    stream:false, extraHeaders:"", effort:"", maxTokens:2000};
  await dev.api("PUT","/config",{config:{...config, providers:[provider], selectedProviderID:id}, secrets:{["provider."+id]:"mock"}});
  browser = await launchBrowser();
  const page = await browser.newPage({locale:"zh-CN",viewport:{width:390,height:844}});
  page.setDefaultTimeout(15000);
  const leaks = [];
  page.on("request", req => {
    if (/\/api\/notes(?:\/|\?|$)/.test(req.url()) || req.postData()?.includes("内容已整理")) leaks.push(req.url());
  });
  page.on("pageerror", e => console.error(e.message));
  const convId = uuid();
  // 同账号的另一个浏览器也在线，只能由发起对话的浏览器写入。
  const other = await browser.newPage({locale:"zh-CN"});
  await Promise.all([page, other].map(async tab => {
    await tab.goto(dev.base+"/chat");
    await tab.getByPlaceholder("访问令牌").fill(dev.token);
    await tab.getByRole("button",{name:"进入",exact:true}).click();
    await waitUntil(tab, async () => (await import("/web/lib/api.ts")).auth.localLibrary &&
      (await import("/web/lib/store.ts")).useStore.getState().connection === "online");
  }));
  // 模拟首次回执丢失，重连后从本机记录确认保存，不重复新建。
  let attempts = 0;
  await page.route("**/api/conversations/"+convId+"/tool-results", route => {
    if (++attempts === 1) return route.abort();
    return route.continue();
  });
  await page.evaluate(async id => {
    const {API, newID} = await import("/web/lib/api.ts");
    await API.send(id, {id:newID(), role:"user", text:"把文章保存到文章目录", toolCalls:[], createdAt:Date.now()});
  }, convId);
  await page.goto(dev.base+"/c/"+convId);
  await page.getByText("已收到保存结果",{exact:true}).waitFor();
  assert.ok(attempts >= 2);
  assert.equal(await other.evaluate(async () => {
    const {api} = await import("/web/lib/api.ts");
    const {changes} = await api("GET","/notes?since=0");
    return changes.some(n => n.path === "文章/新的文章.md");
  }),false);
  await other.close();
  for (const name of ["note_list","note_search","note_read","table_list","table_query"]) {
    assert.ok(requests[0].tools.some(t => t.function.name === name), name);
  }
  assert.equal(await page.locator(".call-card, .tool-line").count(),0);
  assert.equal(await page.getByText("保存到本机知识库").count(),0);
  await page.getByRole("link",{name:"文章/新的文章.md"}).click();
  await page.locator(".cm-content").filter({hasText:"内容已整理"}).first().waitFor();
  await page.goto(dev.base+"/notes");
  await page.locator(".notes-home").getByText("文章",{exact:true}).click();
  await page.locator(".notes-home").getByText("新的文章",{exact:true}).first().waitFor();
  // 模型跨轮重复同一个编号和参数，两次操作都要生效。
  call.name="note_append";
  call.arguments=JSON.stringify({path:"文章/新的文章.md",content:"打卡完成"});
  for(let k=0;k<2;k++){
    await page.evaluate(async id=>{
      const {API,newID}=await import("/web/lib/api.ts");
      await API.send(id,{id:newID(),role:"user",text:"追加一次打卡",toolCalls:[],createdAt:Date.now()});
    },convId);
    await waitUntil(page,async ({id,count})=>{
      const {API}=await import("/web/lib/api.ts");
      const c=await API.conversation(id);
      return !c.run && c.messages.filter(m=>m.role==="tool").length>=count;
    },{id:convId,count:k+2});
  }
  const history=await dev.api("GET","/conversations/"+convId);
  const receipts=history.messages.filter(m=>m.role==="tool").map(m=>m.toolRequestId);
  assert.equal(new Set(receipts).size,3);
  assert.ok(receipts.every(Boolean));
  assert.equal(await page.evaluate(async ()=>{
    const {NotesAPI}=await import("/web/lib/notes.ts");
    const {api}=await import("/web/lib/api.ts");
    const file=(await api("GET","/notes?since=0")).changes.find(n=>n.path==="文章/新的文章.md");
    return (await NotesAPI.read(file.id)).content.match(/打卡完成/g)?.length;
  }),2);
  // 旧版服务器成功创建的文章，第一次查看时迁入。
  const old = uuid(), legacy = noteCall("文章/旧稿", "旧稿正文");
  await dev.api("POST", "/conversations", {id:old, title:"旧对话"});
  const asked = [];
  await page.route(url => url.pathname === "/api/conversations/" + old, route => (asked.push(new URL(route.request().url()).searchParams), route.fulfill({json:{
    conversation:{id:old,title:"旧对话",createdAt:1,updatedAt:2},run:null,messages:[
      {id:uuid(),role:"assistant",text:"",toolCalls:[legacy],createdAt:1},
      {id:uuid(),role:"tool",text:"已新建「文章/旧稿.md」。",toolCalls:[],toolName:legacy.name,toolCallId:legacy.id,createdAt:2},
    ],
  }})));
  await page.goto(dev.base+"/c/"+old);
  await page.getByRole("link",{name:"文章/旧稿.md"}).click();
  assert.ok(asked.length > 0 && asked.every(q => q.get("limit") === "200" && !q.has("before")), asked.join(" "));
  await page.locator(".cm-content").filter({hasText:"旧稿正文"}).first().waitFor();
  const text = await page.evaluate(async old => {
    const {NotesAPI} = await import("/web/lib/notes.ts");
    const append = () => NotesAPI.saveAssistantNote(old,"more","note_append",JSON.stringify({path:"文章/旧稿.md",content:"第二段"}));
    await append();
    const note = await append();
    return (await NotesAPI.read(note.id)).content;
  },old);
  assert.equal(text,"旧稿正文\n\n第二段\n");
  // 同名旧稿补存不能误开或覆盖原笔记，回到对话后仍能打开补存的副本。
  const copy = await page.evaluate(async old => {
    const {NotesAPI} = await import("/web/lib/notes.ts");
    const args = JSON.stringify({path:"文章/旧稿",content:"另一份原稿"});
    const saved = await NotesAPI.saveAssistantNote(old, "copy", "note_create", args, true);
    const receipt = await NotesAPI.assistantNote(old, "copy", "note_create", args);
    return [saved.path, saved.id === receipt.note.id, (await NotesAPI.read(saved.id)).content];
  },old);
  assert.deepEqual(copy, ["文章/旧稿 2.md", true, "另一份原稿"]);
  await page.evaluate(async ([id, legacy]) => {
    const {NotesAPI} = await import("/web/lib/notes.ts");
    const {note} = await NotesAPI.assistantNote(id, legacy.id, legacy.name, legacy.arguments);
    await NotesAPI.remove({id:note.id});
  },[old,legacy]);
  await page.goto(dev.base+"/c/"+old);
  // 旧对话只有工具调用，没有回答正文。等折叠入口渲染后检查删除记录。
  await page.locator(".chat-process").first().waitFor();
  assert.equal(await page.locator(".chat-process[open]").count(), 0);
  assert.equal(await page.getByRole("link", { name: "文章/旧稿.md" }).count(), 0);
  const removed = await page.evaluate(async ([id, legacy]) => {
    const {NotesAPI} = await import("/web/lib/notes.ts");
    return NotesAPI.assistantNote(id, legacy.id, legacy.name, legacy.arguments);
  },[old,legacy]);
  assert.deepEqual(removed, {note:null, deleted:true});
  assert.deepEqual(leaks, []);
  // 只读工具也要遵守“所有工具调用都需要确认”。确认前不得回传本机查询结果。
  const current = await dev.api("GET","/config");
  current.config.settings.confirmAllTools = true;
  await dev.api("PUT","/config",{config:current.config,secrets:{}});
  const readId = uuid();
  call.id = uuid();
  call.name = "table_list";
  call.arguments = "{}";
  await page.evaluate(async id => {
    const {API, api, newID} = await import("/web/lib/api.ts");
    await api("POST","/tables",{name:"本机验收表",columns:[{name:"编号",type:"text"}]});
    await API.send(id,{id:newID(),role:"user",text:"查看本机表格",toolCalls:[],createdAt:Date.now()});
  },readId);
  await page.goto(dev.base+"/c/"+readId);
  const allow = page.getByRole("button",{name:"在此设备执行",exact:true});
  await allow.waitFor();
  assert.equal((await dev.api("GET","/conversations/"+readId)).run.pending[0].confirm,true);
  await allow.click();
  await page.getByText("已收到保存结果",{exact:true}).waitFor();
  const readHistory = await dev.api("GET","/conversations/"+readId);
  assert.match(readHistory.messages.find(m=>m.role==="tool").text,/本机验收表/);
  console.log("OK: confirmed local table read");
  console.log("OK: local chat note, mobile folder, legacy recovery, idempotent append, no library HTTP");
} finally {
  await browser?.close();
  model.close();
  dev.stop();
}
