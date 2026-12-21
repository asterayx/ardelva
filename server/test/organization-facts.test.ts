import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeSql } from "./memory-helpers";
import { Spaces } from "../src/org/spaces";
import { SpaceError } from "../src/org/spaceError";
import { candidates } from "../src/org/knowledge";
import { initKnowledge } from "../src/org/knowledgeIndex";
import { visibleTurns } from "../src/org/historyAccess";

function setup() {
  const db=fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','负责人','active'),('reviewer','乙','active')");
  const svc=new Spaces(db,()=>{},true);
  initKnowledge(db);
  db.exec("INSERT INTO spaces VALUES('a','综合','owner',0,1),('b','其他','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('a','u:reviewer','editor')");
  const run=(op:string,id:string,data:Record<string,unknown>={},actor="owner",space="a")=>
    svc.run(actor,op==="detail"?"GET":"POST",["spaces",space,op,id],data,
      ["evidence","answer","context"].includes(op)) as any;
  const chat=run("create","",{kind:"chat",title:"合成讨论"}).id;
  const add=(title:string,extra:Record<string,unknown>={},space="a")=>run("create","",{
    title,kind:"memory",text:"秋菊样例 "+title,...extra},"owner",space).id as string;
  const context=()=>run("context",chat,{text:"秋菊"});
  const evidence=(id:string)=>run("evidence",chat,{mode:"knowledge",question:"秋菊",sources:[{space:"a",id}]});
  const answer=(source:ReturnType<typeof context>)=>run("answer",chat,{
    text:"问题",answer:"合成回答",sourceRevisions:source.sourceRevisions,version:source.version});
  const check=(id:string,rev:number,available:boolean)=>{
    assert.equal(context().sourceRevisions.some(([key,v]:[string,number])=>key===id&&rev===v),available);
    assert.equal(candidates(db,["a"],"秋菊").docs.some(d=>d.id===id&&d.rev===rev),available);
    if(available)assert.equal(evidence(id).sources[0].version,rev);
    else assert.throws(()=>evidence(id),status(403));
    assert.deepEqual(visibleTurns(db,[[[id,"a",rev]]],["a"],[]),[available]);
  };
  return {db,run,chat,add,context,answer,check};
}
const status=(code:number)=>(e:unknown)=>e instanceof SpaceError&&e.status===code;

test("合成组织事实按毫秒生效，过期后退出三路选材、组织归档和既有回答",async()=>{
  const {add,run,answer,context,chat,check}=setup();
  const future=add("未来",{factType:"experience",effectiveFrom:Date.now()+86400000});
  run("approve",future,{rev:1});
  check(future,2,false);
  const deadline=Date.now()+3000;
  const id=add("时效",{factType:"decision",effectiveFrom:1,effectiveUntil:deadline});
  run("approve",id,{rev:1});
  check(id,2,true);
  const before=context();
  answer(before);
  assert.equal(run("detail",chat).commentCount,2);
  await new Promise(resolve=>setTimeout(resolve,Math.max(1,deadline-Date.now()+20)));
  check(id,2,false);
  assert.throws(()=>answer(before),status(409));
  assert.equal(run("detail",chat).commentCount,1);
  assert.equal(run("detail",id).text,"秋菊样例 时效");
  assert.equal(run("detail",id).approved,true); // Approval and temporal applicability differ.
});

test("分类、有效期和签署人只按服务端允许的字段和版本管理",()=>{
  const {db,add,run,check}=setup();
  for(const bad of [{factType:"unknown"},{effectiveFrom:"1"},{effectiveFrom:2,effectiveUntil:2},{effectiveUntil:-1}])
    assert.throws(()=>add("无效",bad),status(400));
  const id=add("分类",{factType:"rule",effectiveFrom:1,approved:true,approvedBy:"fake",approvedRev:1});
  check(id,1,false);
  run("approve",id,{rev:1});
  const detail=run("detail",id);
  assert.equal(detail.approvedBy,"owner");
  assert.equal(detail.approvedRev,2);
  assert.equal(detail.factType,"rule");
  db.exec("UPDATE space_items SET extra=json_set(extra,'$.approvedRev',1) WHERE id=?",id);
  check(id,2,false);
  run("save",id,{rev:2,text:"旧端编辑"});
  assert.equal(run("detail",id).factType,"rule");
  assert.equal(run("detail",id).effectiveFrom,1);
  check(id,3,false);
  run("save",id,{rev:3,text:"新端编辑",effectiveFrom:null,factType:"fact"});
  assert.equal(run("detail",id).effectiveFrom,undefined);
});

test("替代仅在独立确认后撤销指定旧修订，草案和过期确认不影响当前决定",()=>{
  const {add,run,context,answer,chat,check}=setup();
  const old=add("原决定");
  run("approve",old,{rev:1});
  answer(context());
  const supersedes={id:old,rev:2};
  const replacement=add("新决定",{supersedes});
  const concurrent=add("另一提议",{supersedes});
  check(old,2,true);
  check(replacement,1,false);
  assert.throws(()=>run("approve",replacement,{rev:1}),status(409));
  assert.throws(()=>run("approve",replacement,{rev:1,confirmSupersedes:supersedes},"reviewer"),status(403));
  check(old,2,true);
  run("approve",replacement,{rev:1,confirmSupersedes:supersedes});
  check(old,2,false);
  check(replacement,2,true);
  assert.equal(run("detail",chat).commentCount,1);
  assert.equal(run("detail",old).rev,3);
  assert.equal(run("detail",old).approved,false);
  assert.equal(run("detail",replacement).supersessionRev,2);
  assert.throws(()=>run("approve",concurrent,{rev:1,confirmSupersedes:supersedes}),status(409));
  run("approve",replacement,{rev:2});
  check(old,3,false);
  run("approve",replacement,{rev:3});
  assert.equal(run("detail",old).rev,3);
  check(replacement,4,true);
});

test("禁止跨空间、不同受众或未生效的替代",()=>{
  const {add,run,check}=setup();
  const old=add("原规则");
  run("approve",old,{rev:1});
  const supersedes={id:old,rev:2};
  assert.throws(()=>add("跨空间",{supersedes},"b"),status(409));
  const future=add("未来规则",{supersedes,effectiveFrom:Date.now()+86400000});
  assert.throws(()=>run("approve",future,{rev:1,confirmSupersedes:supersedes}),status(409));
  const limited=add("局部",{supersedes});
  run("documentAccess",limited,{version:0,inherit:false,rules:[]});
  assert.throws(()=>run("approve",limited,{rev:1,confirmSupersedes:supersedes}),status(409));
  check(old,2,true);
  run("documentAccess",old,{version:0,inherit:false,rules:[]});
  assert.throws(()=>add("撤权后",{supersedes}),status(409));
});

test("原文已删除的提议可由管理员显式解除，不泄露被删除条目",()=>{
  const {add,run,check}=setup();
  const old=add("原决定");
  run("approve",old,{rev:1});
  const next=add("提议",{supersedes:{id:old,rev:2}});
  run("delete",old,{rev:2});
  const draft=run("detail",next);
  assert.equal(draft.unavailablePredecessor,true);
  assert.equal(draft.supersedes,undefined);
  assert.equal(run("detail",next,{},"reviewer").unavailablePredecessor,undefined);
  assert.throws(()=>run("approve",next,{rev:1}),status(409));
  run("save",next,{rev:1,text:draft.text,supersedes:null});
  assert.equal(run("detail",next).unavailablePredecessor,undefined);
  run("approve",next,{rev:2});
  check(next,3,true);
});
