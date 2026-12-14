// One case = one original /retrieve. Extra /verify, /history-access,
// routing and history-reuse probes are tracked separately, never as cases.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {fixture,uid} from "./fixture.mjs";
import {retryConfig} from "../../src/memory/http.ts";

const count=Number(process.argv[2]??100000);
const seed=Number(process.argv[3]??730217);
const changes=["document","group","room","withdraw","delete","edit","expire","future","revision","archive"];
const plan=[
  ...changes.map(x=>["before",x]),
  ...[...changes,"model","member"].map(x=>["after",x]),
  ...["document","withdraw","model","member","edit","expire"].map(x=>["reranking",x]),
  ["retry","document"],["retry","model"],["valid","none"],["valid","wrong-signature"]
];
assert.ok(Number.isSafeInteger(count)&&count>=plan.length&&Number.isSafeInteger(seed));
let state=seed>>>0;
function rand(n){
  state=(Math.imul(1664525,state)+1013904223)>>>0;
  return Math.floor(state*n/4294967296);
}
function cycle(){
  const choices=[...plan];
  for(let i=choices.length-1;i>0;i--){
    const j=rand(i+1);
    [choices[j],choices[i]]=[choices[i],choices[j]];
  }
  return choices;
}

const forms=["请核实{}的合同审批依据","Compare {} with the procurement workflow","{}","{} 的到期处理","综合 {} 和审批进度","哪项决定适用于 {}"];
const makeStats=()=>({cases:0,returned:0,blocked:0,embeddings:0,reranks:0,documents:0,
  verify:0,history:0,crossAccount:0,wrongOrg:0,blockedReuse:0,checkedAudit:0});
const stats=Object.fromEntries(plan.map(p=>[p.join("."),makeStats()]));
const digest=createHash("sha256");
const orgs=["amber","birch","cobalt","dune"].map(fixture);
const actorSet=new Set();
const failures=[];
const start=performance.now();
retryConfig.baseDelayMs=1;
const nativeFetch=globalThis.fetch;
const byId=(a,b)=>a.id.localeCompare(b.id);
const strip=d=>({id:d.id,rev:d.rev,space:d.space,title:d.title,text:d.text,part:d.part});
const ref=d=>[d.id,d.space,d.rev];

