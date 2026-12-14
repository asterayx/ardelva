// Coordinator-only rehearsal. Main is read-only. TEMP holds synthetic permissions
// and a mutable copy of document metadata for revocation and failure injection.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { folderRank, excluded } from "../../src/org/documentAccess.ts";
import { eligible, automatic } from "../../src/org/knowledgeIndex.ts";
import { activeFact } from "../../src/org/factPolicy.ts";
import { open } from "./sql.mjs";

globalThis.fetch = async () => { throw Error("network disabled"); };
const snapshot = process.argv[2];
assert.match(snapshot,/^mrag-synthetic-[A-Za-z0-9]{6}$/);
const reuse = process.argv.includes("--reuse");
const {db,sql,stats} = open(join(tmpdir(),snapshot,"fixture.db"),true,reuse);
const log = row => console.log(JSON.stringify(row));
const round = n => +n.toFixed(3);
const clock = () => performance.now();
const start = clock();
assert.ok(sql.exec("SELECT text FROM team_passages WHERE id='d0' AND part=0").one().text.startsWith("MRC0000000 蓝杉验收"));
assert.equal(sql.exec("SELECT count(*) n FROM team_passages").one().n,500000);
db.exec(`PRAGMA temp_store=MEMORY;
  CREATE TEMP TABLE spaces AS SELECT *, 'owner' owner FROM main.spaces;
  CREATE UNIQUE INDEX temp.rooms_pk ON spaces(id);
  CREATE TEMP TABLE space_items AS SELECT * FROM main.space_items;
  CREATE UNIQUE INDEX temp.items_pk ON space_items(id);
  CREATE INDEX temp.space_items_list ON space_items(space,modified);
  CREATE TEMP TABLE team_tree(child TEXT,parent TEXT,inherit INTEGER);
  CREATE TEMP TABLE group_members(user_id TEXT,group_id TEXT);
  CREATE TEMP VIEW team_groups AS SELECT * FROM group_members;
  CREATE TEMP TABLE space_grants(space TEXT,subject TEXT,role TEXT,PRIMARY KEY(space,subject));
  INSERT INTO space_grants SELECT id,'u:reader','reader' FROM spaces;
  CREATE TEMP TABLE document_access(item TEXT PRIMARY KEY,version INTEGER,inherit INTEGER);
  CREATE TEMP TABLE document_grants(item TEXT,subject TEXT,role TEXT,PRIMARY KEY(item,subject));
  INSERT INTO document_access SELECT id,1,0 FROM space_items WHERE modified<10;
  INSERT INTO document_grants SELECT item,'u:other','reader' FROM document_access;
  CREATE TEMP TABLE member(uid TEXT PRIMARY KEY,enabled INTEGER,service INTEGER,epoch INTEGER);
  INSERT INTO member VALUES('reader',1,1,5);`);
// The simulated partition stores a synchronized metadata projection only.
// Each synthetic document has 10 known parts. Scores below are placeholders.
const partitions = new Map();
for (const doc of sql.exec(`SELECT i.space,i.id,i.rev FROM space_items i JOIN spaces s ON s.id=i.space
    WHERE s.archived=0 AND ${eligible} AND ${automatic} ORDER BY i.modified`)) {
  if (!partitions.has(doc.space)) partitions.set(doc.space,{epoch:5,docs:[]});
  partitions.get(doc.space).docs.push(doc);
}
assert.equal(partitions.size,10);
for (const p of partitions.values()) assert.equal(p.docs.length,5000);
log({phase:"setup",...(reuse?{reuse}:{}),node:process.version,sqlite:process.versions.sqlite,partitions:10,passages:500000,
  docsPerPartition:5000,setupMs:round(clock()-start)});
