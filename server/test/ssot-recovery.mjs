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
