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
