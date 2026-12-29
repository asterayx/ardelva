// 本地诊断。每种部署用独立测试 Worker 和两个独立浏览器配置，不连接在线账号。
// local 必须不上传个人文档。额外打印服务器生成的文档能否在个人库解析，供排查断链。
import assert from "node:assert/strict";
import { startDevServer, launchBrowser, startEmbedServer, waitUntil } from "./embed/host.mjs";

const muted = new Set();
async function audit(browser, mode, port) {
  const dev = await startDevServer(port, "test-only", {}, "PERSONAL_STORAGE=" + mode + "\n");
  const contexts = [];
  const uploads = [];
  async function signIn(oldLibrary=false) {
    const context = await browser.newContext({ locale: "zh-CN" });
    const page = await context.newPage();
    contexts.push(context);
    // 服务器推送原样转发；muted 里的页面暂时收不到推送（用来固定同步的时序）
    await page.routeWebSocket(/\/api\/ws/, ws => {
      const server = ws.connectToServer();
      server.onMessage(message => { if (!muted.has(page)) ws.send(message); });
    });
    page.setDefaultTimeout(60000);
    if (process.env.DEBUG_SYNC) {
      page.on("console",m=>{if(m.type()==="error") console.log(m.text().slice(0,200))});
      page.on("response",r=>{if (r.status()>=500) console.log(r.status(),new URL(r.url()).pathname)});
      page.on("framenavigated",f=>console.log("navigated",new URL(f.url()).pathname));
    }
    page.on("pageerror", e=>console.error(e.message.slice(0,200)));
    context.on("request", req => {
      if (/^\/api\/(notes|tables)(?:\/|$)/.test(new URL(req.url()).pathname) || req.postData()?.includes("private-audit-text"))
        uploads.push(new URL(req.url()).pathname);
    });
    await page.goto(dev.base + "/notes");
    await page.getByPlaceholder("访问令牌").fill(dev.token).catch(async e=>{
      if(process.env.DEBUG_SYNC)console.log(dev.output().slice(-1000), (await page.locator("body").innerText()).slice(0,300));
      throw e;
    });
    if(oldLibrary) await page.evaluate(async()=>{
      const {localRequest}=await import("/web/lib/device.ts");
      const response=await localRequest("tester","/notes/file",{method:"PUT",body:JSON.stringify({path:"原有资料.md",baseRev:0,content:"本机历史正文"})});
      if (!response.ok) throw Error("旧库准备失败");
    });
    await page.getByRole("button", { name: "进入", exact: true }).click();
    await page.locator(".shell .main").waitFor();
    await waitUntil(page, async () => !!(await import("/web/lib/api.ts")).auth.userId);
    return page;
  }
  try {
    const a = await signIn();
    const sibling = await a.context().newPage();
    await sibling.goto(dev.base + "/notes");
    await sibling.locator(".shell .main").waitFor();
    await waitUntil(sibling, async () => (await import("/web/lib/notes.ts")).useNotes.getState().loaded);
    const result = await a.evaluate(async () => {
      const { api, auth } = await import("/web/lib/api.ts");
      const { note } = await api("PUT", "/notes/file", { path: "独立测试.md", baseRev: 0, content: "- [ ] private-audit-text" });
      const { meeting } = await api("POST", "/meetings", { title: "模拟会议" });
      const { imported } = await api("POST", "/skills/builtin", { id: "internal-comms" });
      let attachStatus = 200;
      try { await api("POST", "/meetings", { noteId: note.id }); }
      catch (err) { attachStatus = err.status; }
      const convId = crypto.randomUUID().toUpperCase();
      await api("POST", "/conversations", { id: convId, title: "模拟对话" });
      let emptyChatStatus = 200;
      try { await api("POST", "/notes/from-chat", { convId }); }
      catch (err) { emptyChatStatus = err.status; }
      const { changes } = await api("GET", "/notes?since=0");
      const visible = id => changes.some(n => !n.deleted && n.id === id);
      return {
        local: auth.localLibrary, own: visible(note.id), meeting: visible(meeting.noteId),
        transcript: visible(meeting.transcriptId), skill: visible(imported[0].id), attachStatus, emptyChatStatus,
      };
    });
    // 第二个标签页不手动刷新，应该能在提交后看到同库的新笔记。
    await waitUntil(sibling, async () => {
      const { useNotes } = await import("/web/lib/notes.ts");
      return Object.values(useNotes.getState().notes).some(n => n.path === "独立测试.md");
    });
    const b = await signIn();
    result.taskOnSecondDevice = await b.evaluate(async () => {
      const { api } = await import("/web/lib/api.ts");
      const { tasks } = await api("GET", "/notes/tasks?all=1");
      return tasks.some(t => t.path === "独立测试.md");
    });
    console.log(mode, JSON.stringify(result));
    if (mode === "sync") {
      await sibling.close();
      await exerciseReplicas(a,b,dev);
      await exerciseOrder(a,dev);
      await exerciseNative(browser,dev);
      const old=await signIn(true);
      await waitUntil(old, async()=>(await import("/web/lib/personalSync.ts")).useReplica.getState().phase==="migration");
      assert.equal((await dev.api("GET","/notes?since=0")).changes.some(n=>n.path==="原有资料.md"),false);
      assert.deepEqual(await old.evaluate(async()=>{
        const mod=await import("/web/lib/personalSync.ts");
        const backup=await mod.backupDevice();
        await Promise.all([mod.synchronize(),mod.synchronize(true)]);
        if (mod.useReplica.getState().phase!=="synced") throw Error("用户确认未生效");
        return [...new Uint8Array(await backup.slice(0,2).arrayBuffer())];
      }),[80,75]);
      assert.equal((await dev.api("GET","/notes/file?path="+encodeURIComponent("原有资料.md"))).content,"本机历史正文");
      console.log("migration consent, backup and upload OK");
    }
    assert.equal(result.own, true);
    assert.equal(result.local, mode === "local");
    if (mode === "local") {
      assert.deepEqual(uploads, []);
      assert.equal(result.taskOnSecondDevice, false);
    } else {
      assert.ok(result.meeting && result.transcript && result.skill && result.taskOnSecondDevice);
      assert.equal(result.attachStatus, 200);
      assert.equal(result.emptyChatStatus, 400);
    }
  } finally {
    for (const context of contexts) await context.close();
    dev.stop();
  }
}

