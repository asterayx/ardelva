// Run with Node 24 from the repository root. Offline only.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { targetMs } from "../../../server/test/mrag-scale/tiers.mjs";

const dir = "docs/memory-rag/results/live/";
const read = name => readFileSync(dir + name, "utf8");
const rows = name => read(name + ".jsonl").trimEnd().split("\n").map(line => JSON.parse(line));
const check = (script, name, exit, ...args) => {
  const result = spawnSync(process.execPath, [script, dir + name + ".jsonl", ...args], {encoding:"utf8"});
  assert.ifError(result.error);
  assert.equal(result.status, exit, name);
  const verdict = JSON.parse(result.stdout);
  assert.deepEqual(verdict, JSON.parse(read(name + "-verdict.json")), name);
  assert.equal(verdict.fullMatrix, false);
  assert.equal(verdict.complete24h, false);
  return verdict;
};

for (const [name, exit] of [["counts-full", 1], ["counts-replay", 0]]) {
  check("docs/memory-rag/experiments/check-domain.mjs", name, exit);
}
const capacity = rows("counts-replay");
for (const flag of ["stageIndex","indexedCounts","snapshot"]) assert.equal(capacity[0][flag], true);
assert.equal(capacity.reduce((sum, row) => sum + (row.prepared ?? 0), 0), 50);
assert.equal(rows("counts-stage").at(-1).seed, 36); // interrupted preparation
for (const [name, exit] of [["dispatch-mixed", 1], ["dispatch-indexed", 0]]) {
  check("server/test/mrag-scale/hosted-report.mjs", name, exit, "isolation");
  const status = JSON.parse(read(name + "-status.txt"));
  assert.equal(status.outbound, 0);
  assert.equal(status.snapshot, true);
  assert.equal(!!status.indexedCounts, !exit);
  if (!exit) {
    for (const cycle of [1, 2]) for (const domain of ["personal", "org"]) {
      const group = status.trace.filter(r => r.cycle === cycle && r.domain === domain);
      assert.ok(group.every(r => r.status === 200));
      const writes = group.filter(r => r.op === (cycle === 1 ? "rebuild" : "write"));
      const queries = group.filter(r => r.op === "query");
      assert.equal(queries.length, 50);
      assert.ok(queries.some(q => writes.some(w => q.start < w.end && w.start < q.end)));
    }
  }
}

const runs = [
  ["cf-682068e-1", "682068e2af927d354469ddd8e3fb1aa03c2de163", 1],
  ["cf-a8374d6", "a8374d698e8e2af9cd326350de71d3cfbfa1116b", 0],
];
const output = [];
for (const [name, revision, exit] of runs) {
  const verdict = check("server/test/mrag-live/report.mjs", name, exit);
  const all = rows(name);
  assert.equal(all[0].revision, revision);
  assert.equal(all.at(-1).revision, revision);
  assert.equal(all.at(-1).cleared, 50);
  const queries = all.filter(r => r.event === "query");
  assert.equal(queries.length, all.at(-1).queries);
  assert.equal(verdict.liveChain, !exit);
  assert.equal(all.length, queries.length + 3);
  assert.deepEqual(all[1], {event:"ready", users:50, facts:100});
  const fixture = createHash("sha256").update(readFileSync("server/test/mrag-live/synthetic.json")).digest("hex");
  assert.deepEqual(all[0], {event:"setup", contract:"live-v1", revision, fixture, users:50,
    models:["Qwen3-Embedding-8B","Qwen3-Reranker-4B","inkling-2-small"]});
  if (name === "cf-682068e-1") {
    assert.deepEqual(all.at(-1), {event:"end", ok:false, queries:350, attempted:50, cleared:50, revision, stage:"measure"});
    assert.equal(queries.filter(q => q.ok).length, 327);
    assert.ok(queries.every(q => q.ok || (q.index >= 300 && q.ok === false && q.error === "answer")));
  }
  for (const [index, row] of queries.entries()) {
    assert.equal(row.index, index);
    assert.equal(row.user, index % 50);
    assert.equal(row.phase, index < 400 ? "hot" : "recovery");
    assert.equal(row.level, [1,10,20,50,10][Math.floor(index/100)]);
    if (!row.ok) continue;
    for (const k of ["embedMs","rerankMs","searchMs","retrievalMs","firstMs","doneMs","askMs"]) {
      assert.ok(Number.isFinite(row[k]) && row[k] >= 0);
    }
    assert.ok(row.embedMs + row.rerankMs <= row.searchMs);
    assert.ok(row.retrievalMs > 0 && row.retrievalMs < 4000 && row.retrievalMs <= row.firstMs);
    assert.ok(row.firstMs <= row.doneMs && row.doneMs < 30000 && row.askMs > 0);
    assert.ok(Math.abs(row.doneMs - row.retrievalMs - row.askMs) <= 0.002);
  }
  const tiers = [];
  for (let i=0; i<queries.length; i+=100) {
    const group = queries.slice(i, i+100);
    // Never compute a tier distribution over successful samples only.
    if (group.length !== 100 || !group.every(row => row.ok)) break;
    const {phase, level} = group[0];
    const target = targetMs("personal", level);
    const spans = group.map(q => q.embedMs + q.rerankMs).sort((a,b) => a-b);
    tiers.push({phase, level, target, modelPairP95:spans[94],
      slowerStageP95:group.map(q => Math.max(q.embedMs,q.rerankMs)).sort((a,b) => a-b)[94],
      pairOver:spans.filter(ms => ms > target).length,
      searchOver:group.filter(q => q.searchMs > target).length,
      clientOver:group.filter(q => q.retrievalMs > target).length});
  }
  output.push({revision, measured:queries.length, successful:queries.filter(r => r.ok).length, tiers});
}
console.log(JSON.stringify(output, null, 2));
