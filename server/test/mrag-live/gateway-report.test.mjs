import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "./gateway-report.mjs";

const archive = fileURLToPath(new URL("../../../docs/memory-rag/results/live/cf-a8374d6.jsonl", import.meta.url));
// Pair the archived protocol shape with synthetic responses for tests only.
const live = readFileSync(archive,"utf8").trimEnd().split("\n").map(line => JSON.parse(line));
function call(kind, originMs=75, ttfbMs=80, colo="CMH", ok=true) {
  return {kind, originMs, ttfbMs, colo, ok};
}
function sample() {
  return Array.from({length:500}, (_,index) => ({
    index, calls:[call("embedding"),call("rerank"),call("llm",500,600,"PIT")],
  }));
}

test("five independent tiers retain the live retrieval verdict, even with perfect gateway coverage", () => {
  const gateway = sample();
  const report = inspect(live,gateway);
  assert.ok(report.liveChain && report.diagnosticOnly && !report.retrievalPass);
  assert.ok(!report.fullMatrix && !report.complete24h);
  assert.deepEqual(report.tiers.map(t => t.targetMs),[150,150,300,1000,150]);
  assert.equal(report.tiers.at(-1).phase,"recovery");
  for(const tier of report.tiers) {
    assert.equal(tier.retrievalOriginMs.p95,150);
    assert.equal(tier.retrievalOriginMs.over,0);
    assert.equal(tier.models.embedding.attempts,100);
    assert.equal(tier.models.rerank.originCoverage,1);
    assert.deepEqual(tier.models.llm.colos,{PIT:100});
  }
});

test("pair before ranking, include successful retries, preserve negative differences and failed attempt counts", () => {
  const gateway = sample();
  for(let i=0;i<100;i++) {
    const a = i<50 ? 120 : 30;
    gateway[i].calls=[call("embedding", a, 80), call("rerank",150-a)];
  }
  gateway[0].calls.push(call("embedding",10,20,null),call("embedding",60000,60000,"PIT",false));
  const {models,retrievalOriginMs} = inspect(live,gateway).tiers[0];
  const e=models.embedding;
  assert.equal(e.attempts,102);
  assert.equal(e.ok,101);
  assert.equal(e.failed,1);
  assert.equal(e.okQueries,100);
  assert.equal(e.negativeDifferences,50);
  assert.deepEqual(e.colos,{CMH:100});
  assert.equal(e.missingColo,1);
  assert.deepEqual(e.ttfbMinusOriginMs,{n:101,p50:10,p95:50,p99:50,max:50});
  assert.equal(e.originMs.p95+models.rerank.originMs.p95,240);
  assert.equal(retrievalOriginMs.p95,150);
  assert.equal(retrievalOriginMs.over,1);
});

test("report incomplete and missing origin samples without zero imputation or survivor-only tier conclusions", () => {
  const gateway=sample();
  for(let i=400;i<500;i++) gateway[i].calls=[];
  gateway[400].calls=[call("embedding",0,0),call("rerank",151)];
  gateway[401].calls=[call("embedding",null,0),call("rerank",17)];
  gateway[402].calls=[call("embedding",1),call("rerank",1),call("rerank",null)];
  gateway[403].calls=[call("embedding",1),call("rerank",5,1,"CMH",false)];
  const {models,retrievalOriginMs} = inspect(live,gateway).tiers.at(-1);
  assert.deepEqual(retrievalOriginMs,{observed:1,missing:99,coverage:0.01,observedP95:151,p95:null,
    observedOver:1,over:null,overBounds:[1,100]});
  assert.equal(models.llm.originCoverage,null);
  assert.deepEqual(models.llm.originMs,{n:0,p50:null,p95:null,p99:null,max:null});
  assert.equal(models.embedding.originCoverage,0.75);
  assert.equal(models.embedding.ttfbMs.p50,0);
  assert.equal(models.embedding.originMs.n,3);
  assert.equal(models.rerank.completeOriginQueries,2);
});

test("per-tier nearest rank is calculated on each call and each complete pair", () => {
  const gateway=sample();
  for(let i=0;i<100;i++) gateway[300+i].calls=[call("embedding",100-i),call("rerank",907)];
  const burst=inspect(live,gateway).tiers[3];
  assert.deepEqual(burst.models.embedding.originMs,{n:100,p50:50,p95:95,p99:99,max:100});
  assert.equal(burst.retrievalOriginMs.p95,1002);
  assert.equal(burst.retrievalOriginMs.over,7);
});

test("strictly join the verified live release and reject omitted, reordered or untrusted diagnostics", () => {
  assert.throws(()=>inspect(live.slice(0,-1),sample()));
  const changed=structuredClone(live);
  changed[247].ok=false;
  assert.throws(()=>inspect(changed,sample()));
  for(const mutate of [
    a=>a.pop(), a=>a.push(a[1]), a=>a.reverse(), a=>a[17]=a[16],
    a=>a[0].index="0", a=>a[0].extra=null, a=>a[0].calls=null,
    a=>a[0].calls=Array(25).fill(call("embedding")), a=>delete a[0].calls[0].originMs,
    a=>a[0].calls[0].headers={}, a=>a[0].calls[0].kind="chat",
    a=>a[0].calls[0].ok=1, a=>a[0].calls[0].colo="CMH-1",
    a=>a[0].calls[0].colo=["CMH"], a=>a[0].calls[0].originMs=-1, a=>a[0].calls[0].originMs=1.5,
    a=>a[0].calls[0].originMs=60001, a=>a[0].calls[0].ttfbMs=null,
    a=>a[0].calls[0].ttfbMs=NaN, a=>a[0].calls[0].ttfbMs=Infinity,
  ]) {
    const rows=sample();
    mutate(rows);
    assert.throws(()=>inspect(live,rows),/invalid gateway/i);
  }
});

test("CLI accepts two files or stdin and never echoes malformed records", () => {
  const cli=input=>spawnSync(process.execPath,
    [fileURLToPath(new URL("./gateway-report.mjs",import.meta.url)),archive,"-"], {input,encoding:"utf8"});
  const input=sample().map(r=>JSON.stringify(r)).join("\n");
  const result=cli(input);
  assert.equal(result.status,0);
  assert.deepEqual(JSON.parse(result.stdout),inspect(live,sample()));
  for(const text of ["PRIVATE-INPUT",input.replace('{"index":0','{"index":"PRIVATE-INPUT","index":0')]) {
    const failed=cli(text);
    assert.equal(failed.status,1);
    assert.equal(failed.stderr,"");
    assert.ok(!failed.stdout.includes("PRIVATE"));
    assert.equal(JSON.parse(failed.stdout).error,"invalid-or-incomplete");
  }
});
