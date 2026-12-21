import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as defer} from "node:timers/promises";
import {coldRecovery} from "./recovery.mjs";

const rooms=Array.from({length:10},(_,i)=>"r"+i);
const row=total=>({owner:-1,total,cursor:total});
test("cold recovery budgets the authoritative fixture, not the query",async()=>{
  for(const manifest of [null,row(500000),row(0),row(5101),{...row(5000),owner:0},{...row(50000),cursor:1}]){
    const restore=coldRecovery(manifest,256,rooms);
    assert.equal(await restore(rooms[0],assert.fail,assert.fail),false);
  }
  for(const [size,pages] of [[5000,2],[50000,20],[6400,3],[12800,6]]){
    // 1280 rows per room require an extra empty terminal page.
    const restore=coldRecovery(row(size),256,rooms);
    let checked=0,n=0,active=0,peak=0;
    assert.equal(await restore("unknown",assert.fail,assert.fail),false);
    const values=await Promise.all(rooms.map(room=>{
      let i=0;
      return restore(room,()=>checked++,async()=>{
        peak=Math.max(++active,peak);
        await defer();
        n++;
        active--;
        return ++i===pages;
      });
    }));
    assert.ok(values.every(Boolean));
    assert.equal(peak,3);
    assert.equal(n,rooms.length*pages);
    assert.equal(checked,2*n);
    assert.equal(await restore(rooms[0],assert.fail,assert.fail),false);
  }
});

test("cold recovery refuses an unfinished room and stops queued work",async()=>{
  const restore=coldRecovery(row(50000),256,rooms);
  let n=0;
  const ready=await Promise.all(rooms.map(room=>restore(room,()=>{},async()=>{
    await defer();
    n++;
    return false;
  })));
  assert.ok(!ready.some(Boolean));
  assert.ok(n>0 && n<=60);
});

test("revocation or expiry while fetching invalidates readiness and cancels queued pages",async()=>{
  const restore=coldRecovery(row(50000),256,rooms);
  let revoked=false,n=0;
  const results=await Promise.allSettled(rooms.map(room=>restore(room,()=>{
    if(revoked)throw Error("stale");
  },async()=>{
    n++;
    await defer();
    revoked=true;
    return true;
  })));
  assert.equal(n,3);
  assert.ok(results.every(r=>r.status==="rejected"?r.reason.message==="stale":r.value===false));
});
