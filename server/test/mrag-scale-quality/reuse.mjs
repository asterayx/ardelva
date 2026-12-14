// Read the first pass directly. Never use a mutable experiment cache as the
// source of baseline scores. Only embeddings and matching reranks are reusable.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";
import {digest} from "./ann.mjs";
import {embedding,reranker,sha,texts,queries,queryText} from "./service.mjs";

export function firstPass() {
  const read=name=>readFileSync(new URL("../../../docs/memory-rag/results/scale-quality-"+name,import.meta.url));
  const input=read("archive.json");
  assert.equal(sha(input),"51da20de915e88eadabcc31544fa82a4c87fbeb77ad0757f795bcc6c76a5d4e0");
  const meta=JSON.parse(input);
  assert.equal(meta.digest,digest);
  const configSHA=sha(JSON.stringify([embedding,reranker]));
  assert.equal(configSHA,"572230461c1373fe69e902f3d3b76a0dbc5c792069137e10161f7b699cd41f56");
  const inputs=[...texts.map(x=>x.text),...queries.map(x=>queryText(x.text))];
  assert.equal(sha(JSON.stringify(inputs)),meta.inputHash);
  const raw=gunzipSync(read("f32.gz"),{maxOutputLength:inputs.length*4096});
  assert.equal(sha(raw),meta.rawSHA256);
  const index=new Map(inputs.map((text,i)=>[sha(text),i]));
  const records=gunzipSync(read("responses.json.gz"),{maxOutputLength:5_000_000});
  assert.equal(sha(records),meta.responsesSHA256);
  const ranks=new Map(JSON.parse(records).filter(([key])=>key.startsWith("rank-")));
  assert.equal(ranks.size,meta.ranks);
  return {
    source:{git:meta.git,configSHA,manifestSHA:sha(input)},
    embed(body){
      assert.ok(Array.isArray(body.input)&&body.input.length>0);
      assert.deepEqual(body,{model:embedding.model,input:body.input,encoding_format:"base64"});
      return Response.json({data:body.input.map((text,idx)=>{
        const i=index.get(sha(text));
        assert.ok(i!==undefined&&inputs[i]===text,"unseen embedding input");
        return {index:idx,embedding:raw.subarray(4096*i,4096*(i+1)).toString("base64")};
      })});
    },
    rerank(body) {
      // Same digest construction as the frozen run, including document order and top_n.
      const key="rank-"+sha(JSON.stringify([meta.git,digest,body]));
      assert.ok(ranks.has(key),"unseen rerank payload "+key);
      return Response.json(ranks.get(key));
    },
  };
}
