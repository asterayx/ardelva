import assert from "node:assert/strict";
import {startDevServer,launchBrowser} from "./embed/host.mjs";

const dev=await startDevServer(19504,"test-ssot",{},"PERSONAL_STORAGE=sync\n");
let browser;
try{
browser=await launchBrowser();
const p=await browser.newPage({locale:"zh-CN"});
p.setDefaultTimeout(30000);
await p.goto(dev.base+"/notes");
await p.getByPlaceholder("访问令牌").fill(dev.token);
await p.getByRole("button",{name:"进入",exact:true}).click();
await p.locator(".shell .main").waitFor();
const result=await p.evaluate(async()=>{
  const {auth,api}=await import("/web/lib/api.ts");
  const {synchronize,useReplica}=await import("/web/lib/personalSync.ts");
  const {engine,sqlAdapter,withLibrary}=await import("/web/lib/device.ts");
  const sqlCount=async id=>withLibrary(auth.userId,async store=>{
    const SQL=await engine;
    const db=new SQL.Database(await store.read("sqlite"));
    try{return sqlAdapter(db).exec("select count(*) n from note_trash where id=?",id).one().n}finally{db.close()}
  });
  await synchronize();
  let release;
  await new Promise(resolve=>{navigator.locks.request("ardelva.sync."+auth.userId,()=>new Promise(end=>{release=end;resolve();}));});
  const id=(await api("PUT","/notes/file",{path:"deleted-before-first-upload.md",content:"recover my local draft",baseRev:0})).note.id;
  await api("DELETE","/notes/file?id="+id);
  const before=await sqlCount(id);
  release();
  await synchronize();
  const draft=await withLibrary(auth.userId,async store=>{
    const SQL=await engine;
    const db=new SQL.Database(await store.read("sqlite"));
    try {
      const {k}=sqlAdapter(db).exec("SELECT k FROM notes_meta WHERE k LIKE 'recovery/%'").one();
      return await (await store.read(k)).text();
    } finally { db.close() }
  });
  return {draft,id,before,after:await sqlCount(id),status:useReplica.getState().phase,recovery:useReplica.getState().recovery};
});
const trash=await dev.api("GET","/notes/trash");
assert.equal(result.before,1);
assert.equal(result.after,0);
assert.equal(result.recovery,1);
assert.equal(result.draft,"recover my local draft");
assert.equal(trash.entries.some(e=>e.items.some(i=>i.id===result.id)),false);
console.log("SSOT pre-upload deletion retained locally",result.status);
await p.getByRole("button",{name:/^本机恢复稿/}).first().click();
const dialog=p.getByRole("dialog",{name:"本机恢复稿"});
await dialog.getByText("recover my local draft").waitFor();
await dialog.getByRole("button",{name:"另存为新文件"}).click();
await dialog.getByRole("status").waitFor();
const copy=await p.evaluate(async()=>{
  const {synchronize,recoveryItems}=await import("/web/lib/personalSync.ts");
  await synchronize();
  return (await recoveryItems()).length;
});
assert.equal(copy,1,"另存不得自动删除恢复稿");
const restored=(await dev.api("GET","/notes")).changes.find(n=>n.path.startsWith("deleted-before-first-upload-"));
assert.ok(restored && restored.id!==result.id);
assert.equal((await dev.api("GET","/notes/file?id="+restored.id)).content,result.draft);
await dialog.getByRole("button",{name:"删除恢复稿"}).click();
const confirm1=p.getByRole("dialog",{name:"永久删除这份本机恢复稿？此操作无法撤销。"});
await confirm1.getByRole("button",{name:"取消"}).click();
await confirm1.waitFor({state:"detached"});
await dialog.getByText("recover my local draft").waitFor();
await dialog.getByRole("button",{name:"删除恢复稿"}).click();
const confirm2=p.getByRole("dialog",{name:"永久删除这份本机恢复稿？此操作无法撤销。"});
await confirm2.getByRole("button",{name:"删除"}).click();
await dialog.waitFor({state:"detached"});
assert.equal(await p.evaluate(async()=> (await (await import("/web/lib/personalSync.ts")).recoveryItems()).length),0);
console.log("SSOT recovery preview, save as, cancel and confirmed cleanup OK");
const source=await p.evaluate(async()=>{
  const {api}=await import("/web/lib/api.ts");
  const {Tables,tableSource}=await import("/web/lib/tables.ts");
  const table=await api("POST","/tables",{name:"采购",columns:[{name:"品名",type:"text"}]});
  const before=await Tables.query(table.id,{});
  const confirmed=await tableSource(table.id,table.views[0],[],before.seq);
  await api("POST","/tables/"+table.id+"/rows",{rows:[{品名:"旧选区之后的新值"}]});
  const stale=await tableSource(table.id,table.views[0],[],before.seq).then(()=>false,e=>e.status===409);
  return {confirmed,stale};
});
assert.ok(Number.isSafeInteger(source.confirmed));
assert.ok(source.stale);
console.log("SSOT stale table input rejected");
} finally { dev.stop(); await browser?.close() }
