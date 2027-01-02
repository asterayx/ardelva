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

import { spaceReadTool } from "../src/org/spaceAssistant";
import { readPassage } from "../src/org/knowledgeRead";

test("space assistant fixes scope outside model arguments and reads only authorized current text", async()=>{
  const db=fakeSql();
  db.exec("CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER)");
  db.exec("CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,title TEXT,rev INTEGER,deleted INTEGER,kind TEXT,extra TEXT)");
  db.exec("CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT)");
  db.exec("INSERT INTO spaces VALUES('a','A',0),('b','B',0)");
  db.exec("INSERT INTO space_items VALUES('d','a','Doc',2,0,'note','{}'),('e','b','Other',1,0,'note','{}')");
  db.exec("INSERT INTO space_versions VALUES('d',1,'obsolete'),('d',2,?),('e',1,'secret')","文".repeat(6000)+"结尾");
  assert.equal(readPassage(db,["a"],[],"d",6000)?.text,"结尾");
  assert.equal(readPassage(db,["a"],["d"],"d"),undefined);
  assert.equal(readPassage(db,["a"],[],"e"),undefined);
  const received:unknown[]=[];
  const tool=spaceReadTool("org","a",true,async body=>{received.push(body);return {sources:[]};});
  for(const request of [{scope:"all"},{rooms:["b"]},{org:"other"},{analytics:'{"space":"b","list":true}'}])
    assert.match(await tool.read({query:"query",...request}),/仅可查询当前空间/);
  assert.equal(received.length,0);
  await tool.read({query:"query",readId:"d",userId:"admin",configRev:99,historySources:["e"]});
  assert.deepEqual(received,[{text:"query",readId:"d",offset:undefined,analytics:undefined}]);
});

test("snapshot history requires a live role and revision proof independent of text index eligibility",()=>{
  const db=fakeSql();
  db.exec("CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,title TEXT,rev INTEGER,deleted INTEGER,kind TEXT,extra TEXT)");
  db.exec("INSERT INTO space_items VALUES('t','a','Ledger',3,0,'table','{}')");
  const refs=historyDependencies([{...turn("a"),state:"complete",
    result:{answer:"ok",methods:[],sources:[],partial:false},
    dependencies:[{space:"a",room:"here",id:"t",rev:3,title:"Ledger",part:0,snapshot:{revision:"abc",admin:true}}]}]);
  assert.deepEqual(visibleTurns(db,refs,["a"],[]),[false]);
  assert.deepEqual(visibleTurns(db,refs,["a"],[],(_,__,rev,s)=>rev===3 && s.admin && s.revision==="abc"),[true]);
  assert.deepEqual(visibleTurns(db,refs,["a"],[],(_,__,rev,s)=>!s.admin),[false]);
  assert.deepEqual(visibleTurns(db,refs,["a"],["t"],()=>true),[false]);
  assert.deepEqual(visibleTurns(db,refs,["b"],[],()=>true),[false]);
});

import { analyticsPlan } from "../src/org/analyticsPlan";
test("aggregate shorthand preserves dimensions, row count, decimals and negative rows",async()=>{
  const filters=[{column:"region",op:"in",value:["east","west"]}];
  const query={groupBy:["region"],metrics:["count","sum:amount","count_distinct:invoice"],filters};
  const expected={tableId:"table",query:{groupBy:[{columnId:"region"}],kind:"aggregate",filters,
    metrics:[{fn:"count",id:"count1"},{fn:"sum",id:"sum2",columnId:"amount"},
      {fn:"count_distinct",id:"count_distinct3",columnId:"invoice"}]}};
  assert.deepEqual(analyticsPlan({tableId:"table",query}),expected);
  assert.deepEqual(analyticsPlan(expected),expected);
  assert.deepEqual(analyticsPlan({tableId:"table",query:{...query,metrics:["COUNT(*)","SUM(amount)","count_distinct(invoice)"]}}),expected);
  const received:unknown[]=[];
  const tool=spaceReadTool("org","a",true,async body=>{
    received.push(body.analytics);return {sources:[],data:{rows:[{sum2:"-1.2345"}]}};
  });
  assert.match(await tool.read({query:"收入",analytics:JSON.stringify({tableId:"table",query})}),/-1.2345/);
  assert.deepEqual(received,[expected]);
  for(const invalid of [{limit:21},{groupBy:["country"]},{metrics:["sum"]},{metrics:["count"],columns:["x"]},
    {filters:[{column:"a",op:"in",value:"x"}]},{metrics:[{id:"n",fn:"count"},{id:"n",fn:"count"}]}]){
    assert.equal(typeof analyticsPlan({tableId:"table",query:invalid}),"string");
    await tool.read({query:"bad",analytics:{tableId:"table",query:invalid}});
  }
  assert.equal(received.length,1);
  assert.match(await tool.read({query:"x",analytics:{space:"other",tableId:"table",query}}),/仅可查询当前空间/);
  assert.equal(received.length,1);
});

import {readLoop,checkedToolText} from "../src/llm/readLoop";
import type {Provider} from "../src/types";
test("an incomplete tool plan is not an answer and structured queries need no extra keywords",async()=>{
  const sent:string[]=[];
  let calls=0,reads=0;
  const tool=spaceReadTool("o","s",true,async args=>{
    assert.deepEqual(args.analytics,{list:true});
    reads++;
    return {sources:[],data:{tables:[]}};
  });
  const invalid=spaceReadTool("o","s",true,async()=>assert.fail());
  assert.match(await invalid.read({query:""}),/检索内容/);
  assert.match(await invalid.read({analytics:{list:true,space:"other"}}),/当前空间/);
  assert.equal(invalid.stalled?.(),true);
  const result=await readLoop({complete:async opts=>{
    calls++;
    if(calls===2)assert.equal(opts.toolChoice,undefined);
    return {text:calls===1?"I need to include a non-empty query.":"ok",reasoning:"",
      toolCalls:calls===2?[{id:"call",name:tool.name,arguments:'{"analytics":{"list":true}}'}]:[]};
  }},{format:"openai"} as Provider,{system:"",messages:[],tools:[],onDelta:d=>sent.push(d.text)},tool);
  assert.deepEqual([calls,reads,result.text,sent],[3,1,"ok",["ok"]]);
});

