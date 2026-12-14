// Fault injection on derived embedding work. Two independent indexer objects
// share the same authority, so even a response delivered to a stale worker
// after a newer worker committed must not overwrite its vector or queue.
import assert from "node:assert/strict";
import {storage,Org} from "./runtime.mjs";
import {KnowledgeIndex,signatureFor} from "../../src/org/knowledgeIndex.ts";
import {retryConfig} from "../../src/memory/http.ts";

const originalFetch=globalThis.fetch;
retryConfig.baseDelayMs=1;
const results=[];
const reasons=["access","withdraw","delete","archive","expire","edit","model","rebuild"];
async function trial(reason,phase){
  const store=storage(),exec=store.sql.exec;
  new Org({storage:store,waitUntil(){}},{ORG_SINGLE:"on"});
  let model={id:"vectors",model:"blue",kind:"openaiEmbedding",dimensions:2,baseURL:"https://synth.invalid/v1"};
  const id="draft",old="ORIGINAL_VALUE",fresh="CURRENT_VALUE";
  exec("INSERT INTO spaces VALUES('room','合成','admin',0,1)");
  exec("INSERT INTO space_items VALUES('room',?,'决定','memory',2,'admin',1,0,?)",id,
    JSON.stringify({approved:true,approvedRev:2}));
  exec("INSERT INTO space_versions VALUES(?,2,?,'admin',1)",id,old);
  let changed=false,oldCalls=0,newCalls=0;
  const failures=[];
  const earlier=new KnowledgeIndex(store,()=>model,async()=>{
    if(phase==="credential")change();
    return "";
  });
  const later=new KnowledgeIndex(store,()=>model,async()=>"");
  const change=()=>{
    assert.ok(!changed);
    changed=true;
    switch(reason){
      case "access":exec("INSERT INTO document_access VALUES(?,1,0)",id);break;
      case "withdraw":exec("UPDATE space_items SET extra='{}',rev=3 WHERE id=?",id);break;
      case "delete":exec("UPDATE space_items SET deleted=1 WHERE id=?",id);break;
      case "archive":exec("UPDATE spaces SET archived=1");break;
      case "expire":exec("UPDATE space_items SET extra=json_set(extra,'$.effectiveUntil',1) WHERE id=?",id);break;
      case "edit":
        exec("INSERT INTO space_versions VALUES(?,3,?,'admin',2)",id,fresh);
        exec("UPDATE space_items SET extra=json_set(extra,'$.approvedRev',3),rev=3 WHERE id=?",id);
        break;
      case "model":model={...model,model:"gold"};later.configure();break;
      case "rebuild":later.configure(true);break;
      default:throw Error("missing change");
    }
  };
  const replace=["edit","rebuild","model"].includes(reason);
  const response=v=>Response.json({data:[{index:0,embedding:v}]});
  let servingLater=false;
  const commitLater=async()=>{
    servingLater=true;
    try { await later.run(); } finally { servingLater=false; }
  };
  globalThis.fetch=async(url,init)=>{
    try {
      assert.equal(url,model.baseURL+"/embeddings");
      const payload=JSON.parse(init.body);
      assert.equal(payload.model,model.model);
      if(servingLater || (phase==="credential" && reason==="edit")){
        assert.ok(changed && replace);
        assert.deepEqual(payload.input,["决定\n"+(reason==="edit"?fresh:old)]);
        newCalls++;
        return response([0,1]);
      }
      assert.ok(!changed,"stale retry "+phase+" "+reason+" "+payload.input);
      assert.deepEqual(payload.input,["决定\n"+old]);
      oldCalls++;
      change();
      await commitLater();
      return phase==="retry"?new Response("",{status:503}):response([1,0]);
    } catch(e){ failures.push(e);throw e; }
  };
  try {
    await earlier.run();
    if(phase==="credential")await commitLater();
    if(failures.length)throw failures[0];
    assert.ok(changed);
    assert.equal(oldCalls,phase==="credential"?0:1);
    assert.equal(newCalls,replace?1:0);
    const rows=exec("SELECT rev,vector,signature FROM team_passages WHERE id=?",id).toArray();
    if(replace){
      assert.equal(rows.length,1);
      assert.equal(rows[0].rev,reason==="edit"?3:2);
      assert.equal(rows[0].signature,signatureFor(model));
      assert.deepEqual([...new Float32Array(rows[0].vector)],[0,1]);
    } else assert.deepEqual(rows,[]);
    assert.equal(exec("SELECT count(*) n FROM team_index_jobs").one().n,0);
    results.push({reason,phase,oldCalls,newCalls,pieces:rows.length});
  } finally { store.close(); }
}
try{
  for(const phase of ["credential","out-of-order","retry"])for(const reason of reasons)
    await trial(reason,phase);
  console.log(JSON.stringify({runtime:process.version,synthetic:true,cases:results.length,results},null,2));
} finally {globalThis.fetch=originalFetch}
