import { test } from "node:test";
import assert from "node:assert/strict";
import { KnowledgeHistory, type KnowledgeTurn, type KnowledgeContext } from "../src/org/knowledgeHistory";
import { fakeSql } from "./memory-helpers";
const turn = (id:string,session="session"): KnowledgeTurn => ({id,session,created:123,
  question:"问题 "+id,scope:"current",rooms:[],state:"pending"});
const context: KnowledgeContext = {scope:"config-and-room",sources:[],turns:[{round:1,question:"问题",answer:"回答"}]};

test("history survives a new repository instance and isolates organizations and rooms",()=>{
  const db=fakeSql();const history=new KnowledgeHistory(db);
  history.start("org","room",turn("one"));
  history.finish("one",{...turn("one"),state:"complete",result:{answer:"完整回答".repeat(2000),sources:[],methods:[],partial:false,previous:"one"}},context);
  const restored=new KnowledgeHistory(db);
  assert.equal(restored.list("org","room").turns[0].result?.answer.length,8000);
  assert.equal(restored.previous("org","room","one")?.session,"session");
  assert.deepEqual(restored.previous("org","room","one")?.context,context);
  assert.equal(restored.previous("other","room","one"),undefined);
  assert.equal(restored.previous("org","other","one"),undefined);
  assert.deepEqual(restored.list("other","room").turns,[]);
});

test("pagination retains every interaction even when timestamps match; new sessions preserve old history",()=>{
  const history=new KnowledgeHistory(fakeSql());
  for(let i=0;i<205;i++)history.start("org","room",turn(String(i),i<150?"old":"new"));
  const first=history.list("org","room"),second=history.list("org","room",first.before!),third=history.list("org","room",second.before!);
  const all=[...first.turns,...second.turns,...third.turns];
  assert.equal(all.length,205);assert.equal(new Set(all.map(row=>row.id)).size,205);
  assert.equal(third.before,null);assert.equal(all.at(-1)?.session,"old");
  history.finish("204",{...turn("204","new"),state:"interrupted"});
  assert.equal(history.list("org","room").turns[0].state,"interrupted");
  assert.equal(history.previous("org","room","204"),undefined);
});

import { historyDependencies, visibleTurns } from "../src/org/historyAccess";
test("history page hides revoked, stale, unapproved and unknown dependencies without sharing text",()=>{
  const db=fakeSql();
  db.exec("CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,title TEXT,rev INTEGER,deleted INTEGER,kind TEXT,extra TEXT)");
  db.exec("INSERT INTO space_items VALUES('a','room','A',1,0,'note','{}'),('b','other','B',2,0,'memory','{\"approved\":1}')");
  const source=(id:string,space:string,rev:number)=>({id,space,rev,part:0,room:space,title:"PRIVATE TITLE"});
  const sources=[source("a","room",1),source("b","other",2)];
  const first:KnowledgeTurn={...turn("ok"),state:"complete",
    result:{answer:"PRIVATE ANSWER",sources,methods:[],partial:false}};
  const refs=historyDependencies([first,{...first,result:undefined},{...first,result:{...first.result!,sources:sources.slice(0,1)}}]);
  assert.doesNotMatch(JSON.stringify(refs),/PRIVATE|问题/);
  const allowed=["room","other"];
  assert.deepEqual(visibleTurns(db,refs,allowed,[]),[true,false,true]);
  assert.deepEqual(visibleTurns(db,refs,["room"],[]),[false,false,true]);
  assert.deepEqual(visibleTurns(db,refs,allowed,["b"]),[false,false,true]);
  db.exec("UPDATE space_items SET extra='{}' WHERE id='b'");
  assert.deepEqual(visibleTurns(db,refs,allowed,[]),[false,false,true]);
  db.exec("UPDATE space_items SET rev=2 WHERE id='a'");
  assert.deepEqual(visibleTurns(db,refs,allowed,[]),[false,false,false]);
});

import { dailyPackScope, packScope, resolvePacks } from "../src/org/packScope";
import catalog from "../src/org/knowledgeCatalog.json";

test("daily pack selection applies only to deliberate message prefixes and installed packs",()=>{
  const all=catalog.categories.map(p=>({...p,entries:[],example:""}));
  const pick=(text:string)=>resolvePacks(packScope(text)!,all).map(p=>p.id);
  assert.equal(packScope("请联系 @中国古典文学"),undefined);
  assert.equal(packScope("@P09example"),undefined);
  assert.deepEqual(pick("@中国古典文学 @P09 @Geography & Travel 杜甫"),["09","10"]);
  assert.deepEqual(pick("@自动匹配：易隐与卜筮正宗"),["08"]);
  assert.deepEqual(pick("@自动匹配 把苏轼的词列出来"),["09"]);
  assert.deepEqual(pick("@自动匹配 岳飞和苏轼相同的词牌"),["09"]);
  assert.deepEqual(pick("@自动匹配 岳飛的詞有哪些？"),["09"]);
  assert.deepEqual(pick("@auto 营养和食品热量"),["11"]);
  assert.deepEqual(pick("@个人库 @公共库"),[]);
  assert.equal(pick("@public search").length,11);
  assert.throws(()=>pick("@auto hello"));
  assert.throws(()=>resolvePacks(packScope("@P01 @P09 史记")!,all.slice(1)));
});

test("a home journal reference preserves the pack prefix without changing editor or scheduled prompts",()=>{
  const text="@中国古典文学 请查询《全宋詞》的 Poems 数据表，分别统计岳飞和苏轼使用的词牌";
  const note={id:"daily",path:"daily.md"};
  const home={source:"home",output:"answer",note} as const;
  assert.deepEqual(dailyPackScope({text,context:home},"user")?.ids,["09"]);
  assert.deepEqual(dailyPackScope({text,context:{...home,revisions:{daily:3}}},"user")?.ids,["09"]);
  assert.equal(dailyPackScope({text,context:{...home,revisions:{other:3}}},"user"),undefined);
  assert.equal(dailyPackScope({text:"@个人库 资料",context:home},"user")?.mode,"personal");
  assert.equal(dailyPackScope({text:"今天的手帐",context:home},"user"),undefined);
  assert.equal(dailyPackScope({text,context:{note}},"user"),undefined);
  assert.equal(dailyPackScope({text,context:{...home,selection:"段落"}},"user"),undefined);
  assert.equal(dailyPackScope({text,context:{...home,output:"note"}},"user"),undefined);
  assert.equal(dailyPackScope({text,context:home},"scheduled"),undefined);
});
