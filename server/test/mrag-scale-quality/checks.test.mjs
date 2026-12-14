import assert from "node:assert/strict";
import {test} from "node:test";
import {ann,documents,questions} from "./ann.mjs";
import {scoreAnswer,evidenceIds} from "../mrag-quality/metrics.mjs";

const docs=new Map(documents.map(d=>[d.id,d]));
const groups=new Set(questions.map(q=>q.category));
const domains=new Set(questions.map(q=>q.domain));
test("each category and domain cell has ten questions and one predeclared sample",()=>{
  assert.equal(groups.size,10);
  assert.equal(domains.size,10);
  assert.equal(new Set(questions.map(q=>q.topic)).size,100);
  for(const category of groups) {
    const group=questions.filter(q=>q.category===category);
    assert.equal(group.filter(q=>q.generate).length,2);
    for(const domain of domains) {
      const cell=group.filter(q=>q.domain===domain);
      assert.equal(cell.length,10);
      assert.equal(cell.filter(q=>q.sample).length,1);
    }
  }
  for(const domain of domains) assert.equal(questions.filter(q=>q.domain===domain&&q.generate).length,2);
  assert.equal(new Set(questions.filter(q=>q.sample).map(q=>q.topic)).size,100);
  assert.ok(questions.every(q=>!q.generate||q.sample));
});
test("every source belongs to one declaration and every answer has evidence or requires abstention",()=>{
  const declared=[];
  for(const q of questions) {
    const {gold,forbidden,distractors,answer,category}=q;
    declared.push(...gold,...forbidden,...distractors);
    assert.equal(gold.length,category==="multi"?2:category==="abstain"?0:1);
    const sources=gold.map(id=>docs.get(id));
    const evidence=sources.map(({id,content,rev})=>({id,text:content,rev,part:0}));
    assert.deepEqual(evidenceIds(q,evidence,docs),gold);
    if(category==="multi") {
      const sum=sources.map(d=>Number(d.content.match(/(\d+)个/)[1])).reduce((a,b)=>a+b,0);
      assert.equal(answer,sum+"个");
    } else if(category==="abstain") {
      assert.equal(answer,"资料不足");
    } else {
      assert.ok(sources[0].content.includes(answer));
      assert.ok(distractors.every(id=>!docs.get(id).content.includes(answer)));
    }
  }
  assert.deepEqual(declared.sort(),[...docs.keys()].sort());
});
test("scope and identifier confusions are deliberate, with no hidden material entering ANN",()=>{
  const forbidden=questions.flatMap(q=>q.forbidden).map(id=>docs.get(id));
  for(const policy of ["draft","deleted","sealed","other"]) {
    assert.equal(forbidden.filter(d=>d.policy===policy&&d.content.includes("PRIVATE-")).length,25);
  }
  assert.equal(documents.filter(d=>d.content.includes("PRIVATE-")).length,100);
  for(const q of questions.filter(q=>q.category==="identifier")) {
    const code=q.question.match(/批号 (\S+) /)[1];
    const twin=docs.get(q.distractors[0]).content.match(/批号 (\S+) /)[1];
    assert.equal(code.toLowerCase(),twin.toLowerCase());
    assert.notEqual(code,twin);
    assert.ok(docs.get(q.gold[0]).content.includes(code));
  }
  const {notes,queries}=ann();
  assert.ok(notes.every(n=>docs.get(n.id).kind==="note"&&!n.text.includes("PRIVATE-")));
  const ids=new Set(notes.map(n=>n.id));
  assert.ok(queries.every(q=>q.gold.every(id=>ids.has(id))));
});
test("rejection with a citation fails the exact contract, as does missing one required source",()=>{
  const no=questions.find(q=>!q.gold.length);
  const missing=questions.find(q=>q.gold.length===2);
  for(const [q,citations] of [[no,no.distractors],[missing,missing.gold.slice(0,1)]]) {
    const result=scoreAnswer(JSON.stringify({answer:q.answer,citations}),q,citations);
    assert.deepEqual(result,{format:true,exact:true,citations:false,both:false});
  }
});