const browser = await launchBrowser();
try {
  await audit(browser, "sync", Number(process.env.SYNC_PORT)||18982);
  if (!process.env.ONLY_SYNC) await audit(browser, "local", 18983);
  if (!process.env.ONLY_SYNC) await audit(browser, "server", 18984);
} finally {
  await browser.close();
}

async function exerciseReplicas(a,b,dev) {
  const sync = page => page.evaluate(async () => (await import("/web/lib/personalSync.ts")).synchronize());
  const call = (page,method,path,body) => page.evaluate(async ([method,path,body])=>
    (await import("/web/lib/api.ts")).api(method,path,body),[method,path,body]);
  await sync(a);
  await sync(b);
  const imported=await a.evaluate(async()=>{
    const {NotesAPI}=await import("/web/lib/notes.ts");
    const folder=await NotesAPI.mkdir("导入同步");
    const result=await NotesAPI.importFile(new File(["名称,金额\n预算,42"],"预算.csv"),folder.path);
    return {...result,folder};
  });
  assert.equal(imported.tables.length,1);
  await sync(a);await sync(b);
  assert.equal((await call(b,"GET","/notes/file?id="+imported.folder.id)).note.path,"导入同步");
  assert.match((await call(b,"GET","/notes/file?path="+encodeURIComponent(imported.root))).content,new RegExp(imported.tables[0].id));
  const importedTable=(await call(b,"POST","/tables/"+imported.tables[0].id+"/query",{}));
  assert.equal(importedTable.rows.length,1);
  assert.ok((await dev.api("GET","/notes/file?path="+encodeURIComponent(imported.report))).content.includes("预算"));
  await dev.api("POST","/notes/move",{id:imported.folder.id,to:"整理后"});
  await sync(a);await sync(b);
  for(const page of [a,b])assert.equal((await call(page,"GET","/notes/file?id="+imported.folder.id)).note.path,"整理后");
  console.log("imported table, source, report and stable folder IDs sync across devices OK");
  const table = await call(a,"POST","/tables",{name:"试制记录",columns:[{name:"型号",type:"text"},{name:"数量",type:"number"}]});
  const url="/tables/"+table.id;
  const {rows:[row]} = await call(a,"POST",url+"/rows",{rows:[{"型号":"P1","数量":3}]});
  const rowPath=url+"/rows/"+row.id;
  await a.evaluate(async()=>{
    const {api}=await import("/web/lib/api.ts");
    await api("PUT","/notes/blob?path=image.png",new Blob([new Uint8Array([1,2,3,255])],{type:"image/png"}));
  });
  await sync(a);
  await sync(b);
  assert.equal((await call(b,"GET",rowPath)).values[table.columns[0].id],"P1");
  assert.deepEqual(await b.evaluate(async()=>{
    const res=await (await import("/web/lib/api.ts")).apiResponse("GET","/notes/raw?path=image.png");
    return [...new Uint8Array(await res.arrayBuffer())];
  }),[1,2,3,255]);
  const task=(await call(b,"GET","/notes/tasks?all=1")).tasks.find(t=>t.path==="独立测试.md");
  await b.context().setOffline(true);
  await call(b,"POST","/notes/tasks/toggle",{id:task.noteId,line:task.line,raw:task.raw});
  await call(b,"PATCH",rowPath,{values:{"型号":"P2"}});
  await call(a,"PATCH",rowPath,{values:{"数量":5}});
  await sync(a);
  await b.context().setOffline(false);
  await sync(b);
  await sync(a);
  for(const page of [a,b]) {
    const after=await call(page,"GET",rowPath);
    assert.equal(after.values[table.columns[0].id],"P2");
    assert.equal(after.values[table.columns[1].id],5);
    assert.equal((await call(page,"GET","/notes/tasks?all=1")).tasks.find(t=>t.noteId===task.noteId).done,true);
  }
  assert.equal((await dev.api("GET",rowPath)).values[table.columns[0].id],"P2");
  assert.equal((await dev.api("GET","/notes/tasks?all=1")).tasks.filter(t=>t.noteId===task.noteId).length,1);
  console.log("offline task, table cell merge, attachment and ids OK");
  const replace=(page,n)=>page.evaluate(async n=>{
    const {api}=await import("/web/lib/api.ts");
    await api("PUT","/notes/blob?path=image.png",new Blob([new Uint8Array([n])],{type:"image/png"}));
  },n);
  await b.context().setOffline(true);
  await replace(b,7);
  await replace(a,9);
  await sync(a);
  await b.context().setOffline(false);
  await sync(b);
  await sync(a);
  for (const page of [a,b]) {
    const bytes=await page.evaluate(async()=>{
      const {api,apiResponse}=await import("/web/lib/api.ts");
      const {changes}=await api("GET","/notes?since=0");
      const images=changes.filter(m=>!m.deleted&&m.path.startsWith("image")&&m.path.endsWith(".png"));
      return Promise.all(images.map(async m=>new Uint8Array(await (await apiResponse("GET","/notes/raw?id="+m.id)).arrayBuffer())[0]));
    });
    assert.deepEqual(bytes.sort(),[7,9]);
  }
  const {note}=await call(a,"PUT","/notes/file",{path:"临时.md",baseRev:0,content:"旧内容"});
  await sync(a);
  await a.context().setOffline(true);
  await call(a,"POST","/notes/move",{id:note.id,to:"更名.md"});
  await call(a,"PUT","/notes/file",{id:note.id,path:"更名.md",baseRev:note.rev,content:"新内容"});
  await a.context().setOffline(false);
  await sync(a);
  await sync(b);
  const moved=await call(b,"GET","/notes/file?id="+note.id);
  assert.equal(moved.note.path,"更名.md");
  assert.equal(moved.content,"新内容");
  console.log("binary conflict and rename with edit OK");
  await b.context().setOffline(true);
  await call(b,"PUT","/notes/file",{id:note.id,path:moved.note.path,baseRev:moved.note.rev,content:"离线修改保留"});
  await call(a,"DELETE","/notes/file?id="+note.id);
  await sync(a);
  await b.context().setOffline(false);
  await sync(b);
  await b.reload();
  await b.locator(".shell .main").waitFor();
  await sync(b);
  const recovery=await b.evaluate(async()=>{
    const {useReplica,backupDevice}=await import("/web/lib/personalSync.ts");
    return [useReplica.getState().recovery,(await (await backupDevice(true)).text()).includes("离线修改保留")];
  });
  assert.deepEqual(recovery,[1,true]);
  assert.ok(!(await dev.api("GET","/notes?since=0")).changes.some(m=>!m.deleted && m.path===moved.note.path));
  console.log("remote delete, offline draft, restart and recovery export OK");
  await dev.api("PUT","/notes/file",{path:"邮件/模拟清单.md",baseRev:0,content:"- [ ] 模拟后台任务"});
  await waitUntil(b, async()=>Object.values((await import("/web/lib/notes.ts")).useNotes.getState().notes).some(n=>n.path==="邮件/模拟清单.md"));
  await call(a,"POST",url+"/rows/delete",{ids:[row.id]});
  await sync(a);
  await sync(b);
  assert.equal((await call(b,"POST",url+"/query",{})).rows.length,0);
  await b.reload();
  await b.locator(".shell .main").waitFor();
  await sync(b);
  assert.equal((await call(b,"GET","/notes/tasks?all=1")).tasks.filter(t=>t.path==="邮件/模拟清单.md").length,1);
  console.log("server event, delete, reload OK");
}

