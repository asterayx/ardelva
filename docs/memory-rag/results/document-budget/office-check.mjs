// Run from server with node --import tsx --input-type=module < /path/to/office-check.mjs
import assert from "node:assert/strict";
import { processChatAttachment } from "./src/attach/chat.ts";
import { uploadIndexText } from "./src/attach/indexText.ts";
import { makeFile } from "./src/export/index.ts";
import { MemoryService } from "./src/memory/index.ts";
import { emptyConfig } from "./src/types.ts";
import { fakeSql } from "./test/memory-helpers.ts";
const sql=fakeSql(),config=emptyConfig(),blobs=new Map();
const put=(k,d)=>{blobs.set(k,typeof d==="string"?new TextEncoder().encode(d):d);return k};
config.settings.memoryContextualDocs=false;
const svc=new MemoryService({sql,config:()=>config,secret:async()=>"",timeZone:()=>"UTC",
  complete:async()=>"",readText:k=>uploadIndexText("U",k,async key=>blobs.get(key)??null),note(){},changed(){}});
svc.init();
for(const ext of ["docx","pptx"]){
 const token=ext==="docx"?"DW-982711":"PP-486122";
 const id=crypto.randomUUID();
 const pad="验收资料".repeat(550);
 const args=ext==="docx"?{title:"合同",content: (pad+"\n\n").repeat(99)+token}:
  {title:"演示",content:"",slides:Array.from({length:100},(_,i)=>({title:"第"+i+"页",bullets:[pad+(i===99?" "+token:"")]}))};
 const a=await processChatAttachment(makeFile(ext,args).bytes,"合同."+ext,"application/octet-stream",{
  newId:()=>id,sandbox:()=>null,put:async(name,data)=>put("u/U/att/"+id+"/"+name,data)
 },{put},"U");
 const preview=new TextDecoder().decode(blobs.get(a.textKey));
 await svc.indexDocument(a,"C");
 const result=await svc.search(token,{scope:"documents",localOnly:true});
 const hit=result.hits[0]?.chunk;
 const stats=sql.exec("SELECT count(*) n,sum(dense) reserved FROM memory_chunks WHERE source_id=?",id).one();
 console.log(JSON.stringify({ext,preview:preview.length,visible:preview.includes(token),...stats,hit:hit?.ord}));
 assert.ok(!preview.includes(token) && hit?.sourceID===id && hit.content.includes(token));
 assert.equal(stats.reserved,60);
}
