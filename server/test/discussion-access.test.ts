// All identities, labels and simulated model answers in this file are synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Spaces } from "../src/org/spaces";
import { SpaceError } from "../src/org/spaceError";
import { fakeSql } from "./memory-helpers";

const denied = (status:number) => (err:unknown) => err instanceof SpaceError && err.status===status;
function fixture() {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','甲','active'),('peer','乙','active'),('other','丙','active')");
  const open = () => new Spaces(db,()=>{},true);
  let spaces = open();
  db.exec("INSERT INTO spaces VALUES('space','研发','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('space','u:peer','commenter')");
  const call = (op:string,id:string,body:Record<string,unknown>={},actor="owner",method="POST") =>
    spaces.run(actor,method,["spaces","space",op,id],body,["context","answer","evidence"].includes(op)) as any;
  const create = (kind:string,title:string,text="") => call("create","",{kind,title,text}).id as string;
  const chat = create("chat","设计讨论");
  const context = (sources:string[]=[]) => call("context",chat,{text:"青旗测试",sources});
  const answer = (input:ReturnType<typeof context>,answer:string) =>
    call("answer",chat,{text:"提问",answer,version:input.version,sourceRevisions:input.sourceRevisions});
  const read = (op="detail",actor="peer",params={}) => call(op,chat,params,actor,"GET");
  const search = (query:string) => call("search","",{query},"peer").some((item:any)=>item.id===chat);
  return {db,chat,call,create,context,answer,read,search,restart:()=>{spaces=open();}};
}

test("审批绑定版本，恢复必须重审，旧版缺批准记录时保留原文并退出选材",()=>{
  const {db,chat,create,context,call,restart} = fixture();
  const id = create("memory","青旗","合成正文");
  const load = () => call("detail",id,{},"owner","GET");
  call("approve",id,{rev:1});
  assert.equal(load().approvedRev,2);
  assert.equal(load().approvedBy,"owner");
  db.exec("UPDATE space_items SET extra=json_remove(extra,'$.approvedRev','$.approvedBy') WHERE id=?",id);
  restart();
  assert.deepEqual(context().sourceRevisions,[[id,2]]);
  call("delete",id,{rev:2});
  call("restore",id,{rev:3});
  assert.equal(load().approved,false);
  assert.deepEqual(context().sourceRevisions,[]);
  assert.throws(()=>call("evidence",chat,{mode:"knowledge",question:"青旗",sources:[{space:"space",id}]}),denied(403));
  // Simulate a legacy restore whose metadata retained approved=true at rev 4.
  db.exec("UPDATE space_items SET extra=? WHERE id=?",JSON.stringify({approved:true}),id);
  restart();
  restart();
  assert.equal(load().reviewRequired,true);
  assert.equal(load().approved,false);
  assert.equal(load().text,"合成正文");
  assert.deepEqual(context().sourceRevisions,[]);
  call("approve",id,{rev:4});
  assert.equal(load().approvedRev,5);
  assert.equal(load().reviewRequired,undefined);
  assert.deepEqual(context().sourceRevisions,[[id,5]]);
});

test("直接授权讨论不能附加空间证据，授权在模型等待期间改变时拒绝发布",()=>{
  const {create,context,call,chat,answer,read} = fixture();
  const id = create("memory","青旗","ASTRA21");
  call("approve",id,{rev:1});
  const before = context();
  answer(before,"ASTRA21");
  assert.equal(read().commentCount,2);
  call("documentAccess",chat,{version:0,inherit:true,rules:[{subject:"u:other",role:"reader"}]});
  assert.throws(()=>answer(before,"迟到的回答"),denied(409));
  assert.deepEqual(context().sourceRevisions,[]);
  assert.doesNotMatch(JSON.stringify(read("detail","other")),/ASTRA21/);
  assert.doesNotMatch(JSON.stringify(context()),/ASTRA21/);
});

test("撤批后讨论、引用、活动、搜索、导出和再次选材统一复核，既有原文保留",()=>{
  const {db,chat,create,context,answer,read,call,search,restart} = fixture();
  const id = create("memory","青旗","MEM258");
  call("approve",id,{rev:1});
  const before = context();
  answer(before,"MEM258");
  const parent = read().comments.at(-1).id;
  call("comment",chat,{text:"收到",reply:parent});
  assert.match(read().comments.at(-1).quoted,/MEM258/);
  assert.equal(search("MEM258"),true);
  assert.match(JSON.stringify(call("activity",chat,{},"peer")),/MEM258/);
  assert.match(read("descriptor").content,/MEM258/);
  call("approve",id,{rev:2});
  assert.throws(()=>answer(before,"迟到的回答"),denied(409));
  restart();
  assert.equal(search("MEM258"),false);
  for (const result of [read(),read("item"),call("activity",chat,{},"peer"),read("descriptor"),context(),
    read("detail","peer",{commentsBefore:500})]) assert.doesNotMatch(JSON.stringify(result),/MEM258/);
  assert.equal(read().commentCount,2);
  assert.equal(read().comments.at(-1).quoted,null);
  assert.throws(()=>call("comment",chat,{text:"引用",reply:parent}),denied(404));
  assert.equal(db.exec("SELECT id FROM space_comments WHERE id=?",parent).toArray().length,1);
  call("approve",id,{rev:3});
  assert.equal(search("MEM258"),false);
});

test("依赖穿透二次提问，撤权后重新授权不会恢复旧回答",()=>{
  const {create,call,context,answer,search,read} = fixture();
  const id = create("note","显式来源","NEBULA37");
  answer(context([id]),"NEBULA37");
  const next = context();
  assert.deepEqual(next.sources,[]);
  assert.deepEqual(next.sourceRevisions,[[id,1]]);
  answer(next,"FROST42");
  assert.equal(search("FROST42"),true);
  call("documentAccess",id,{version:0,inherit:false,rules:[]});
  assert.deepEqual(context([id]).sources,[]);
  assert.equal(search("NEBULA37"),false);
  assert.equal(search("FROST42"),false);
  assert.throws(()=>answer(next,"迟到的回答"),denied(409));
  call("documentAccess",id,{version:1,inherit:true,rules:[]});
  assert.equal(read().commentCount,2);
  assert.deepEqual(context().sourceRevisions,[]);
  assert.throws(()=>answer(next,"重新授权后仍是旧版本"),denied(409));
  const fresh = context([id]);
  assert.deepEqual(fresh.sourceRevisions,[[id,1,2]]);
  answer(fresh,"新结论572");
  assert.equal(search("新结论572"),true);
});

test("没有来源映射的旧 AI 评论不再展示，来源为空的新回答仍可用",()=>{
  const {db,chat,context,read,answer,search} = fixture();
  db.exec("INSERT INTO space_comments VALUES(?,'legacy','owner','MOSS233',0,'','',0,1)",chat);
  assert.equal(read().commentCount,0);
  assert.equal(search("MOSS233"),false);
  assert.deepEqual(context().thread,[]);
  answer(context(),"ORBIT301");
  assert.equal(search("ORBIT301"),true);
  assert.equal(read().commentCount,2);
});
