import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {EmbeddingClient} from "../../src/memory/retrieval.ts";
import {ann,digest} from "./ann.mjs";
import {baseURL,embedding,key,queryText,queries,texts,save,replay} from "./service.mjs";

const live=process.argv[2]==="--live";
assert.deepEqual(process.argv.slice(2),live?["--live"]:[]);
const original=globalThis.fetch;
const allowed=new Set([...texts.map(x=>x.text),...queries.map(x=>queryText(x.text))]);
let calls=0;
globalThis.fetch=async(url,opts)=>{
  assert.equal(String(url),baseURL+"/embeddings");
  assert.equal(opts.method,"POST");
  const {input,model,encoding_format}=JSON.parse(opts.body);
  assert.equal(model,embedding.model);
  assert.equal(encoding_format,"base64");
  assert.ok(input.every(t=>allowed.has(t) && !t.includes("PRIVATE-")));
  if(input.every(t=>existsSync(key(t)))) return replay(input);
  assert.ok(live,"cache miss, run with --live to precompute vectors");
  calls++;
  const response=await original(url,{...opts,redirect:"error"});
  assert.equal(response.status,200);
  const {data}=await response.json();
  assert.equal(data.length,input.length);
  assert.equal(new Set(data.map(x=>x.index)).size,input.length);
  for(const {index,embedding:raw} of data) {
    assert.ok(Number.isInteger(index)&&index>=0&&index<input.length);
    assert.equal(typeof raw,"string");
    assert.ok(Buffer.from(raw,"base64").length>=4096);
    save(key(input[index]),{text:input[index],embedding:raw});
  }
  return replay(input);
};
try {
  const client=new EmbeddingClient(embedding,"");
  const vectors=new Map();
  for(const source of [texts,queries]) {
    for(let start=0;start<source.length;start+=32) {
      const batch=source.slice(start,start+32);
      const result=await client.embed(batch.map(x=>x.text),source===queries);
      result.forEach((v,i)=>{
        assert.equal(v.length,1024);
        assert.ok(v.every(Number.isFinite));
        vectors.set(batch[i].id,Array.from(v));
      });
      if(start%320===0) console.error("vectors",vectors.size,"calls",calls);
    }
  }
  const {notes,queries:qs}=ann();
  const add=x=>({...x,vector:vectors.get(x.id)});
  save("/tmp/mrag-scale-ann.json",{digest,model:embedding.model,notes:notes.map(add),queries:qs.map(add)});
  console.log({digest,model:embedding.model,vectors:vectors.size,calls});
} finally {
  globalThis.fetch=original;
}
