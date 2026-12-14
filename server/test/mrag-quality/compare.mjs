// Compare two local runs on overlapping questions, with paired query resampling.
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {digest,distribution,fixture} from "./corpus.mjs";
import {summary} from "./metrics.mjs";

const {questions}=JSON.parse(fixture);
function load(path){
  const report=JSON.parse(readFileSync(path,"utf8"));
  assert.equal(report.digest,digest);
  const byId=new Map(report.rows.map(r=>[r.id,r]));
  assert.equal(byId.size,report.rows.length);
  for(const [key,row] of byId) {
    const q=questions.find(q=>q.id===key);
    assert.equal(q.category,row.category);
    assert.deepEqual(q.gold,row.gold);
    assert.equal(new Set(row.top).size,row.top.length);
  }
  return {byId,sha:report.sha,live:report.live};
}
const [a,b]=process.argv.slice(2).map(load);

function compare(qs){
  const left=qs.map(q=>a.byId.get(q.id)),right=qs.map(q=>b.byId.get(q.id));
  const old=summary(left),current=summary(right);
  const found=row=>row.gold.filter(id=>row.top.slice(0,6).includes(id)).length;
  const pairs=left.map((row,i)=>({id:row.id,n:row.gold.length,delta:found(right[i])-found(row)})).filter(p=>p.n);
  let seed=1776;
  const draws=[];
  if(pairs.length) for(let run=0;run<1000;run++){
    let n=0,delta=0;
    for(let i=0;i<pairs.length;i++){
      seed=(Math.imul(1664525,seed)+1013904223)>>>0;
      const pair=pairs[Math.floor(pairs.length*(seed/4294967296))];
      n+=pair.n;delta+=pair.delta;
    }
    draws.push(+(delta/n).toFixed(4));
  }
  draws.sort((a,b)=>a-b);
  return {overlap:qs.length,labels:old.labels,before6:old.micro6,after6:current.micro6,
    delta6:old.labels?+((current.found6-old.found6)/old.labels).toFixed(4):null,
    pairedCI:draws.length?[draws[24],draws[974]]:null,
    gained:pairs.filter(p=>p.delta>0).map(p=>p.id),lost:pairs.filter(p=>p.delta<0).map(p=>p.id),
    negativeNonempty:[old.negativeNonempty,current.negativeNonempty],
    partial:[old.partial,current.partial]};
}

const overlap=questions.filter(q=>a.byId.has(q.id)&&b.byId.has(q.id));
assert.ok(overlap.length);
const descriptor=r=>({sha:r.sha,live:r.live,queries:r.byId.size});
console.log(JSON.stringify({digest,left:descriptor(a),right:descriptor(b),all:compare(overlap),
  categories:Object.fromEntries(Object.keys(distribution).map(k=>[k,compare(overlap.filter(q=>q.category===k))]))},null,2));
