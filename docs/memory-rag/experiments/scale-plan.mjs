// Read-only estimate. No deployment, credentials or authorization to run full.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {inspect} from "../../../server/test/mrag-scale/hosted-report.mjs";
import {STAGES} from "../../../server/test/mrag-scale/load.mjs";
const read=name=>readFileSync(new URL("../results/tiers/"+name+".jsonl",import.meta.url),"utf8")
  .trim().split("\n").map(line=>JSON.parse(line));
const events=read("cf-c36273b-1");
const report=inspect(events,{through:"pilot"});
assert.equal(report.ok,true);
assert.ok(report.stages.every(s=>s.contract==="tiers-v2"));
const pilot=report.stages.at(-1);
const total=s=>s.personalSize*s.users+s.orgSize;
const {full}=STAGES;
const localBytes={};
for(const [domain,name] of [["personal","b751dd8-personal-2"],["org","b751dd8-org"]]){
  const rows=read(name).map(x=>x.measure).filter(r=>r?.phase==="verify");
  assert.equal(rows.length,domain==="personal"?full.users:1);
  for(const [user,r] of rows.entries()){
    assert.ok(r.domain===domain && r.user===user && !r.errors.length &&
      r.count===full[domain+"Size"] && Number.isSafeInteger(r.bytes) && r.bytes>0);
  }
  localBytes[domain]=rows.reduce((sum,r)=>sum+r.bytes,0);
}
const elapsedBeforeFullMs=events.reduce((sum,e)=>sum+(e.event==="prepare"?e.data.ms:
  e.data.phase==="end"?e.data.elapsedMs:0),0);
const rooms=10,pageSize=256,vectorBytes=4096;
const pagesPerRoom=Math.floor(full.orgSize/rooms/pageSize)+1;
const slots=1440,preparationsPerSlot=2;
const pagesPerDay=slots*preparationsPerSlot*pagesPerRoom*rooms;
const prepAtPilotRateMs=pilot.prepMs*total(full)/total(STAGES.pilot);
const timeLeftUpperBoundMs=Math.ceil(720000-elapsedBeforeFullMs);
console.log(JSON.stringify({
  observed:{localBytes,localSum:localBytes.personal+localBytes.org,
    cfPilotBytes:pilot.bytes,cfPilotChunks:total(STAGES.pilot),cfPilotPrepMs:pilot.prepMs,elapsedBeforeFullMs},
  scenario:{fullChunks:total(full),vectorBytes,rawVectorBytes:total(full)*vectorBytes,seedTransactions:total(full)/200,
    timeLeftUpperBoundMs,prepAtPilotRateMs,prepRateFactorRequired:Math.round(100*prepAtPilotRateMs/timeLeftUpperBoundMs)/100,
    pagesPerRoom,coldRecoveryPageCap:20,slots,preparationsPerSlot,pagesPerDay,
    vectorPayloadBytesPerDay:full.orgSize*vectorBytes*slots*preparationsPerSlot,
    foregroundQueriesPerDay:slots*2*full.users,foregroundOrgShardSearchesPerDay:slots*full.users*rooms},
  through:report.through,fullMatrix:report.fullMatrix,complete24h:report.complete24h
},null,2));