const reject = () => { throw Error("refused"); };
const actor="reader";
function scope(width) {
  const user=sql.exec("SELECT * FROM member WHERE uid=?",actor).toArray()[0];
  if(!user?.enabled || !user.service) reject();
  const rooms=sql.exec("SELECT * FROM spaces WHERE archived=0").toArray()
    .filter(r=>folderRank(sql,r,actor)>=0 && (width===10 || r.id==="r0")).map(r=>r.id);
  if (rooms.length!==width) reject();
  return {rooms,epoch:user.epoch,denied:new Set(excluded(sql,actor))};
}
function local(room,index,request) {
  const p=partitions.get(room);
  if (!p || p.epoch!==request.epoch || request.deadline<=Date.now()) reject();
  // First and highest-scoring document in EVERY partition is denied.
  // Simulate 64 scored hits and apply access before local top-32.
  const rows=[];
  for(let j=0;j<64;j++) {
    const d=p.docs[j ? 1+((index*101+j-1)%4999) : 0];
    if(request.denied.has(d.id)) continue;
    rows.push({...d,part:(index+j)%10,score:1-(10*j+Number(room.slice(1)))/1000});
  }
  return JSON.stringify(rows.slice(0,32));
}
// Re-read scope, current version and effective dates before global truncation.
// Same exclusions and eligibility as knowledge.ts, verify part via real PK.
function verify(rows,width,request) {
  const now=scope(width);
  if (request.epoch!==now.epoch || request.deadline<=Date.now() ||
    rows.some(r=>now.denied.has(r.id) || !now.rooms.includes(r.space))) reject();
  const refs=rows.map(r=>[r.id,r.space,r.rev,r.part]);
  if (sql.exec(`SELECT 1 FROM json_each(?) r WHERE NOT EXISTS (
    SELECT 1 FROM space_items i JOIN team_passages p ON p.id=i.id AND p.rev=i.rev
    WHERE i.id=json_extract(r.value,'$[0]') AND i.space=json_extract(r.value,'$[1]')
      AND i.rev=json_extract(r.value,'$[2]') AND p.part=json_extract(r.value,'$[3]')
      AND ${eligible} AND ${automatic}) LIMIT 1`,JSON.stringify(refs)).toArray().length) reject();
}
function finalCheck(rows,width,request) {
  const now=scope(width);
  if (request.epoch!==now.epoch || request.deadline<=Date.now() ||
    rows.some(r=>now.denied.has(r.id) || !now.rooms.includes(r.space))) reject();
  // Mirror Org.validate at delivery. No document text is released here.
  if (sql.exec(`SELECT 1 FROM json_each(?) r WHERE NOT EXISTS (
    SELECT 1 FROM space_items i WHERE id=json_extract(r.value,'$[0]')
      AND space=json_extract(r.value,'$[1]') AND rev=json_extract(r.value,'$[2]')
      AND deleted=0 AND (kind!='memory' OR ${activeFact})) LIMIT 1`,
    JSON.stringify(rows.map(r=>[r.id,r.space,r.rev]))).toArray().length) reject();
}
function query(width,index,hook=()=>{}) {
  const t0=clock();
  const request={...scope(width),deadline:Date.now()+4000};
  hook("route",request);
  const t1=clock();
  const rows=[];
  let bytes=0;
  for(const room of request.rooms) {
    const packet=local(room,index,request);
    bytes+=Buffer.byteLength(packet);
    const refs=JSON.parse(packet);
    if(refs.length!==32 || refs.some(r=>r.space!==room || request.denied.has(r.id) ||
        !Number.isFinite(r.score))) reject();
    rows.push(...refs);
  }
  const t2=clock();
  hook("returned",request,rows);
  verify(rows,width,request);
  const t3=clock();
  const best=rows.sort((a,b)=>b.score-a.score).slice(0,8);
  const t4=clock();
  hook("delivery",request,best);
  finalCheck(best,width,request);
  const t5=clock();
  return {route:t1-t0,local:t2-t1,verify:t3-t2,merge:t4-t3,delivery:t5-t4,
    service:t5-t0,bytes,refs:rows.length,top:best[0].id};
}
function batchFault(label,stage,change) {
  db.exec("SAVEPOINT fault");
  let injected=false;
  try {
    assert.throws(()=>query(10,0,(step,request,rows)=>{
      if (step===stage) { change(request,rows); injected=true; }
    }),/^Error: refused$/);
    assert.ok(injected);
    log({phase:"fault",label,stage,rejected:true});
  } finally {
    db.exec("ROLLBACK TO fault; RELEASE fault");
    partitions.get("r0").epoch=5;
  }
}
function faults() {
  batchFault("disabled","returned",()=>db.exec("UPDATE member SET enabled=0"));
  batchFault("service-off","delivery",()=>db.exec("UPDATE member SET service=0"));
  batchFault("room-revoked","route",()=>db.exec("DELETE FROM space_grants WHERE space='r0'"));
  for(const stage of ["returned","delivery"]) {
    batchFault("document-revoked",stage,()=>db.exec("INSERT INTO document_access VALUES('d10',2,0)"));
    batchFault("deleted",stage,()=>db.exec("UPDATE space_items SET deleted=1 WHERE id='d10'"));
    batchFault("edited",stage,()=>db.exec("UPDATE space_items SET rev=3 WHERE id='d10'"));
    batchFault("expired-fact",stage,()=>db.exec(`UPDATE space_items SET kind='memory',
      extra='{"approved":1,"approvedRev":2,"effectiveUntil":1}' WHERE id='d10'`));
  }
  batchFault("expired-ticket","route",req=>{req.deadline=1;});
  batchFault("lagging-watermark","route",()=>{partitions.get("r0").epoch=4;});
  batchFault("authority-advanced","returned",()=>db.exec("UPDATE member SET epoch=6"));
  assert.equal(query(10,0).top,"d10");
}
for (const width of [1,10]) {
  const first=query(width,0);
  assert.equal(first.top,"d10");
  log({phase:"first",width,service:round(first.service),refs:first.refs,bytes:first.bytes});
  for(let cycle=1;cycle<=3;cycle++) for(const level of [1,10,50]) {
    const samples=[],before={...stats},cpu=process.cpuUsage(),begin=clock();
    for(let i=0;i<100;i+=level) {
      const arrival=clock();
      await Promise.all(Array.from({length:level},async (_,k)=>{
        await setImmediate();
        const wait=clock()-arrival;
        const result=query(width,i+k);
        samples.push({...result,wait,ms:clock()-arrival});
      }));
    }
    const elapsed=clock()-begin;
    const {user,system}=process.cpuUsage(cpu);
    const mean=key=>round(samples.reduce((n,s)=>n+s[key],0)/samples.length);
    const times=samples.map(s=>s.ms).sort((a,b)=>a-b);
    const means=Object.fromEntries(["route","local","verify","merge","delivery","service","wait","bytes"]
      .map(key=>[key,mean(key)]));
    log({phase:"hot",width,cycle,level,n:samples.length,p50:round(times[49]),p95:round(times[94]),
      p99:round(times[98]),max:round(times[99]),means,ms:round(elapsed),cpuMs:round((user+system)/1000),
      qps:round(100000/elapsed),statements:stats.statements-before.statements,
      rows:stats.deliveredRows-before.deliveredRows,peakRssMiB:round(process.resourceUsage().maxRSS/1024)});
  }
}
faults();
db.close();
log({phase:"end",ok:true});
