import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {digest,questions,documents} from "./ann.mjs";
import {scoreAnswer,summary} from "../mrag-quality/metrics.mjs";

const docs=new Map(documents.map(d=>[d.id,d]));
function load(path) {
  const report=JSON.parse(readFileSync(path,"utf8"));
  assert.equal(report.digest,digest);
  const map=new Map(report.rows.map(r=>[r.id,r]));
  const expected=questions.filter(q=>!report.sample||q.sample);
  assert.equal(map.size,expected.length);
  assert.equal(map.size,report.rows.length);
  for(const q of expected) {
    const r=map.get(q.id);
    assert.equal(r.category,q.category);
    assert.deepEqual(r.gold,q.gold);
    assert.deepEqual(r.distractors,q.distractors);
    assert.equal(typeof r.partial,"boolean");
    assert.equal(new Set(r.top).size,r.top.length);
    assert.ok(r.top.length<=8);
    for(const id of r.top) {
      const d=docs.get(id);
      assert.ok(d&&["note","approved","owner"].includes(d.policy));
      assert.equal(d.kind==="org",q.scope==="org");
      assert.ok(d.kind!=="memory"||q.scope==="all");
    }
    if(r.judge||r.output!==undefined) assert.deepEqual(r.judge,scoreAnswer(r.output,q,r.top.slice(0,q.scope==="documents"?6:8)));
  }
  const verify=(list,metrics)=>{
    const {p50ms,p95ms,p99ms,...rest}=summary(list);
    assert.deepEqual(rest,metrics);
  };
  verify(report.rows,report.all);
  for(const category of new Set(expected.map(q=>q.category))) {
    verify(report.rows.filter(r=>r.category===category),report.categories[category]);
  }
  return {map,sha:report.sha,warmups:report.warmups??0,live:report.live,queries:map.size};
}
const [a,b]=process.argv.slice(2).map(load);
const common=questions.filter(q=>a.map.has(q.id)&&b.map.has(q.id));
assert.ok(common.length);
function paired(qs) {
  const topics=new Map(),gained=[],lost=[];
  let before=0,after=0,labels=0;
  const hits=r=>r.gold.filter(id=>r.top.slice(0,6).includes(id)).length;
  for(const q of qs){
    const x=hits(a.map.get(q.id)),y=hits(b.map.get(q.id));
    before+=x;
    after+=y;
    labels+=q.gold.length;
    if(y>x) gained.push(q.id);
    if(y<x) lost.push(q.id);
    if(!q.gold.length) continue;
    const group=topics.get(q.topic)??{n:0,x:0,y:0};
    group.n+=q.gold.length;
    group.x+=x;
    group.y+=y;
    topics.set(q.topic,group);
  }
  const groups=[...topics.values()];
  const draws=[[],[],[]];
  let seed=405;
  for(let t=0;groups.length&&t<2000;t++){
    let n=0,x=0,y=0;
    for(let i=0;i<groups.length;i++) {
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const g=groups[Math.floor(seed*groups.length/4294967296)];
      n+=g.n;x+=g.x;y+=g.y;
    }
    draws[0].push(x/n);
    draws[1].push(y/n);
    draws[2].push((y-x)/n);
  }
  function ci(values) {
    if(!values.length) return null;
    values.sort((a,b)=>a-b);
    return [values[49],values[1949]].map(x=>+x.toFixed(4));
  }
  return {questions:qs.length,labels,topics:groups.length,before,after,
    delta:labels?+((after-before)/labels).toFixed(4):null,beforeCI:ci(draws[0]),afterCI:ci(draws[1]),
    deltaCI:ci(draws[2]),gained,lost};
}
function breakdown(field) {
  return Object.fromEntries([...new Set(common.map(q=>q[field]))].map(k=>[k,paired(common.filter(q=>q[field]===k))]));
}
const describe=({map,...rest})=>rest;
console.log(JSON.stringify({digest,left:describe(a),right:describe(b),all:paired(common),
  categories:breakdown("category"),domains:breakdown("domain")},null,2));
