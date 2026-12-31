import test from "node:test";
import assert from "node:assert/strict";
import {localTerms,localHits} from "../src/notes/deviceEvidence";
import {applyLocalEdits,asksForLibrary} from "../web/lib/localAssistant";

test("local retrieval is scoped, bounded and can reach the tail of a note",()=>{
  assert.equal(asksForLibrary("只根据当前笔记，不要检索个人知识库"),false);
  assert.equal(asksForLibrary("从个人知识库检索松露计划"),true);
  const rows=Array.from({length:12},(_,i)=>({path:i+".md",content:"无".repeat(2000)+"松露计划 AX-624"}));
  const hits=localHits(rows,localTerms("从个人知识库检索松露计划"));
  assert.equal(hits.length,12);
  assert.ok(hits.every(d=>d.text.includes("AX-624")&&d.text.length<=1500));
});

test("local edits must all match exactly once and be complete",()=>{
  const edit="<<<<<<< 原文\n83 万\n=======\n79 万\n>>>>>>> 修改";
  assert.equal(applyLocalEdits("预算 83 万。",edit),"预算 79 万。");
  for(const reply of [edit+"\n"+edit,edit+"\n<<<<<<< 原文\n尚未写完","已修改"])assert.equal(applyLocalEdits("83 万",reply),null);
  for(const body of ["已改成 77 万","83 万，83 万"])assert.equal(applyLocalEdits(body,edit),null);
});

import {verbatimIdentifier} from "../src/org/knowledge";
test("only restore case for unambiguous identifier extractions",()=>{
  const restore=(source:string,question="仅返回校验码")=>verbatimIdentifier(question,source,"tail-663");
  assert.equal(restore("编号 TAIL-663"),"TAIL-663");
  assert.equal(restore("TAIL-663 或 Tail-663"),"tail-663");
  assert.equal(restore("TAIL-663","请把编号转成小写"),"tail-663");
  assert.equal(restore("TAIL-663-X"),"tail-663");
});

test("retrieve bilingual terms and two separated facts from a single local source",()=>{
  const terms=localTerms("预算 审计");
  const hits=localHits([{path:"file.md",content:"Budget REF-123"+".".repeat(7000)+"Audit Z-98"}],terms);
  assert.equal(hits.length,1);
  assert.match(hits[0].text,/REF-123/);
  assert.match(hits[0].text,/Z-98/);
  assert.ok(hits[0].text.length<3100);
});

import {recallsConversation} from "../src/org/knowledge";
test("an explicit history recall cannot replace an independent document query",()=>{
  assert.ok(recallsConversation("请只复述第一轮我给该项目起的别名。"));
  assert.ok(recallsConversation("What did I call the project earlier?"));
  assert.equal(recallsConversation("合同中我之前用的别名是什么？"),false);
  assert.equal(recallsConversation("刚才的项目，保洁费是多少？"),false);
});

import {localReadMode} from "../web/lib/localRead";
test("#541: automatic and confirmed local reads require the originating library",()=>{
  for(const name of ["table_list","table_query","note_list","note_search","note_read"]){
    for(const confirm of [false,true]){
      assert.equal(localReadMode(name,undefined,"A",confirm),null);
      assert.equal(localReadMode(name,"A","B",confirm),null);
      assert.equal(localReadMode(name,"A",undefined,confirm),null);
      assert.equal(localReadMode(name,"A","A",confirm),confirm?"confirm":"auto");
    }
  }
  assert.equal(localReadMode("note_create","A","A",true),null);
});
