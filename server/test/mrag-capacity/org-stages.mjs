// Local stage accounting and ordinal digests, with a deterministic mock shard.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "./sql.mjs";
import { candidates,rankPassages } from "../../src/org/knowledge.ts";
import { emptyConfig } from "../../src/types.ts";
import { EmbeddingClient, KeywordScorer } from "../../src/memory/retrieval.ts";

const snapshot=process.argv[2];
assert.match(snapshot,/^mrag-synthetic-[A-Za-z0-9]{6}$/);
const {db,sql}=open(join(tmpdir(), snapshot,"fixture.db"),true,true);
const size=500_000;
assert.equal(sql.exec("SELECT count(*) n FROM team_passages").one().n,size);
assert.ok(sql.exec("SELECT text FROM team_passages WHERE id='d0' AND part=0").one().text.startsWith("MRC0000000 蓝杉验收"));
assert.equal(sql.exec("SELECT count(*) n FROM team_passages_fts_pending").one().n,0);
const rooms=Array.from({length:10},(_,i)=>"r"+i);
const config=emptyConfig();
config.services=[{ id:"fixture", model:"Qwen3-Embedding-8B", kind:"openaiEmbedding", name:"local",
  extraHeaders:"", baseURL:"https://example.invalid", dimensions:1024 }];
EmbeddingClient.prototype.embedOne=async()=>Float32Array.of(1,...Array(1023).fill(0));
let stage;
function clock(name,fn) {
  const start=performance.now();
  try {return fn();} finally {stage[name]=(stage[name]??0)+performance.now()-start;}
}
const scores=KeywordScorer.scores;
KeywordScorer.scores=(...args)=>clock("idf",()=>scores(...args));
const plan={
  pending:"pending",catalog:"sqlite_schema",dirty:"team_text_missing",recent:"max(rowid)",
  postings:"MATCH",sample:"LIMIT 25",pool:"MATERIALIZED",available:"ready",
  confirm:"score",vectors:"p.vector",hydrate:"p.text",
};
const profiled={
  exec(query,...args) {
    const name=Object.keys(plan).find(k=>query.includes(plan[k]))??"other";
    const rows=clock(name,()=>sql.exec(query,...args)?.toArray());
    return { [Symbol.iterator]:()=>rows.values(), toArray:()=>rows, one:()=>rows[0] };
  },
};
for(const domain of ["org","sparse"]){
  for(const intent of ["condition","terms"]){
    const count=50,ms=[], digest=createHash("sha256");
    stage={};
    for(let i=0;i<count;i++) {
      const target=10+((i*7919+17)%(size-10));
      const key="MRC"+String(target).padStart(7,"0");
      const scope=domain==="org"?rooms:[rooms[Math.floor(target/10)%10]];
      const q=intent==="terms"?"蓝杉验收交付回款节点":key+" 对应的验收回款节点是什么？";
      const check=batch=>assert.ok(batch.every(r=>r.id!=="d0"&&scope.includes(r.space)&&r.rev===2));
      const refs=batch=>batch.map(r=>[r.id,r.part,r.rev]);
      const hits=Array.from({length:24},(_,j)=>({rowid:target+1+j*100,score:j?0:1}));
      const start=performance.now();
      const batch=candidates(profiled,scope,q,["d0"]);
      const split=performance.now(), lex=refs(batch.docs);
      const result=await rankPassages(profiled,batch.docs,q,config,async()=>"",check,scope,["d0"],batch.complete,
        new AbortController().signal,8192,async()=>({hits,exact:true}));
      const end=performance.now();
      stage.candidates=(stage.candidates??0)+split-start;
      stage.rank=(stage.rank??0)+end-split;
      ms.push((ms.at(-1)??0)+end-start);
      assert.ok(!batch.partial && !result.partial && result.methods.includes("向量"));
      if(intent==="condition")assert.ok(result.sources.some(d=>d.id==="d"+Math.floor(target/10) && d.part===target%10));
      digest.update(JSON.stringify([lex,refs(result.sources),batch.complete,result.methods]));
    }
    const round=n=>Number(n.toFixed(2));
    console.log(JSON.stringify({domain,intent,count,ms48:round(ms[47]),digest:digest.digest("hex"),
      stage:Object.fromEntries(Object.entries(stage).map(([k,v])=>[k,round(v)]))}));
  }
}
db.close();
