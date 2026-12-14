// Inspect all personal labels missed at rank six in a prior frozen run.
// Only exact preexisting request bodies are replayed. No outside calls.
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {personal} from "../mrag-quality/seed.mjs";
import {emptyConfig} from "../../src/types.ts";
import {KeywordScorer,RerankClient,VectorMath} from "../../src/memory/retrieval.ts";
import {digest,documents,questions} from "../mrag-scale-quality/ann.mjs";
import {baseURL,embedding,reranker,cache,replay,sha,texts,entry,queryText} from "../mrag-scale-quality/service.mjs";

const baseline=JSON.parse(readFileSync(process.argv[2],"utf8"));
assert.equal(baseline.digest,digest);
const misses=new Map(baseline.rows.filter(r=>r.gold.some(id=>!r.top.slice(0,6).includes(id))).map(r=>[r.id,r]));
const byBody=new Map(texts.map(d=>["<Document>: "+d.text+RerankClient.suffix,d.id]));
const ids=new Map(texts.map(d=>[d.text,d.id]));
const notes=new Set(documents.filter(d=>d.kind==="note").map(d=>d.id));
const decode=t=>VectorMath.normalized(new Float32Array(Uint8Array.from(Buffer.from(entry(t),"base64").subarray(0,4096)).buffer));
const vectors=texts.map(({id,text})=>({id,v:decode(text)}));
const score=KeywordScorer.scores;
let ranked,lexical,error;
KeywordScorer.scores=(q,candidates)=>{
  const values=score(q,candidates);
  lexical=candidates.map((t,i)=>[ids.get(t),values[i]]).sort((a,b)=>b[1]-a[1]).map(([id])=>id);
  return values;
};
const native=globalThis.fetch;
globalThis.fetch=async(url,opts)=>{
  try {
    const body=JSON.parse(opts.body);
    if(url===baseURL+"/embeddings")return replay(body.input);
    assert.equal(url,baseURL+"/rerank");
    const key=sha(JSON.stringify([baseline.sha,digest,body]));
    const list=body.documents.map(t=>byBody.get(t));
    assert.ok(list.every(Boolean));
    const {results}=JSON.parse(readFileSync(cache+"/rank-"+key,"utf8"));
    ranked=results.map(r=>({id:list[r.index],pool:r.index+1,score:r.relevance_score??r.score})).sort((a,b)=>b.score-a.score);
    return Response.json({results});
  }catch(e){error=e;throw e}
};
try {
  const search=await personal(documents,{...emptyConfig(),services:[],providers:[]},[embedding,reranker]);
  const records=[];
  for(const q of questions.filter(q=>misses.has(q.id)&&q.scope!=="org")){
    ranked=undefined;
    const {evidence,partial}=await search(q);
    if(error)throw error;
    assert.ok(!partial&&ranked);
    const vector=decode(queryText(q.question));
    const semantic=vectors.filter(r=>q.scope==="all"||notes.has(r.id)).map(r=>(
      {id:r.id,score:VectorMath.dot(vector,r.v)})).sort((a,b)=>b.score-a.score);
    const position=n=>n<0?null:n+1;
    for(const id of q.gold.filter(id=>!misses.get(q.id).top.slice(0,6).includes(id))){
      const hit=ranked.find(r=>r.id===id);
      records.push({question:q.id,category:q.category,source:id,sample:q.sample,
        lexical:position(lexical.indexOf(id)),semantic:position(semantic.findIndex(d=>d.id===id)),
        sent:hit?.pool??null,rawRank:position(ranked.indexOf(hit)),rawScore:hit?.score??null,
        peak:ranked[0].score,current:position(evidence.findIndex(r=>r.id===id))});
    }
  }
  console.log(JSON.stringify({cacheBaseline:baseline.sha,digest,records},null,2));
} finally {globalThis.fetch=native;KeywordScorer.scores=score}
