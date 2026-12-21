import {test} from "node:test";
import assert from "node:assert/strict";
import {fakeSql} from "./memory-helpers";
import {Spaces} from "../src/org/spaces";
import {withNoteIcon} from "../src/notes/icons";
function setup(){
  const db=fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT); CREATE TABLE groups(id TEXT PRIMARY KEY,name TEXT); CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','所有者','active'),('reader','读者','active'),('outsider','其他成员','active')");
  const spaces=new Spaces(db,()=>{},true);
  db.exec("INSERT INTO spaces VALUES('room','工作区','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('room','u:reader','reader')");
  const call=(actor:string,method:string,op:string,body={})=>spaces.run(actor,method,["spaces","room",...op.split("/")],body) as any;
  const {id}=call("owner","POST","create",{kind:"note",title:"项目/检查",text:"正文"});
  return {db,spaces,call,id};
}
test("enterprise pins are per member, keep current metadata and filter revoked access",()=>{
  const {db,spaces,call,id}=setup();
  call("reader","POST","pin/"+id,{pinned:true});
  const pins=(who:string)=>(spaces.run(who,"GET",["spaces","pins"],{}) as any).items;
  assert.equal(pins("reader").length,1);
  assert.equal(pins("owner").length,0);
  call("owner","POST","rename/"+id,{rev:1,title:"新位置/检查"});
  assert.equal(pins("reader")[0].title,"新位置/检查");
  assert.throws(()=>call("outsider","POST","pin/"+id,{pinned:true}),{status:404});
  db.exec("DELETE FROM space_grants WHERE subject='u:reader'");
  assert.equal(pins("reader").length,0);
});
test("icon uses personal-library Markdown and readers cannot change it",()=>{
  const {call,id}=setup();
  const text=withNoteIcon("正文","🚀");
  call("owner","POST","save/"+id,{rev:1,text});
  const detail=call("reader","GET","detail/"+id);
  assert.equal(detail.icon,"🚀");
  assert.equal(detail.text,text);
  assert.throws(()=>call("reader","POST","save/"+id,{rev:2,text:withNoteIcon(text,"star")}),{status:403});
  const listed=call("reader","GET","").items.find((i:any)=>i.id===id);
  assert.equal(listed.icon,"🚀");
});
test("direct document grantees can pin without obtaining folder access",()=>{
  const {db,spaces,call,id}=setup();
  db.exec("INSERT INTO document_access VALUES(?,1,0)",id);
  db.exec("INSERT INTO document_grants VALUES(?,'u:outsider','reader')",id);
  call("outsider","POST","pin/"+id,{pinned:true});
  const pins=spaces.run("outsider","GET",["spaces","pins"],{}) as any;
  assert.equal(pins.items[0].id,id);
  assert.throws(()=>call("outsider","GET",""),{status:404});
  call("outsider","POST","pin/"+id,{pinned:false});
  assert.equal((spaces.run("outsider","GET",["spaces","pins"],{}) as any).items.length,0);
});

test("万条讨论按 50 条翻页，跨页引用保留，翻页时复查权限",()=>{
  const {db,call,id}=setup();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO space_comments(item,id,author,text,created,reply,resolved,ai)
    SELECT ?,'c'||i,'owner','正文'||i,10,CASE WHEN i=10000 THEN 'c1' END,0,0 FROM n`,id);
  const first=call("reader","GET","detail/"+id);
  assert.equal(first.commentCount,10000);
  assert.equal(first.comments.length,50);
  assert.equal(first.comments.at(-1).quoted,"正文1");
  const next={commentsBefore:first.commentsBefore};
  const second=call("reader","GET","detail/"+id,next);
  assert.equal(second.comments.at(-1).id,"c9950");
  assert.equal(second.text,undefined);
  db.exec("DELETE FROM space_grants WHERE subject='u:reader'");
  assert.throws(()=>call("reader","GET","detail/"+id,next),{status:404});
});

test("附件按文档目录命名，继承权限，旧链接按当前可见版本归组",()=>{
  const {db,spaces,call,id}=setup();
  db.exec("CREATE TABLE IF NOT EXISTS pending_space_files(id TEXT PRIMARY KEY, created INTEGER)");
  const add=(key:string,title:string,source?:string)=>spaces.run("owner","POST",["spaces","room","create"],
    {kind:"file",title,attachmentSource:source},false,false,false,{id:key,size:3}) as {title:string};
  add("legacy","old.png");
  assert.equal(add("logo","logo.png",id).title,"项目/logo.png");
  assert.equal(add("copy","logo.png",id).title,"项目/logo (2).png");
  assert.throws(()=>add("bad","other/logo.png",id));
  const text="![[old.png]] [[项目/logo.png|图标]] ![[old.png]] `[[项目/logo (2).png]]`";
  call("owner","POST","save/"+id,{rev:1,text});
  const list=(user:string)=>call(user,"GET","",{page:true}).items;
  assert.deepEqual(list("reader").find((i:any)=>i.id===id).attachmentIds,["legacy","logo"]);
  assert.deepEqual(list("reader").find((i:any)=>i.id===id).ownedAttachmentIds.sort(),["copy","logo"]);
  assert.equal(list("reader").find((i:any)=>i.id==="logo").attachmentSource,undefined);
  const linked=call("owner","POST","create",{kind:"note",title:"链接",text:"[[项目/logo.png]]"});
  assert.equal(list("reader").find((i:any)=>i.id===linked.id).ownedAttachmentIds,undefined);
  db.exec("INSERT INTO document_access VALUES('logo',1,0)");
  assert.deepEqual(list("reader").find((i:any)=>i.id===id).ownedAttachmentIds,["copy"]);
  assert.deepEqual(list("reader").find((i:any)=>i.id===id).attachmentIds,["legacy"]);
  db.exec("INSERT INTO document_access VALUES(?,1,0)",id);
  add("restricted","restricted.txt",id);
  assert.ok(!list("reader").some((i:any)=>i.id==="restricted"));
  assert.throws(()=>call("reader","POST","delete/legacy",{rev:1,onlyIfUnused:true}),{status:403});
  assert.equal(call("owner","POST","delete/legacy",{rev:1,onlyIfUnused:true}).retained,true);
  call("owner","POST","save/"+id,{rev:2,text:"已移除"});
  const other=call("owner","POST","create",{kind:"note",title:"另一篇",text:"![图](old.png)"});
  assert.equal(call("owner","POST","delete/legacy",{rev:1,onlyIfUnused:true}).retained,true);
  call("owner","POST","save/"+other.id,{rev:1,text:"[示例](https://example.org/old.png)"});
  call("owner","POST","delete/legacy",{rev:1,onlyIfUnused:true});
  assert.ok(list("owner").find((i:any)=>i.id==="legacy").deleted);
});
