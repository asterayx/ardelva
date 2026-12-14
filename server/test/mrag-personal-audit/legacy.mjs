// Only rerun legacy cases missing a label in the first four. No generations.
import {readFileSync,existsSync,mkdirSync,writeFileSync} from "node:fs";
import {gzipSync,gunzipSync} from "node:zlib";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {personal} from "../mrag-quality/seed.mjs";
import {digest,fixture} from "../mrag-quality/corpus.mjs";
import {emptyConfig} from "../../src/types.ts";
import {EmbeddingClient,RerankClient} from "../../src/memory/retrieval.ts";
const option=process.argv[2];
assert.ok([undefined,"--live","--pack"].includes(option));
const send=option==="--live";
const archive=new URL("../../../docs/memory-rag/results/personal-consensus/legacy.json.gz",import.meta.url);
const records=option?{}:JSON.parse(gunzipSync(readFileSync(archive),{maxOutputLength:3_000_000}));
assert.equal(digest,"55d2b4df29d25a3bcf1dfd1f60377387fae8656049a0138ea97c56c5ab0d0f60");
assert.equal(readFileSync(new URL("../mrag-quality/frozen.json",import.meta.url),"utf8"),fixture);
const {documents,questions}=JSON.parse(fixture);
const {rows}=JSON.parse(readFileSync(new URL("../../../docs/memory-rag/results/quality-live-full.json",import.meta.url),"utf8"));
const selected=questions.filter(q=>q.scope!=="org"&&q.gold.some(id=>!rows.find(r=>r.id===q.id).top.slice(0,4).includes(id)));
const allowed=documents.filter(d=>d.kind!=="org"&&d.policy==="owner");
const baseURL="https://tg.ardelva.ai/v1";
const common={baseURL,language:"",extraHeaders:"",qwenTemplate:true};
const services=[
  {...common,id:"E",name:"向量",kind:"openaiEmbedding",model:"Qwen3-Embedding-8B",dimensions:1024},
  {...common,id:"R",name:"重排",kind:"rerankAPI",model:"Qwen3-Reranker-4B"}
];
const location=join(tmpdir(),"mrag-personal-audit-"+digest);
mkdirSync(location,{recursive:true,mode:0o700});
const native=globalThis.fetch;
let error,active,pool;
const files=new Set();
const calls={embedded:0,ranked:0,cache:0};
const idFor=text=>allowed.find(d=>text.includes(d.content))?.id;
globalThis.fetch=async(url,opts)=>{
  try {
    assert.ok(opts.method==="POST"&&!opts.body.includes("PRIVATE-"));
    const body=JSON.parse(opts.body),embed=url===baseURL+"/embeddings";
    assert.equal(url,baseURL+(embed?"/embeddings":"/rerank"));
    assert.equal(body.model,services[embed?0:1].model);
    if(embed){
      for(const text of body.input){
        if(active)assert.equal(text,"Instruct: "+EmbeddingClient.queryInstruction+"\nQuery:"+active.question);
        else {
          assert.ok(idFor(text),"unexpected synthetic source");
          files.add("<Document>: "+text+RerankClient.suffix);
        }
      }
    }else{
      assert.equal(body.query,RerankClient.prefix+"<Instruct>: "+RerankClient.instruction+"\n<Query>: "+active.question+"\n");
      assert.ok(body.documents.every(t=>files.has(t)));
      assert.ok(body.documents.length<=40);
      pool=body.documents.map(idFor);
    }
    const key="test-"+(embed?"embedding-":"rank-")+createHash("sha256").update(JSON.stringify([url,body])).digest("hex");
    if(!option){
      assert.ok(Object.hasOwn(records,key),"missing archived synthetic response");
      calls.cache++;
      return Response.json(records[key]);
    }
    const file=join(location,key);
    if(existsSync(file)){
      const payload=JSON.parse(readFileSync(file,"utf8"));
      calls.cache++;
      records[key]=embed?{data:payload.data.map(({index,embedding})=>{
        const bytes=Buffer.from(embedding,"base64");
        assert.ok(bytes.length>=4096);
        return {index,embedding:bytes.subarray(0,4096).toString("base64")};
      })}:{results:payload.results.map(r=>({index:r.index,score:r.relevance_score??r.score}))};
      return Response.json(records[key]);
    }
    assert.ok(send,"missing cached response, use --live for approved synthetic service calls");
    calls[embed?"embedded":"ranked"]++;
    const response=await native(url,{...opts,redirect:"error"});
    assert.ok(response.ok,"unexpected service response "+response.status);
    const payload=await response.json();
    assert.equal((payload.data??payload.results).length,embed?body.input.length:body.documents.length);
    writeFileSync(file,JSON.stringify(payload),{mode:0o600,flag:"wx"});
    return Response.json(payload);
  }catch(e){error=e;throw e}
};
try{
  const search=await personal(documents,{...emptyConfig(),services:[],providers:[]},services);
  const out=[];
  for(const q of selected){
    active=q;
    const {evidence,partial}=await search(q);
    if(error)throw error;
    assert.ok(!partial);
    out.push({id:q.id,gold:q.gold,pool:q.gold.map(id=>pool.indexOf(id)+1),top:evidence.map(e=>e.id)});
  }
  if(option==="--pack"){
    assert.equal(calls.cache,20);
    writeFileSync(archive,gzipSync(JSON.stringify(records)),{flag:"wx"});
  }
  console.log(JSON.stringify({digest,calls,rows:out},null,2));
} catch(e){throw error??e} finally{globalThis.fetch=native}
