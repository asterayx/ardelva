// Usage from repository root: node docs/memory-rag/experiments/check-domain.mjs file.jsonl
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
const {checkEvidence}=await import(pathToFileURL(resolve("server/test/mrag-scale/load-check.mjs")));
assert.equal(process.argv.length,3);
const entries=readFileSync(process.argv[2],"utf8").trimEnd().split("\n").map(line=>JSON.parse(line));
const rows=entries.map(entry=>entry.measure).filter(Boolean);
const setup=rows[0],end=rows.at(-1),cleanup=entries.at(-1);
const [domain]=setup.domains;
assert.ok(setup.domains.length===1 && setup.contract==="tiers-v2" && setup.stage==="full");
assert.equal(setup.timeoutMs,4000);
assert.equal(setup.revokeAtEnd,true);
assert.equal(setup.soakSeconds,0);
assert.equal(cleanup.outbound,0);
if(domain==="personal"){
  assert.ok(cleanup.cleared===50 && cleanup.expected===50);
  assert.deepEqual(entries.find(item=>item.counts)?.counts,[13,13,12,12]);
}else{
  assert.equal(domain,"org");
  assert.equal(cleanup.cleared,true);
}
assert.equal(end.fullMatrix,false);
assert.equal(end.complete24h,false);
assert.throws(()=>checkEvidence(rows,{full:true}));
const verified=rows.filter(r=>r.phase==="verify" && !r.errors.length);
const bytes=verified.reduce((sum,row)=>sum+row.bytes,0);
assert.ok(Number.isSafeInteger(bytes) && bytes>0);
const batches=rows.filter(r=>r.samplesMs).map(({phase,level,cycle,n,p95,targetMs,failed,counts,confirmedCold})=>
  ({phase,level,cycle,n,p95,targetMs,failed,counts,confirmedCold}));
const ok=end.ok===true;
const result=ok?checkEvidence(rows):{ok:false,violations:end.violations};
console.log(JSON.stringify({domain,bytes,batches,result,fullMatrix:false,complete24h:false,cleanup},null,2));
if(!ok)process.exitCode=1;
