import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "./report.mjs";

function samples() {
  const fixture = createHash("sha256").update(readFileSync(new URL("./synthetic.json", import.meta.url))).digest("hex");
  const revision = "1".repeat(40);
  const events = [
    {event:"setup", contract:"live-v1", revision, fixture, users:50,
      models:["Qwen3-Embedding-8B", "Qwen3-Reranker-4B", "inkling-2-small"]},
    {event:"ready", users:50, facts:100},
  ];
  for (let index=0; index<500; index++) {
    const level = [1,10,20,50,10][Math.floor(index/100)];
    const phase = index < 400 ? "hot" : "recovery";
    const retrievalMs = 100-index%100;
    events.push({event:"query", index, user:index%50, level, phase, ok:true,
      embedMs:0, rerankMs:0, searchMs:0, retrievalMs, firstMs:retrievalMs+1,
      doneMs:retrievalMs+2, askMs:2.001});
  }
  events.push({event:"end", ok:true, queries:500, attempted:50, cleared:50, revision});
  return events;
}

function change(row, ms) {
  Object.assign(row, {retrievalMs:ms, firstMs:ms+1, doneMs:ms+2});
}

test("live replay separates five tier budgets from functional and full capacity evidence", () => {
  const report = inspect(samples());
  assert.ok(report.liveChain && report.retrievalPass && report.retrievalP95Pass);
  assert.equal(report.fullMatrix, false);
  assert.equal(report.complete24h, false);
  assert.deepEqual(report.tiers.map(t => t.targetMs), [150,150,300,1000,150]);
  for (const tier of report.tiers) {
    assert.deepEqual(tier.retrievalMs, {p50:50,p95:95,p99:99,max:100});
    assert.equal(tier.firstMs.p95, 96);
    assert.equal(tier.doneMs.p95, 97);
  }
});

test("nearest-rank equality is valid, one slow recovery can still miss the deadline", () => {
  const events = samples();
  for (let i=402; i<502; i++) change(events[i], i<407 ? 151 : 150);
  assert.ok(inspect(events).retrievalPass);
  change(events[402], 4000);
  const missed = inspect(events);
  assert.ok(missed.liveChain && missed.retrievalP95Pass && !missed.retrievalPass);
  assert.equal(missed.retrievalDeadlineMisses, 1);
  assert.equal(missed.tiers.at(-1).retrievalDeadlineMisses, 1);
  change(events[407], 150.001);
  assert.equal(inspect(events).retrievalP95Pass, false);
});

test("wrong model or fixture, skipped tiers, failed queries and incomplete cleanup fail closed", () => {
  for (const mutate of [
    a=>a.pop(), a=>a.splice(2,1), a=>a.push(a[0]), a=>a[0].fixture="a".repeat(64),
    a=>a[0].contract="live-v2", a=>a[0].models.reverse(), a=>a[1].facts--,
    a=>a[2].ok=false, a=>a[52].user++, a=>a[202].level=10, a=>a[402].phase="hot",
    a=>a[304]=a[303], a=>a[2].rawBody="private", a=>a.at(-1).queries--,
    a=>a.at(-1).cleared--, a=>a.at(-1).revision="2".repeat(40), a=>a.at(-1).ok=false,
  ]) {
    const rows = samples();
    mutate(rows);
    assert.throws(() => inspect(rows), /incomplete/);
  }
});

test("invalid or inconsistent timing samples cannot be dropped from percentiles", () => {
  for (const patch of [{searchMs:undefined}, {embedMs:null}, {rerankMs:Infinity},
    {embedMs:-1}, {searchMs:5,embedMs:3,rerankMs:3}, {askMs:0}, {firstMs:99},
    {firstMs:103}, {firstMs:NaN}, {doneMs:30000,askMs:29900}, {retrievalMs:"100"}]) {
    const rows = samples();
    Object.assign(rows[2], patch);
    assert.throws(() => inspect(rows), /incomplete/);
  }
});

function cli(input) {
  return spawnSync(process.execPath, [fileURLToPath(new URL("./report.mjs", import.meta.url)), "-"],
    {input, encoding:"utf8"});
}

test("CLI returns success for a complete functional trace but exposes its P95 failure", () => {
  const events = samples();
  for (let i=302; i<308; i++) change(events[i], 1100);
  const result = cli(events.map(row=>JSON.stringify(row)).join("\n"));
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.ok(report.liveChain && !report.retrievalPass && !report.retrievalP95Pass);
});

test("CLI rejects malformed input without echoing its contents", () => {
  const result = cli("PRIVATE-TEST-MATERIAL");
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).liveChain, false);
  assert.equal(result.stderr, "");
  assert.ok(!result.stdout.includes("PRIVATE"));
});
