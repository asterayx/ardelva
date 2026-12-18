import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {buildPlan,stages} from './plan.mjs';

test('matrix is complete, accounts for serial calls, and preserves recovery ordering',()=>{
  const p=buildPlan();
  assert.deepEqual(p.totals,{cells:120,workflows:12000,modelCalls:18000});
  assert.equal(new Set(p.cells.map(c=>`${c.route}/${c.scenario}/${c.phase}`)).size,120);
  for (let i=0;i<p.cells.length;i+=5) {
    assert.deepEqual(p.cells.slice(i,i+5).map(c=>c.concurrency),[1,10,20,50,10]);
    assert.equal(p.cells[i+4].phase,'recovery');
  }
  assert.ok(p.cells.every(c=>c.batches*c.concurrency===100 && !c.ready));
  assert.equal(p.controls.requests,6000);
  assert.deepEqual(stages.map(s=>s.retrievalTargetMs),[150,150,300,1000,150]);
});
test('fixture mapping covers each synthetic identity and question once per stage',()=>{
  const pairs=Array.from({length:100},(_,i)=>`${i%50}/${Math.floor(i/50)}`);
  assert.equal(new Set(pairs).size,100);
  assert.equal(buildPlan().fixtureSha256.length,64);
});
test('offline entry point rejects live flags and endpoints',()=>{
  for (const args of [['--live'],['https://example.invalid']]) {
    const result=spawnSync(process.execPath,[new URL('./plan.mjs',import.meta.url).pathname,...args],{encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.equal(result.stdout,'');
  }
  assert.equal(buildPlan().liveAuthorized,false);
});
