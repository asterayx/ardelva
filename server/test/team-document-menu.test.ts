import {test} from "node:test";
import assert from "node:assert/strict";
import {fakeSql} from "./memory-helpers";
import {Spaces} from "../src/org/spaces";
import {withNoteIcon} from "../src/notes/icons";
function setup(){
  const db=fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT); CREATE TABLE groups(id TEXT PRIMARY KEY); CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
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
