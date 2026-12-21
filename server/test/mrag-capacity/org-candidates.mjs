// Synthetic disk only. Run after creating the 500k snapshot in run.mjs.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "./sql.mjs";
import { candidates } from "../../src/org/knowledge.ts";

const snapshot=process.argv[2];
assert.match(snapshot,/^mrag-synthetic-[A-Za-z0-9]{6}$/);
const {db,sql,stats}=open(join(tmpdir(), snapshot,"fixture.db"),true);
const size=500_000;
assert.equal(sql.exec("SELECT count(*) n FROM team_passages").one().n,size);
assert.ok(sql.exec("SELECT text FROM team_passages WHERE id='d0' AND part=0").one().text.startsWith("MRC0000000 蓝杉验收"));
assert.equal(sql.exec("SELECT count(*) n FROM team_passages_fts_pending").one().n,0);
const rooms=Array.from({length:10},(_,i)=>"r"+i);
for (const domain of ["org","sparse"]) {
  for (const intent of ["id","condition","terms"]){
    const ms=[],count=50, before=stats.deliveredRows, constructed=stats.statements;
    const begin=performance.now();
    const cpu=process.cpuUsage();
    for(let i=0;i<count;i++) {
      const target=10+((i*7919+17)%(size-10));
      const key="MRC"+String(target).padStart(7,"0");
      const scope=domain==="org"?rooms:[rooms[Math.floor(target/10)%10]];
      const q=intent==="terms"?"蓝杉验收交付回款节点":intent==="id"?key:key+" 对应的验收回款节点是什么？";
      const {docs,partial}=candidates(sql,scope,q,["d0"]);
      assert.ok(!partial && docs.length>0);
      assert.ok(docs.every(d=>scope.includes(d.space) && d.id!=="d0" && d.rev===2));
      if(intent!=="terms") assert.ok(docs.some(d=>d.id==="d"+Math.floor(target/10)&&d.part===target%10));
      ms.push(+(performance.now()-begin).toFixed(2));
    }
    const elapsed=process.cpuUsage(cpu);
    console.log(JSON.stringify({domain,intent,count,p95:ms[47],max:ms[49],cpuMs:(elapsed.user+elapsed.system)/1000,
      statements:stats.statements-constructed,deliveredRows:stats.deliveredRows-before}));
  }
}
db.close();
