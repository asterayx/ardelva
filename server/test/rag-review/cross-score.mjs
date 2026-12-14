// Re-score both archived model runs without making any provider requests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkAnswer } from "./answer-check.mjs";

const read = path => readFileSync(new URL("../../../docs/memory-rag/results/" + path, import.meta.url), "utf8");
const json = path => JSON.parse(read(path));
const modes = ["keyword","dense","hybrid","rerank","int8_512"];
const round = n => +n.toFixed(4);
function score(data, mode) {
  let found = 0, relevant = 0, rr = 0, coverage = 0, complete = 0;
  const misses = [];
  for (const {id,gold,[mode]:ranked} of data.rows) {
    assert.ok(gold.length && ranked.length <= 10);
    for (const key of [...gold,...ranked]) assert.ok(Number.isInteger(key) && key >= 0 && key < data.corpus);
    assert.equal(new Set(gold).size, gold.length);
    const ids = [...new Set(ranked)];
    const top = ids.slice(0,3);
    const rank = top.findIndex(key=>gold.includes(key)) + 1;
    if (rank) rr += 1/rank;
    const missing = gold.filter(key=>!top.includes(key));
    if (!missing.length) complete++;
    else misses.push({id,missing});
    relevant += gold.length;
    found += gold.length - missing.length;
    coverage += gold.filter(key=>ids.slice(0,6).includes(key)).length/gold.length;
  }
  const n = data.rows.length;
  assert.ok(Math.abs(coverage/n-data.metrics[mode].recall6)<1e-10);
  return {found,relevant,microRecall3:round(found/relevant),mrr3:round(rr/n),
    complete3:complete,macroRecall6:round(coverage/n),misses};
}

const reference = json("relevance.json");
const expected = json("recall.json");
const summary = {};
for (const prefix of ["","cross/"]) {
  const data = json(prefix+"relevance.json");
  assert.ok(data.live && data.corpus===24 && data.rows.length===12);
  assert.equal(new Set(data.rows.map(r=>r.id)).size,12);
  assert.deepEqual(data.rows.map(r=>[r.id,r.gold,r.keyword]),
    json("keyword.json").rows.map(r=>[r.id,r.gold,r.keyword]));
  assert.equal(data.model,reference.model);
  assert.equal(data.reranker,reference.reranker);
  const rows = json(prefix+"recall.json");
  assert.equal(rows.length,4);
  assert.deepEqual(rows.map(r=>[r.question,r.expected]),expected.map(r=>[r.question,r.expected]));
  for (const row of rows) {
    assert.equal(new Set(row.ids).size,row.ids.length);
    assert.ok(!row.ids.some(key=>["old","expired","d3"].includes(key)));
    assert.equal(row.allFound,row.expected.every(key=>row.ids.includes(key)));
  }
  const ids = rows.flatMap(r=>r.ids);
  summary[prefix ? "integrated" : "handoff"] = {
    byMode:Object.fromEntries(modes.map(m=>[m,score(data,m)])),
    personalRecall:{allRequired:rows.filter(r=>r.allFound).length,questions:rows.length,
      degraded:rows.filter(r=>r.degraded).length,over4s:rows.filter(r=>r.ms>4000).length,
      distractorD4:ids.filter(key=>key==="d4").length,total:ids.length},
  };
}

// A value containing the digits 35, a swapped ID, or a wrong revision must fail.
const fields = {立项:"SL-4837",采购:"YD-91X",审计:"AX-624",余额万元:35};
const check = (values,rev=2) => checkAnswer({answer:JSON.stringify(values),sources:[{id:"audit",rev}]},
  [["审计","audit",2]]);
check(fields);
for (const value of [135,-35,0.35,"35"]) assert.throws(()=>check({...fields,余额万元:value}));
assert.throws(()=>check({...fields,立项:fields.采购,采购:fields.立项}));
assert.throws(()=>check(fields,1));
assert.throws(()=>checkAnswer({answer:JSON.stringify(fields),
  sources:[{id:"audit",rev:1},{id:"audit",rev:2}]},[["审计","audit",2]]));
const log = read("cross/org-live.txt").split("\n").filter(s=>s.startsWith("{\"")).map(s=>JSON.parse(s));
const {checks,spaceMemory} = log.find(r=>r.checks);
assert.ok(spaceMemory);
assert.deepEqual(checks.map(r=>r.reader),Array.from({length:10},(_,i)=>i));
for (const row of checks) {
  assert.deepEqual(row.fields,fields);
  assert.deepEqual(row.revisions,{立项:1,采购:1,审计:2});
}
summary.org = {exact:checks.length,requests:log.find(r=>r.requests).requests};
console.log(JSON.stringify(summary,null,2));
