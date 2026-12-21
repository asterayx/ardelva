import {test} from "node:test";
import assert from "node:assert/strict";
import {firstPass} from "./reuse.mjs";
import {embedding,reranker,texts} from "./service.mjs";

test("only exact frozen embedding inputs and format can be replayed",async()=>{
  const pass=firstPass();
  const request={model:embedding.model,encoding_format:"base64",input:[texts[0].text]};
  const response=await pass.embed(request).json();
  assert.equal(Buffer.from(response.data[0].embedding,"base64").length,4096);
  assert.throws(()=>pass.embed({...request,input:[texts[0].text+" "]}));
  assert.throws(()=>pass.embed({...request,encoding_format:"float"}));
});
test("a missing rank request is a hard error without online fallback",()=>{
  const pass=firstPass();
  assert.throws(()=>pass.rerank({model:reranker.model,query:"unknown",documents:["other"]}),/unseen rerank/);
  assert.equal(pass.generate,undefined);
});
