// Local test cache only. Never cache request headers, HTTP errors, raw
// upstream metadata or model credentials. Bind each answer to the entire
// synthetic input and the exact service and test configuration.
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {mkdirSync,readFileSync,writeFileSync,renameSync,existsSync} from "node:fs";
import {join} from "node:path";
const hash=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
export function checkpoints(dir,config){
  assert.match(config.sha,/^[a-f0-9]{40}$/);
  const root=join(dir,hash(config));
  mkdirSync(root,{recursive:true,mode:0o700});
  const cached={embeddings:0,rerank:0,generation:0};
  function lookup(route,input){
    assert.ok(Object.hasOwn(cached,route));
    const id=hash([route,input]);
    const path=join(root,id);
    if(!existsSync(path))return {save(value){
      const tmp=join(root,randomUUID());
      writeFileSync(tmp,JSON.stringify({id,value,digest:hash(value)}),{mode:0o600,flag:"wx"});
      renameSync(tmp,path);
    }};
    const record=JSON.parse(readFileSync(path,"utf8"));
    assert.equal(record.id,id);
    assert.equal(hash(record.value),record.digest);
    cached[route]++;
    return {value:record.value};
  }
  return {
    cached,
    async request(route,input,call){
      assert.ok(route==="embeddings"||route==="rerank");
      const {value,save}=lookup(route,input);
      if(!save)return Response.json(value);
      const res=await call();
      if(!res.ok)return res;
      const json=await res.clone().json();
      const rows=json.results??json.data;
      const req=JSON.parse(input);
      const length=route==="embeddings"?req.input.length:req.documents.length;
      if(!Array.isArray(rows)||rows.length!==length ||
        new Set(rows.map(r=>r.index)).size!==length ||
        rows.some(r=>!Number.isInteger(r.index)||r.index<0||r.index>=length))return res;
      if(route==="embeddings"){
        if(rows.every(r=>typeof r.embedding==="string" && Buffer.from(r.embedding,"base64").length>=4096))
          save({data:rows.map(({index,embedding})=>({index,embedding}))});
      }else if(rows.every(r=>Number.isFinite(r.relevance_score??r.score))){
        save({results:rows.map(({index,score,relevance_score})=>({index,score:relevance_score??score}))});
      }
      return res;
    },
    async answer(input,call){
      const {value,save}=lookup("generation",input);
      if(!save)return value;
      const raw=await call();
      assert.equal(typeof raw,"string");
      // Include wrong and malformed answers. Never choose the best retry.
      save(raw);
      return raw;
    }
  };
}