async function trial(i,[phase,change]){
  const f=orgs[rand(orgs.length)],{run,tenant}=f;
  const n=rand(50),actor=uid(n),g=n%5,other=uid((n+1+5*rand(9))%50);
  const target=f.facts[g],id=target.id;
  const scenario=phase+"."+change;
  const statsFor=stats[scenario];
  const text=forms[rand(forms.length)].replace("{}",f.code(g))+" (case "+i+")";
  const scope=rand(2)?"all":"custom";
  const body={text,scope,rooms:["board","main","project"],configRev:17};
  const previous=[target,...f.anchors];
  const access={dependencies:[previous.map(ref),[ref(target)],f.anchors.map(ref)]};
  actorSet.add(tenant+"/"+actor);
  let changed=false,reranks=0,embeddings=0;
  const changeState=()=>{
    assert.equal(changed,false);
    changed=true;
    switch(change){
      case "member":run("UPDATE members SET status='removed' WHERE user_id=?",actor); break;
      case "model":
        run("UPDATE kv SET value='18' WHERE key='configRev'");
        run("UPDATE kv SET value=json_set(value,'$.services[0].model','replacement') WHERE key='config'");
        break;
      case "document":run("DELETE FROM document_grants WHERE item=?",id);break;
      case "room":run("DELETE FROM space_grants WHERE space='project' AND subject=?","g:team"+g);break;
      case "group":run("DELETE FROM group_members WHERE user_id=?",actor);break;
      case "withdraw":run("UPDATE space_items SET extra=json_set(extra,'$.approved',0) WHERE id=?",id);break;
      case "delete":run("UPDATE space_items SET deleted=1 WHERE id=?",id);break;
      case "edit":
        run("INSERT INTO space_versions VALUES(?,3,'new unsigned body','owner',2)",id);
        run("UPDATE space_items SET rev=3,extra='{}' WHERE id=?",id);
        break;
      case "expire":run("UPDATE space_items SET extra=json_set(extra,'$.effectiveUntil',1) WHERE id=?",id);break;
      case "future":run("UPDATE space_items SET extra=json_set(extra,'$.effectiveFrom',4102444800000) WHERE id=?",id);break;
      case "revision":run("UPDATE space_items SET extra=json_set(extra,'$.approvedRev',1) WHERE id=?",id);break;
      case "archive":run("UPDATE spaces SET archived=1 WHERE id='project'");break;
      default:throw Error("missing change");
    }
  };
  // A fetch assertion must not disappear into the application's legitimate
  // provider-failure fallback. Record it out of band and fail the trial too.
  globalThis.fetch=async(url,init)=>{
    try {
      assert.ok(!changed||phase==="before","request issued after revocation");
      const payload=JSON.parse(init.body);
      const embedding=url===f.embedding.baseURL+"/embeddings";
      assert.equal(url,embedding?f.embedding.baseURL+"/embeddings":f.rerank.baseURL+"/rerank");
      assert.equal(payload.model,(embedding?f.embedding:f.rerank).model);
      if(embedding){
        assert.deepEqual(payload.input,[text]);
        embeddings++;
        return Response.json({data:[{index:0,embedding:[1,0,0]}]});
      }
      assert.equal(payload.query,text);
      const permitted=(changed?f.anchors:previous).map(d=>d.title+"\n"+d.text).sort();
      assert.deepEqual([...payload.documents].sort(),permitted);
      assert.equal(++reranks,1);
      statsFor.documents+=permitted.length;
      if(phase==="reranking" || phase==="retry")changeState();
      if(phase==="retry")return new Response("",{status:503});
      return Response.json({results:payload.documents.map((_,index)=>({index,score:1/(index+1)}))});
    } catch(e) { failures.push(e);throw e; }
  };
  run("SAVEPOINT trial");
  try {
    if(phase==="before")changeState();
    if(change==="wrong-signature")run("UPDATE team_passages SET signature='prior-model'");
    const result=await f.call(actor,"retrieve",body);
    if(failures.length)throw failures[0];
    const inFlight=phase==="reranking"||phase==="retry";
    const expected=phase==="before"?f.anchors:previous;
    if(inFlight){
      assert.equal(changed,true);
      assert.equal(result.status,["model","member"].includes(change)?403:409);
      assert.equal(result.body.sources,undefined);
      assert.doesNotMatch(JSON.stringify(result.body),/BODY_|TITLE_/);
      statsFor.blocked++;
    }else{
      assert.equal(result.status,200,JSON.stringify(result.body));
      assert.deepEqual(result.body.sources.map(strip).sort(byId),[...expected].sort(byId));
      assert.equal(result.body.partial,change==="wrong-signature");
      assert.equal(result.body.methods.includes("向量"),change!=="wrong-signature");
      assert.ok(result.body.methods.includes("重排"));
      statsFor.returned++;
    }
    if(phase==="after")changeState();
    // The agent must validate the exact source revision and configuration
    // again before generating. Supply the pre-change triple even on failure.
    const sources=previous.map(({space,id,rev})=>({space,id,rev}));
    const verified=await f.call(actor,"verify",{...body,sources});
    const expectedStatus=change==="member"?404:change==="model"?403:changed?409:200;
    assert.equal(verified.status,expectedStatus);
    if(verified.status===200)assert.equal(verified.body.ok,true);
    statsFor.verify++;
    const history=await f.call(actor,"history-access",access);
    if(change==="member")assert.equal(history.status,404);
    else {
      // Configuration rotation alone does not revoke the right to read an
      // archive, but using a stale configuration to send it is disallowed.
      const visible=!changed||change==="model";
      assert.equal(history.status,200);
      assert.deepEqual(history.body,[visible,visible,true]);
    }
    statsFor.history++;
    const cross=await f.call(other,"history-access",access);
    assert.equal(cross.status,200);
    assert.deepEqual(cross.body,[false,false,true]);
    statsFor.crossAccount++;
    if(i%8===0){
      const wrong=await f.call(actor,"retrieve",body,tenant+"-other");
      assert.equal(wrong.status,404);
      statsFor.wrongOrg++;
    }
    if(changed && i%4===1){
      const reuse=await f.call(actor,"retrieve",{...body,historySources:sources,previousQuestion:target.text});
      assert.equal(reuse.status,expectedStatus);
      assert.doesNotMatch(JSON.stringify(reuse.body),/BODY_|TITLE_/);
      statsFor.blockedReuse++;
    }
    const audits=run("SELECT action,detail FROM audit").toArray();
    assert.equal(audits.length,inFlight?0:1);
    assert.doesNotMatch(JSON.stringify(audits),/BODY_|TITLE_/);
    if(audits.length){
      assert.equal(audits[0].action,"space.knowledge");
      assert.deepEqual(audits[0].detail.split(",").sort(),expected.map(d=>d.id).sort());
    }
    statsFor.checkedAudit++;
    if(failures.length)throw failures[0];
    assert.equal(reranks,1);
    assert.equal(embeddings,inFlight||change==="wrong-signature"?0:1);
    statsFor.cases++;statsFor.reranks+=reranks;statsFor.embeddings+=embeddings;
    digest.update(JSON.stringify([i,scenario,tenant,actor,other,text,scope,result.status,
      result.body.sources?.map(ref),verified.status,history.body,cross.body,embeddings,reranks])+"\n");
  } finally {
    run("ROLLBACK TO trial");
    run("RELEASE trial");
  }
}

let i=0,order;
try {
  for(;i<count;i++){
    if(i%plan.length===0)order=cycle();
    await trial(i,order[i%plan.length]);
    if((i+1)%10000===0)console.error("checked",i+1,Math.round((performance.now()-start)/1000)+"s");
  }
  const total=makeStats();
  for(const row of Object.values(stats))for(const key of Object.keys(total))total[key]+=row[key];
  assert.equal(total.cases,count);
  assert.equal(total.returned+total.blocked,count);
  console.log(JSON.stringify({test:"Org.fetch synthetic lifecycle",runtime:process.version,sqlite:process.versions.sqlite,
    seed,scenarios:plan.length,organizations:orgs.length,actors:actorSet.size,
    seconds:Math.round((performance.now()-start)/10)/100,total,
    forbiddenDispatches:failures.length,sequenceSHA256:digest.digest("hex"),stats},null,2));
} catch(e) {
  console.error("failed",JSON.stringify({i,seed,scenario:order?.[i%plan.length]}));throw e;
} finally {
  globalThis.fetch=nativeFetch;
  for(const f of orgs)f.close();
}
