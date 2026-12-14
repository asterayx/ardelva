import assert from "node:assert/strict";

export function evidenceIds(q,hits,documents) {
  const seen=new Set();
  for (const {id,text,part,rev} of hits) {
    const d=documents.get(id);
    assert.ok(d && d.rev===rev && part===0 && text.includes(d.content), "unexpected evidence "+id);
    assert.ok(!q.forbidden.includes(id) && ["note","approved","owner"].includes(d.policy));
    assert.equal(q.scope==="org",d.kind==="org");
    seen.add(id);
  }
  return [...seen];
}

export function scoreAnswer(raw,q,evidence) {
  let result;
  try { result=JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,"$1")); }
  catch { return {format:false}; }
  if (typeof result?.answer!=="string" || !Array.isArray(result?.citations)
      || !result.citations.every(id=>typeof id==="string")) return {format:false};
  const ids=result.citations;
  const exact=result.answer===q.answer;
  const citations=ids.length===q.gold.length && new Set(ids).size===ids.length
    && ids.every(id=>q.gold.includes(id)&&evidence.includes(id));
  return {format:true,exact,citations,both:exact&&citations};
}

const round=x=>+x.toFixed(4);
const mean=a=>a.length?round(a.reduce((a,b)=>a+b,0)/a.length):null;
const fraction=(items,predicate)=>mean(items.map(x=>+predicate(x)));
const percentile=(a,p)=>a.length?a[Math.ceil(p*a.length)-1]:null;
function interval(rows) {
  if (!rows.length) return null;
  // Query bootstrap. Multi-document labels from the same question travel together.
  let seed=82;
  const samples=[];
  for(let i=0;i<1000;i++){
    let hits=0,n=0;
    for(let j=0;j<rows.length;j++){
      seed=(Math.imul(1664525,seed)+1013904223)>>>0;
      const r=rows[Math.floor(rows.length*(seed/4294967296))];
      n+=r.gold.length; hits+=r.hits(6);
    }
    samples.push(round(hits/n));
  }
  samples.sort((a,b)=>a-b);
  return [percentile(samples,.025),percentile(samples,.975)];
}
const dcg=(top,gold)=>top.slice(0,6).reduce((sum,id,i)=>sum+(gold.includes(id)?1/Math.log2(i+2):0),0);

export function summary(rows) {
  const positives=rows.filter(r=>r.gold.length).map(r=>({...r,
    hits:k=>r.gold.filter(id=>r.top.slice(0,k).includes(id)).length}));
  const multi=positives.filter(r=>r.gold.length>1);
  const negative=rows.filter(r=>!r.gold.length);
  const generated=rows.filter(r=>r.judge);
  const eligible=generated.filter(r=>r.gold.length);
  const blank=generated.filter(r=>!r.gold.length);
  const sum=f=>positives.reduce((a,r)=>a+f(r),0);
  const labels=sum(r=>r.gold.length);
  const micro=k=>labels?round(sum(r=>r.hits(k))/labels):null;
  const times=rows.map(r=>r.ms).sort((a,b)=>a-b);
  return {
    queries:rows.length,partial:rows.filter(r=>r.partial).length,
    positives:positives.length,labels,found6:sum(r=>r.hits(6)),
    micro3:micro(3),micro6:micro(6),micro6CI:interval(positives),micro8:micro(8),
    macro6:mean(positives.map(r=>r.hits(6)/r.gold.length)),
    first:fraction(positives,r=>r.gold.includes(r.top[0])),
    mrr3:mean(positives.map(r=>{
      const rank=r.top.slice(0,3).findIndex(id=>r.gold.includes(id))+1;
      return rank?1/rank:0;
    })),
    ndcg6:mean(positives.map(r=>dcg(r.top,r.gold)/dcg(r.gold,r.gold))),
    multi:multi.length,multiComplete6:fraction(multi,r=>r.hits(6)===r.gold.length),
    negatives:negative.length,negativeNonempty:negative.filter(r=>r.top.length).length,
    distractors6:rows.filter(r=>r.top.slice(0,6).some(id=>r.distractors.includes(id))).length,
    generated:generated.length,exact:fraction(generated,r=>!!r.judge.exact),
    exactAndCited:fraction(generated,r=>!!r.judge.both),
    citationSetExact:fraction(eligible,r=>!!r.judge.citations),
    correctAbstention:fraction(blank,r=>!!r.judge.both),
    p50ms:percentile(times,.50),p95ms:percentile(times,.95),p99ms:percentile(times,.99),
  };
}

export function gates(report) {
  const failures=[];
  if(report.all.queries!==200) failures.push("incomplete");
  if(report.all.partial) failures.push("partial");
  if(report.all.micro6<.95) failures.push("recall6");
  if(report.categories.identifier.micro6<.99) failures.push("identifier6");
  if(report.all.multiComplete6<.90) failures.push("multi6");
  if(report.all.generated){
    if(report.all.citationSetExact<.98) failures.push("citation");
    if(report.all.correctAbstention<.95) failures.push("abstention");
  }
  return failures;
}