test("a runaway terminal draft gets one checked retry without additional tool reads",async()=>{
  for(const recover of [true,false]){
    let calls=0,checks=0;
    const sent:string[]=[];
    const task=readLoop({complete:async opts=>{
      await opts.beforeSend?.();
      calls++;
      assert.equal(opts.messages.length,0);
      assert.equal(opts.toolChoice,calls===2?"none":undefined);
      const text=recover && calls===2?"verified":"draft"+". ".repeat(12000);
      opts.onDelta?.({kind:"text",text});
      return {text,reasoning:"",toolCalls:[]};
    }},{format:"openai"} as Provider,{system:"",messages:[],tools:[],beforeSend:async()=>{checks++;},
      onDelta:d=>sent.push(d.text)},spaceReadTool("o","s",true,async()=>assert.fail()));
    if(recover)assert.equal((await task).text,"verified");
    else await assert.rejects(task,/有效回答/);
    assert.deepEqual([calls,checks,sent],[2,2,recover?["verified"]:[]]);
  }
});

test("tool retries stop after two redundant queries and only the final answer is published",async()=>{
  let attempts=0, queries=0;
  const sent:string[]=[];
  const tool=spaceReadTool("org","room",true,async()=>{queries++;return {sources:[],data:{rows:[]}}});
  const result=await readLoop({complete:async opts=>{
    attempts++;
    opts.onDelta?.({kind:"text",text:"draft"});
    assert.equal(opts.toolChoice,attempts===4?"none":undefined);
    return {text:attempts===4?"<think>draft</think>answer":"draft",reasoning:"",
      toolCalls:attempts===4?[]:[{id:"call"+attempts,name:tool.name,
        arguments:JSON.stringify({query:"new wording "+attempts,analytics:'{"list":true}'})}]};
  }},{format:"openai"} as Provider,{system:"",messages:[],tools:[],onDelta:d=>sent.push(d.text)},tool);
  assert.deepEqual([attempts,queries,result.text],[4,1,"answer"]);
  assert.deepEqual(sent,["answer"]);
  assert.throws(()=>checkedToolText("I need to retry the tool call. ".repeat(100)));
  assert.throws(()=>checkedToolText("<think>not closed"));
  assert.equal(checkedToolText("2000 年的 count(*) 为 15"),"2000 年的 count(*) 为 15");
});

import {answerSources} from "../src/org/answerSources";
test("shortlist carries only visible citations and never narrows the revocation set",()=>{
  const refs=Array.from({length:12},(_,i)=>({id:"d"+i,title:"note"+i,rev:1,space:"a",room:"A",part:0}));
  const titled=[...refs,{...refs[0],id:"ratio",title:"guide/1-1s.md"}];
  assert.equal(answerSources("讨论 1:1 的频率","",titled,new Set())[0].id,"ratio");
  assert.equal(answerSources("讨论 11:10 的频率","",titled,new Set())[0].id,"d0");
  const old={...context,sources:refs,turns:[
    {question:"first",answer:"a",round:1,citations:["d0","d1"]},
    {question:"next",answer:"b",round:2,citations:["d2"]}]};
  const visible=answerSources("刚才第一轮的两个结论改成清单","",refs.slice(4),new Set(["d11"]),old);
  assert.equal(visible.length,6);
  assert.deepEqual(visible.slice(0,3).map(s=>s.id),["d11","d0","d1"]);
  assert.ok(!visible.some(s=>s.id==="d3"));
  assert.deepEqual(answerSources("新问题","",[],new Set(),old),[]);
  const deps=historyDependencies([{...turn("h"),state:"complete",dependencies:refs,
    result:{answer:"a",partial:false,methods:[],sources:visible}}]);
  assert.equal(deps[0]?.length,12);
});

import {cases as spaceCases,grade} from "./mrag-eval/space-acceptance.mjs";
test("space regression has 24 original turns, a fresh streaming retry, and proof checks",()=>{
  const groups=new Map(spaceCases.map(c=>[c.id,c]));
  assert.equal(groups.size,10);
  const turns=spaceCases.flatMap(c=>c.turns);
  assert.equal(turns.length,24);
  for(const t of turns){
    assert.ok(t.question.trim() && t.checks.length);
    assert.ok(grade(t,{answer:""}).length);
  }
  const d=groups.get("D"),i=groups.get("I");
  assert.ok(!d.stream && i.stream);
  assert.equal(d.turns[0].question,i.turns[0].question);
  const result={answer:"France 14,330 328,191.8000 Germany 17,624 417,988.5610",
    methods:["分析表"],sources:[{snapshot:{revision:"v"},title:"T01/Transactions"}]};
  assert.deepEqual(grade(i.turns[0],result),[]);
  assert.deepEqual(grade({checks:["7"]},{answer:"1987 年"}),["7"]);
  assert.ok(grade(i.turns[0],{...result,answer:result.answer.replace("5610","56109")}).length);
  assert.ok(grade(i.turns[0],{...result,sources:[]}).length);
  assert.ok(grade(i.turns[0],{...result,answer:result.answer.replace("5610","5600")}).length);
});
