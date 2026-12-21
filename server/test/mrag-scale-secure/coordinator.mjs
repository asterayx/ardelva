// In-memory RPC transport only. Both sides run their actual implementations.
// Deliver the second space first and inject changes before the first returns.
import assert from "node:assert/strict";
import {Org,storage} from "./runtime.mjs";
import {materialize,indexGeneration,signatureFor} from "../../src/org/knowledgeIndex.ts";
import {ShardCoordinator} from "../../src/org/shardCoordinator.ts";
import {ShardState} from "../../src/rag/shardState.ts";

const owner="o-"+"b".repeat(20);
const baseURL="https://retrieval.invalid/v1";
const embedding={id:"emb",model:"synth",kind:"openaiEmbedding",dimensions:1024,baseURL};
const rerank={id:"rr",model:"synth",kind:"rerankAPI",baseURL};
const signature=signatureFor(embedding);
const unit=k=>{const v=new Float32Array(1024);v[k]=1;return v};
const originalFetch=globalThis.fetch;
const results=[];

// via: "retrieve" 是企业问答，"member" 是私人对话里助理的企业检索（/internal/member-search）
async function trial(mode, via="retrieve") {
  const store=storage(),db=store.sql,exec=db.exec;
  const replicas=new Map(),pending=[],failures=[],arrival=[];
  const second=Promise.withResolvers();
  const search=async(state,ticket)=>{
    assert.equal(ticket.owner,owner);
    assert.deepEqual(ticket.denied,ticket.room==="project"?["blocked"]:[]);
    assert.doesNotMatch(JSON.stringify(ticket),/BODY_|TITLE_/);
    const res=state.search(ticket);
    assert.ok(res?.exact);
    assert.ok(res.hits.every(h=>h.rowid!==blockedRow));
    if(ticket.room==="main"){
      await second.promise;
      arrival.push(ticket.room);
      return res;
    }
    assert.equal(ticket.room,"project");
    assert.equal(res.hits[0].rowid,targetRow);
    arrival.push(ticket.room);
    second.resolve();
    switch(mode){
      case "missing":return null;
      case "request":return {...res,request:"previous-request"};
      case "subject":return {...res,subject:"unrelated-reader"};
      case "generation":return {...res,stamp:{...res.stamp,generation:res.stamp.generation-1}};
      case "model":return {...res,stamp:{...res.stamp,model:"previous-model"}};
      case "owner":return {...res,stamp:{...res.stamp,owner:"other-org"}};
      case "room":return {...res,stamp:{...res.stamp,room:"main"}};
      case "misplaced":return {...res,hits:[{rowid:misplacedRow,score:1}]};
      case "unauthorized":return {...res,hits:[{rowid:blockedRow,score:1}]};
      case "duplicate":return {...res,hits:[res.hits[0],res.hits[0]]};
      case "access":exec("DELETE FROM space_grants WHERE space='project'");break;
      case "withdraw":exec("UPDATE space_items SET extra='{}' WHERE id='decision'");break;
      case "delete":exec("UPDATE space_items SET deleted=1 WHERE id='decision'");break;
      case "edit":exec("UPDATE space_items SET rev=3 WHERE id='decision'");break;
      case "expire":exec("UPDATE space_items SET extra=json_set(extra,'$.effectiveUntil',1) WHERE id='decision'");break;
      case "membership":exec("UPDATE members SET status='removed' WHERE user_id='reader'");break;
      case "rotation":exec("UPDATE kv SET value='23' WHERE key='configRev'");break;
      case "ordered-backwards":case "shadow":break;
      default:throw Error("unexpected mode");
    }
    return res;
  };
  const ns={getByName(name){
    if(!replicas.has(name))replicas.set(name,new ShardState(name));
    const state=replicas.get(name);
    return {
      progress:s=>state.progress(s),
      append:(s,after,rows,last)=>{
        assert.doesNotMatch(JSON.stringify(rows),/BODY_|TITLE_/);
        return state.append(s,after,rows,last);
      },
      search:t=>search(state,t).catch(e=>{failures.push(e);second.resolve();throw e})
    };
  }};
  const org=new Org({storage:store,waitUntil:p=>pending.push(p)},{
    ORG_SINGLE:"on",SHARDS:ns,MRAG_SHARD_MODE:mode==="shadow"?"shadow":"exact",ORG_VECTOR_LIMIT:"1"
  });
  exec("INSERT INTO kv VALUES('id',?),('config',?),('configRev','22')",owner,
    JSON.stringify({services:[embedding,rerank]}));
  exec("INSERT INTO members(user_id,role,joined) VALUES('reader','member',1),('owner','owner',1)");
  const rooms=["main","project"];
  for(const room of rooms){
    exec("INSERT INTO spaces VALUES(?,?,'owner',0,1)",room,room);
    exec("INSERT INTO space_grants VALUES(?,'u:reader','reader')",room);
  }
  const add=(id,room,dim,kind="note")=>{
    const text="BODY_"+id;
    const metadata=kind==="memory"?{approved:true,approvedRev:2}:{};
    exec("INSERT INTO space_items VALUES(?,?,?,?,2,'owner',1,0,?)",
      room,id,"TITLE_"+id,kind,JSON.stringify(metadata));
    exec("INSERT INTO space_versions VALUES(?,2,?,'owner',1)",id,text);
    materialize(db,id,2,text);
    exec("UPDATE team_passages SET vector=?,signature=? WHERE id=?",unit(dim).buffer,signature,id);
    return exec("SELECT rowid n FROM team_passages WHERE id=?",id).one().n;
  };
  // Prevent eager speculative reranking of small, complete candidate sets.
  for(let i=0;i<36;i++)add("base"+i,"main",0);
  const misplacedRow=add("outsideTop36","main",0);
  const targetRow=add("decision","project",1,"memory");
  const blockedRow=add("blocked","project",1);
  exec("INSERT INTO document_access VALUES('blocked',1,0)");
  exec("INSERT INTO document_grants VALUES('blocked','u:owner','reader')");
  const coordinator=new ShardCoordinator(db,ns,owner);
  const generation=indexGeneration(db);
  for(const room of rooms)assert.ok(await coordinator.advance(room,signature,generation));
  let embeddings=0,reranks=0;
  globalThis.fetch=async(url,init)=>{
    try {
      assert.ok(!init.body.includes("blocked"));
      if(url===baseURL+"/embeddings"){
        embeddings++;
        return Response.json({data:[{index:0,embedding:[...unit(1)]}]});
      }
      assert.equal(url,baseURL+"/rerank");
      reranks++;
      const docs=JSON.parse(init.body).documents;
      return Response.json({results:docs.map((d,index)=>({index,score:d.includes("decision")?1:0}))});
    } catch(e){ failures.push(e);throw e; }
  };
  try {
    const res=await org.fetch(via==="member"
      ? new Request("https://do/internal/member-search",{method:"POST",headers:{"content-type":"application/json"},
          body:JSON.stringify({userId:"reader",text:"采购条件",model:{org:null,restricted:false}})})
      : new Request("https://do/api/o/"+owner+"/spaces/main/retrieve",{
      method:"POST",headers:{"x-user-id":"reader","x-space-ai":"1","content-type":"application/json"},
      body:JSON.stringify({scope:"all",text:"采购条件",configRev:22})
    }));
    const data=await res.json();
    if(failures.length)throw failures[0];
    assert.deepEqual(arrival,["project","main"]);
    assert.equal(embeddings,1);
    assert.doesNotMatch(JSON.stringify(data),/blocked/);
    if(["ordered-backwards","missing","shadow"].includes(mode)){
      assert.equal(res.status,200,JSON.stringify(data));
      assert.equal(reranks,1);
      assert.equal(data.partial,mode!=="ordered-backwards");
      if(!data.partial)assert.equal(data.sources[0].id,"decision");
    }else{
      assert.equal(res.status,mode==="rotation"?403:409,via+" "+mode+" "+JSON.stringify(data));
      assert.equal(reranks,0);
      assert.doesNotMatch(JSON.stringify(data),/BODY_|TITLE_/);
      assert.equal(exec("SELECT count(*) n FROM audit").one().n,0);
    }
    results.push({via,mode,status:res.status,embeddings,reranks,partial:data.partial});
  } finally {
    await Promise.all(pending);store.close();
  }
}
try {
  for(const mode of ["ordered-backwards","missing","shadow","request","subject","generation","model",
    "owner","room","misplaced","unauthorized","duplicate","access","withdraw","delete","edit","expire","membership","rotation"])
    await trial(mode);
  // rotation 只换组织配置版本，不影响私人助理的检索范围
  for(const mode of ["ordered-backwards","missing","shadow","request","subject","generation","model",
    "owner","room","misplaced","unauthorized","duplicate","access","withdraw","delete","edit","expire","membership"])
    await trial(mode,"member");
  console.log(JSON.stringify({runtime:process.version,synthetic:true,cases:results.length,results},null,2));
}finally{globalThis.fetch=originalFetch}
