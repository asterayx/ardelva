import test from "node:test";
import assert from "node:assert/strict";
import {localTerms,localHits} from "../src/notes/deviceEvidence";
import {applyLocalEdits,asksForLibrary} from "../web/lib/localAssistant";

test("local retrieval is scoped, bounded and can reach the tail of a note",()=>{
  assert.equal(asksForLibrary("只根据当前笔记，不要检索个人知识库"),false);
  assert.equal(asksForLibrary("从个人知识库检索松露计划"),true);
  const rows=Array.from({length:12},(_,i)=>({path:i+".md",content:"无".repeat(2000)+"松露计划 AX-624"}));
  const hits=localHits(rows,localTerms("从个人知识库检索松露计划"));
  assert.equal(hits.length,6);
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