// Exercise the production background WKWebView entry point against the local Worker.
// Only the Swift manifest persistence and message channel are simulated.
async function exerciseNative(browser,dev) {
  const embed=await startEmbedServer();
  const context=await browser.newContext();
  const page=await context.newPage();
  let state={sqlite:"",revision:"0",account:"tester",replica:"tester"};
  let catalog,commits=0;
  try {
    await page.exposeBinding("localBridge",async (_,m)=>{
      if (m.type!=="library")return;
      assert.equal(m.account,"tester");
      if(m.replicate) return dev.api("POST","/personal/tables",JSON.parse(m.replicate));
      if(m.sqlite) {
        assert.equal(m.revision,state.revision);
        assert.equal(Buffer.from(m.sqlite,"base64").toString("utf8",0,15),"SQLite format 3");
        catalog=JSON.parse(m.catalog);
        assert.ok(Object.keys(JSON.parse(m.definitions)).length>0);
        state={...state,sqlite:m.sqlite,revision:String(++commits)};
        return {};
      }
      return state;
    });
    await page.addInitScript(()=>{
      window.webkit={messageHandlers:{ardelva:{postMessage:async m=>{
        if(m.type==="finished") window.done=m.ok;
        if(m.type==="library") {
          try { window.ardelva.apiReply(m.id,200,JSON.stringify(await window.localBridge(m))); }
          catch(e) { window.ardelva.apiReply(m.id,409,"{}"); }
        }
      }}}};
    });
    await page.goto(embed.origin+"/replica.html");
    const run=()=>page.evaluate(async()=>{window.done=null; await window.ardelva.sync("tester"); return window.done;});
    assert.ok(await run());
    assert.ok(catalog.tables.some(t=>t.name==="试制记录"));
    assert.ok(await run());
    assert.equal(commits,1);
    const t=await dev.api("POST","/tables",{name:"后台目录同步"});
    assert.ok(await run());
    assert.ok(catalog.tables.some(x=>x.id===t.id));
    assert.equal(commits,2);
    console.log("embedded background table replication OK");
    // 表格页（tables.html）走同一个本机库：第一次读先同步，之后读和写都不等和服务器的那一趟。
    const editor=await context.newPage();
    let hold=null,replications=0;
    await editor.exposeBinding("localBridge",async (_,m)=>{
      if (m.type!=="library")return;
      if(m.replicate) { replications++; await hold; return dev.api("POST","/personal/tables",JSON.parse(m.replicate)); }
      if(m.sqlite) {
        assert.equal(m.revision,state.revision);
        state={...state,sqlite:m.sqlite,revision:String(++commits)};
        return {};
      }
      return state;
    });
    await editor.addInitScript(()=>{
      window.ardelvaInApp=true;
      window.webkit={messageHandlers:{ardelva:{postMessage:async m=>{
        if(m.type==="library") {
          try { window.ardelva.apiReply(m.id,200,JSON.stringify(await window.localBridge(m))); }
          catch(e) { window.ardelva.apiReply(m.id,409,"{}"); }
        }
      }}}};
    });
    await editor.goto(embed.origin+"/tables.html");
    const request=(method,path,body)=>editor.evaluate(async([method,path,body])=>{
      const res=await fetch("/api"+path,{method,headers:{"content-type":"application/json"},body:body&&JSON.stringify(body)});
      return res.json();
    },[method,path,body]);
    const table=catalog.tables.find(t=>t.name==="试制记录");
    await request("POST","/tables/"+table.id+"/query",{});
    assert.ok(replications>0);
    const column=table.columns.find(c=>c.type==="text");
    const row=(await request("POST","/tables/"+table.id+"/rows",{rows:[{[column.name]:"原值"}]})).rows[0];
    let release;
    hold=new Promise(resolve=>{release=resolve});
    const patch=text=>request("PATCH","/tables/"+table.id+"/rows",{rows:[{id:row.id,values:{[column.id]:text}}]});
    const started=replications;
    assert.equal((await patch("不等同步")).rows[0].values[column.id],"不等同步");
    // 同步已经发出去、卡在网络上：这时照样能读、能再改（同步不占表格请求的队列）
    for(let i=0;replications===started;i++){
      assert.ok(i<100,"后台同步没有开始");
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    const again=await request("POST","/tables/"+table.id+"/query",{});
    assert.equal(again.rows.find(r=>r.id===row.id).values[column.id],"不等同步");
    assert.equal((await patch("同步时又改")).rows[0].values[column.id],"同步时又改");
    release();
    hold=null;
    // 卡住的那次同步手里的库已经旧了：不能写回去盖掉后改的值，重新同步后服务器上是后改的值
    for(let i=0;;i++){
      if((await dev.api("POST","/tables/"+table.id+"/query",{})).rows.some(r=>r.values[column.id]==="同步时又改"))break;
      assert.ok(i<150,"改动没有同步到服务器");
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    const local=await request("POST","/tables/"+table.id+"/query",{});
    assert.equal(local.rows.find(r=>r.id===row.id).values[column.id],"同步时又改");
    console.log("embedded table editor reads and writes during replication OK");
  } finally {
    await context.close();
    await embed.close();
  }
}

async function exerciseOrder(p,dev) {
  const sync=()=>p.evaluate(async()=>(await import("/web/lib/personalSync.ts")).synchronize());
  const call=(method,path,body)=>p.evaluate(async args=>(await import("/web/lib/api.ts")).api(...args),[method,path,body]);
  await sync();
  await p.evaluate(async()=>{
    const {auth}=await import("/web/lib/api.ts");
    await new Promise(resolve=>{navigator.locks.request("ardelva.sync."+auth.userId,()=>new Promise(end=>{window.releaseSync=end; resolve();}));});
  });
  let n,t;
  const find=async(api)=>[
    (await api("GET","/notes?since=0")).changes.some(v=>v.id===n.id && !v.deleted),
    (await api("GET","/notes/tasks?all=1")).tasks.some(x=>x.raw.includes("验证先后顺序")),
    (await api("GET","/tables")).tables.some(x=>x.id===t.id)];
  try {
    n=(await call("PUT","/notes/file",{path:"同步顺序验证.md",baseRev:0,content:"A"})).note;
    await call("POST","/notes/tasks/add",{text:"验证先后顺序"});
    t=await call("POST","/tables",{name:"顺序验证",columns:[{name:"数量",type:"number"}]});
    await call("POST","/tables/"+t.id+"/rows",{rows:[{"数量":10}]});
    const local=await find(call), remote=await find(dev.api);
    console.log("sync paused: note/task/table",local,remote);
    assert.deepEqual(local,[true,true,true]);
    assert.deepEqual(remote,[false,false,false]);
  } finally { await p.evaluate(()=>window.releaseSync()); }
  await sync();
  const after=await find(dev.api);
  console.log("sync resumed",after);
  assert.deepEqual(after,[true,true,true]);
  assert.equal((await dev.api("POST","/tables/"+t.id+"/query",{})).rows[0].values[t.columns[0].id],10);

  // Pinning a newly written local file must not race the debounced upload.
  const fresh=(await call("PUT","/notes/file",{path:"立即置顶.md",baseRev:0,content:"pin"})).note;
  await p.evaluate(async id=>(await import("/web/lib/pins.ts")).usePins.getState().set({kind:"note",id},true),fresh.id);
  assert.ok((await dev.api("GET","/pins")).items.some(item=>item.id===fresh.id));
  console.log("pin after local creation OK");

  // Force a race between pressing "start meeting" and the replication pass.
  // The old id still exists, but its content is no longer what was selected.
  // Take the lock while no pass is running or scheduled: a pass already on the
  // network could pull the other device's edit before the command captures its input,
  // and its heartbeat would be mistaken for the command's own pass waiting below.
  await p.evaluate(async()=>{
    const {auth}=await import("/web/lib/api.ts");
    const {useReplica}=await import("/web/lib/personalSync.ts");
    while (useReplica.getState().phase!=="synced") await new Promise(resolve=>setTimeout(resolve,20));
    await new Promise(resolve=>{navigator.locks.request("ardelva.sync."+auth.userId,()=>new Promise(end=>{window.releaseSync=end; resolve();}));});
  });
  let sent=0;
  await p.route("**/api/meetings",route=>{
    if (route.request().method()!=="POST") return route.continue();
    sent++;
    return route.fulfill({status:500});
  });
  try {
    await p.evaluate(async id=>{
      const {api,auth}=await import("/web/lib/api.ts");
      const {withLibrary}=await import("/web/lib/device.ts");
      window.result=api("POST","/meetings",{noteId:id}).then(()=>200,e=>e.status);
      // The command reads the selected version from the device library first. A read
      // queued behind it returns after that one, so the edit below cannot be captured.
      await withLibrary(auth.userId,store=>store.read("sqlite"));
    },n.id);
    // The command (or a pass it joined) now waits for the lease held above.
    await waitUntil(p, async()=> (await navigator.locks.query()).pending.some(v=>v.name.startsWith("ardelva.sync.")));
    const {note}=await dev.api("GET","/notes/file?id="+n.id);
    await dev.api("PUT","/notes/file",{id:n.id,path:n.path,content:"other device",baseRev:note.rev});
  } finally { await p.evaluate(()=>window.releaseSync()); }
  assert.equal(await p.evaluate(()=>window.result),409);
  assert.equal(sent,0);
  await p.unroute("**/api/meetings");
  console.log("changed input blocked before meeting creation OK");

  // 一次同步已经读过服务器、还没写回时按「开始会议」，之后别的设备改了这篇：
  // 不能沿用那次同步的旧结果放行（同步的网络请求在锁外进行，上面那段测不到这种时序）。
  let held=false, release;
  const gate=new Promise(resolve=>{release=resolve;});
  await p.route(/\/api\/notes\?/,async route=>{
    if (held) return route.continue();
    held=true;
    const stale=await route.fetch();
    await gate;
    return route.fulfill({response:stale});
  });
  let late=0;
  await p.route("**/api/meetings",route=>{
    if (route.request().method()!=="POST") return route.continue();
    late++;
    return route.fulfill({status:500});
  });
  muted.add(p); // 推送晚到时，正在进行的同步不会再补一轮
  try {
    await p.evaluate(async()=>{
      const {synchronize}=await import("/web/lib/personalSync.ts");
      window.background=synchronize().catch(()=>{});
    });
    for (let i=0; !held; i++) { assert.ok(i<200,"后台同步没有去读服务器"); await new Promise(r=>setTimeout(r,50)); }
    await p.evaluate(async id=>{
      const {api}=await import("/web/lib/api.ts");
      window.lateResult=api("POST","/meetings",{noteId:id}).then(()=>200,e=>e.status);
    },n.id);
    const {note}=await dev.api("GET","/notes/file?id="+n.id);
    await dev.api("PUT","/notes/file",{id:n.id,path:n.path,content:"third device",baseRev:note.rev});
  } finally { release(); }
  try {
    assert.equal(await p.evaluate(()=>window.lateResult),409);
    assert.equal(late,0);
    await p.evaluate(()=>window.background);
  } finally { muted.delete(p); }
  await p.evaluate(async()=>(await import("/web/lib/personalSync.ts")).synchronize());
  await p.unroute(/\/api\/notes\?/);
  await p.unroute("**/api/meetings");
  console.log("in-flight sync is not reused for a later command OK");
}
