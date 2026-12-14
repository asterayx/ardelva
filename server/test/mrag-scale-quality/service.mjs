import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdirSync,readFileSync,renameSync,writeFileSync} from "node:fs";
import {digest,ann,documents,questions} from "./ann.mjs";
import {EmbeddingClient} from "../../src/memory/retrieval.ts";

export const baseURL="https://tg.ardelva.ai/v1";
const common={baseURL,language:"",extraHeaders:"",qwenTemplate:true};
export const embedding={...common,id:"E",name:"向量",kind:"openaiEmbedding",model:"Qwen3-Embedding-8B",dimensions:1024};
export const reranker={...common,id:"R",name:"重排",kind:"rerankAPI",model:"Qwen3-Reranker-4B"};
export const queryText=t=>"Instruct: "+EmbeddingClient.queryInstruction+"\nQuery:"+t;
export const texts=[...ann().notes,...documents.filter(d=>d.kind==="memory").map(({id,content})=>({id,text:content}))];
export const queries=questions.filter(q=>q.scope!=="org").map(q=>({id:q.id,text:q.question}));
// Keep archived replay isolated from ongoing data collection when requested.
export const cache=(process.env.MRAG_ARCHIVE_ONLY==="1"?"/tmp/mrag-archive-":"/tmp/mrag-scale-")+digest;
export const sha=s=>createHash("sha256").update(s).digest("hex");
export const key=t=>cache+"/"+sha(JSON.stringify([embedding,t]));
export function save(path,data) {
  mkdirSync(cache,{recursive:true,mode:0o700});
  const tmp=cache+"/tmp-"+crypto.randomUUID();
  writeFileSync(tmp,JSON.stringify(data),{flag:"wx",mode:0o600});
  renameSync(tmp,path);
}
export function entry(input) {
  const {text,embedding}=JSON.parse(readFileSync(key(input),"utf8"));
  assert.equal(text,input);
  assert.equal(typeof embedding,"string");
  assert.ok(Buffer.from(embedding,"base64").length>=4096);
  return embedding;
}
export function replay(input) {
  return Response.json({data:input.map((text,index)=>({index,embedding:entry(text)}))});
}
