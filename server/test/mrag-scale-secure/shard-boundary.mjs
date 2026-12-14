// Pure local partition checks. No caller-controlled tickets are exposed by
// production routes. This tests the internal contract, not authentication.
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {ShardState,shardName,PAGE_SIZE} from "../../src/rag/shardState.ts";

const sourceSHA256=Object.fromEntries(["shardState","shardIndex"].map(file=>[
  file,createHash("sha256").update(readFileSync(new URL("../../src/rag/"+file+".ts",import.meta.url))).digest("hex")
]));
const digest=createHash("sha256");
const stats={searches:0,empty:0,full:0,sparse:0,hits:0,deniedRows:0,replayBlocked:0,negativeChecks:0};
const count=Number(process.argv[2]??100000);
const seed=Number(process.argv[3]??730217);
assert.ok(Number.isSafeInteger(count)&&count>=40&&count<=100000&&count%40===0);
assert.ok(Number.isSafeInteger(seed));
let random=seed>>>0;
const rand=n=>{
  random=(Math.imul(random,1664525)+1013904223)>>>0;
  return Math.floor(n*random/4294967296);
};
const unit=k=>{const v=new Float32Array(1024);v[k]=1;return v};
const rejected=fn=>{assert.throws(fn);stats.negativeChecks++};
const unavailable=fn=>{assert.equal(fn(),null);stats.negativeChecks++};

for(let i=0;i<40;i++){
  const owner="org"+(i%4),room="room"+Math.floor(i/4);
  const stamp={owner,room,model:"embedding-1",generation:7};
  const name=shardName(owner,room);
  const state=new ShardState(name);
  const slot=new Map();
  const ids=Array.from({length:120},(_,n)=>"doc"+n);
  const rows=Array.from({length:360},(_,n)=>{
    const rowid=1+n*2;
    const k=rand(64);
    slot.set(rowid,k);
    return {rowid,id:ids[n%120],until:0,vector:unit(k).buffer};
  });
  const first=rows.slice(0,PAGE_SIZE),tail=rows.slice(PAGE_SIZE);
  const after=first.at(-1).rowid;
  const ticket=(request="probe")=>({...stamp,request,subject:"s-"+i,denied:[],expires:Date.now()+4000,query:unit(1)});
  unavailable(()=>state.search(ticket()));
  rejected(()=>state.append(stamp,after,tail,true)); // missing first page
  assert.deepEqual(state.append(stamp,0,first,false),{ready:false,count:first.length,after});
  unavailable(()=>state.search(ticket()));
  rejected(()=>state.append(stamp,0,first,false)); // duplicate acknowledgement
  rejected(()=>state.append(stamp,after-1,tail,true));
  assert.equal(state.append(stamp,after,tail,true).ready,true);
  rejected(()=>state.append(stamp,after,tail,true));
  rejected(()=>state.search({...ticket(),owner:owner+"-other"}));
  rejected(()=>state.search({...ticket(),room:room+"-other"}));
  rejected(()=>state.search({...ticket(),expires:Date.now()-1}));
  rejected(()=>state.search({...ticket(),expires:Date.now()+60000}));
  rejected(()=>state.search({...ticket(),subject:""}));
  rejected(()=>state.search({...ticket(),request:""}));
  rejected(()=>state.progress({...stamp,model:"embedding-2"}));
  unavailable(()=>state.search({...ticket(),model:"embedding-2"}));
  unavailable(()=>state.search({...ticket(),generation:6}));
  for(let j=0;j<count/40;j++){
    const q=ticket(i+"-"+j);
    q.subject="s-"+rand(50);
    q.query=new Float32Array(1024);
    for(let k=0;k<64;k++)q.query[k]=rand(101)-50;
    const threshold=[0,10,50,95,100][j%5];
    q.denied=ids.filter(()=>rand(100)<threshold);
    const denied=new Set(q.denied);
    // All reference vectors are unit vectors, so ordering by one coordinate
    // is the exhaustive cosine oracle. Do not reuse production heap code.
    const allowed=rows.filter(r=>!denied.has(r.id));
    stats.deniedRows+=rows.length-allowed.length;
    const value=r=>q.query[slot.get(r.rowid)];
    const top=allowed.sort((a,b)=>value(b)-value(a)||a.rowid-b.rowid).slice(0,32);
    const answer=state.search(q);
    assert.equal(answer.request,q.request);
    assert.equal(answer.subject,q.subject);
    assert.equal(answer.exact,true);
    assert.deepEqual(answer.stamp,stamp);
    assert.deepEqual(answer.hits.map(h=>h.rowid),top.map(r=>r.rowid));
    for(const h of answer.hits)assert.deepEqual(Object.keys(h).sort(),["rowid","score"]);
    stats.searches++;stats.hits+=top.length;
    if(!top.length)stats.empty++;
    else if(top.length<32)stats.sparse++;
    else stats.full++;
    digest.update(JSON.stringify([i,q.request,q.subject,q.denied,answer.hits.map(h=>h.rowid)])+"\n");
    if(j%5===4){
      assert.throws(()=>state.search({...q,denied:[]}));
      stats.replayBlocked++;
    }
  }
  const next={...stamp,generation:8,model:"embedding-2"};
  rejected(()=>state.append(next,0,[rows[1],rows[0]],true)); // descending page
  rejected(()=>state.append(stamp,0,first,false)); // lost snapshot retains watermark
  unavailable(()=>state.search(ticket("old")));
  state.append(next,0,[{...rows[0],until:Date.now()-1}],true);
  unavailable(()=>state.search({...ticket("expired"),...next}));
  const cold=new ShardState(name);
  unavailable(()=>cold.search({...ticket("cold"),...next}));
}
assert.equal(stats.searches,count);
assert.equal(stats.empty+stats.sparse+stats.full,count);
console.log(JSON.stringify({runtime:process.version,seed,organizations:4,roomsPerOrg:10,rowsPerRoom:360,
  sourceSHA256,stats,sequenceSHA256:digest.digest("hex")},null,2));
