// Instrument synchronous boundaries of an actual MemoryService search.
// Use the same one-hot fixture as the Worker. Never allow external requests.
import assert from "node:assert/strict";
import {open} from "../mrag-capacity/sql.mjs";
import {seed,config,code} from "../mrag-capacity/fixture.mjs";
import {MemoryService} from "../../src/memory/service.ts";
import {MemoryDB} from "../../src/memory/db.ts";
import {ChunkCandidates} from "../../src/memory/candidates.ts";
import {KeywordScorer} from "../../src/memory/retrieval.ts";
import {lookup,matchTerm} from "../../src/rag/postings.ts";
globalThis.fetch=()=>assert.fail();
const {db,sql,stats}=open(":memory:",false,true);
const n=1000;
db.exec("BEGIN");
seed(sql,"personal",0,n,0);
db.exec("COMMIT");
const reader=experimentalChunkWindow=>new MemoryService({sql,experimentalQwenIndex:true,experimentalChunkWindow,config:()=>config,
  secret:async()=>"",timeZone:()=>"UTC",changed(){},note(){}});
const direct=reader(false),hot=reader(true);
direct.init();hot.init();
const score=KeywordScorer.scores;
function filtered(q,t) {
  const unique=[...new Set(KeywordScorer.tokens(q))].filter(w=>[...w].length>=2 || w.codePointAt(0)>0x3000);
  const lowered=t.map(s=>s.toLowerCase()),rows=Array(t.length).fill(0),matched=new Uint32Array(t.length);
  const enabled=!!lookup(sql,"memory_chunks",q);
  let total=0;
  for(const word of unique){
    let count=0;
    if(!enabled||!/^[\u3400-\u9fff]{1,2}$/.test(word)||
       sql.exec("SELECT 1 FROM memory_chunks_fts WHERE memory_chunks_fts MATCH ? LIMIT 1",matchTerm(word)).toArray().length){
      for(let i=0;i<t.length;i++)if(lowered[i].includes(word))matched[count++]=i;
    }
    const w=Math.log((rows.length-count+.5)/(count+.5)+1);
    total+=w;
    for(let i=0;i<count;i++)rows[matched[i]]+=w;
  }
  return rows.map(r=>total?r/total:0);
}
let times;
for(const [obj,methods] of [[MemoryDB.prototype,["chunksByRows","current"]],[ChunkCandidates.prototype,["lexical","vectors"]]]){
  for(const name of methods){
    const fn=obj[name];
    obj[name]=function(...args){
      const t=performance.now(),out=fn.apply(this,args);
      times[name]=(times[name]??0)+performance.now()-t;
      return out;
    };
  }
}
let baseline;
const modes=process.argv.includes("--filtered")?["warm","original","filtered","filtered","original"]:
  ["warm","window-warm","original","window","window","original"];
for(const mode of modes){
  const memory=mode.startsWith("window")?hot:direct;
  times={};
  let pair=0,seen=0;
  KeywordScorer.scores=(q,texts)=>{
    const t=performance.now(),scores=(mode==="filtered"?filtered:score)(q,texts);
    times.scores=(times.scores??0)+performance.now()-t;
    seen+=texts.length;
    if(mode==="warm"){assert.deepEqual(scores,filtered(q,texts));pair++;}
    return scores;
  };
  const outputs=[],latency=[],before=stats.deliveredRows;
  for(let i=0;i<100;i++) {
    const target=(7919*i+17)%n,start=performance.now();
    const {hits,degraded}=await memory.search(code(1000000+target)+" 对应的验收回款节点是什么？",{useRerank:false,limit:6});
    latency.push(performance.now()-start);
    assert.equal(degraded,null);
    assert.ok(hits.some(h=>h.chunk?.id==="u0-c"+target&&h.vector>.99));
    outputs.push(hits.map(h=>[h.chunk.id,h.keyword,h.vector,h.fused]));
  }
  if(baseline)assert.deepEqual(outputs,baseline);
  else baseline=outputs;
  console.log(JSON.stringify({mode,n,deliveredRows:stats.deliveredRows-before,requests:latency.length,seen,pair,ms:latency.reduce((a,b)=>a+b),p95:latency.sort((a,b)=>a-b)[94],times}));
}
db.close();
