// Offline replay of the live personal search + explicit Quick Ask protocol.
// This small real-model exercise cannot certify full capacity or the 24h run.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { targetMs } from "../mrag-scale/tiers.mjs";

const models = ["Qwen3-Embedding-8B", "Qwen3-Reranker-4B", "inkling-2-small"];
const plan = [["hot",1], ["hot",10], ["hot",20], ["hot",50], ["recovery",10]];
const metrics = ["embedMs", "rerankMs", "searchMs", "retrievalMs", "firstMs", "doneMs", "askMs"];
const perTier = 100;
const queries = plan.length * perTier;
const deadlineMs = 4000;

function check(ok) {
  if (!ok) throw Error("Invalid or incomplete live evidence");
}

function distribution(rows, key) {
  const sorted = rows.map(row => row[key]).sort((a,b) => a-b);
  const rank = p => sorted[Math.ceil(p * sorted.length / 100) - 1];
  return {p50:rank(50), p95:rank(95), p99:rank(99), max:sorted.at(-1)};
}

function verifyQuery(row, phase, level, index) {
  const identity = {event:"query", phase, level, index, user:index%50, ok:true};
  check(row && Object.keys(row).length === Object.keys(identity).length + metrics.length);
  check(Object.entries(identity).every(([k,v]) => row[k] === v));
  check(metrics.every(key => Number.isFinite(row[key]) && row[key] >= 0));
  // Compare within each clock only. Worker time can stand still between I/O
  // events. Client durations are independently rounded to 0.001 ms.
  check(row.embedMs + row.rerankMs <= row.searchMs);
  check(row.retrievalMs > 0 && row.askMs > 0 && row.retrievalMs <= row.firstMs &&
    row.firstMs <= row.doneMs && row.doneMs < 30000);
  check(Math.abs(row.doneMs - row.retrievalMs - row.askMs) <= 0.002);
}

export function inspect(events) {
  check(Array.isArray(events) && events.length === queries + 3);
  const revision = events[0]?.revision;
  check(typeof revision === "string" && /^[a-f0-9]{40}$/.test(revision));
  const fixture = createHash("sha256").update(readFileSync(new URL("./synthetic.json", import.meta.url))).digest("hex");
  check(isDeepStrictEqual(events[0], {event:"setup", contract:"live-v1", revision, fixture, users:50, models}));
  check(isDeepStrictEqual(events[1], {event:"ready", users:50, facts:100}));
  check(isDeepStrictEqual(events.at(-1), {event:"end", ok:true, queries, attempted:50, cleared:50, revision}));

  const tiers = plan.map(([phase, level], i) => {
    const start = i * perTier;
    const rows = events.slice(start+2, start+2+perTier);
    for (let j=0; j<perTier; j++) verifyQuery(rows[j], phase, level, start+j);
    const times = Object.fromEntries(metrics.map(key => [key, distribution(rows, key)]));
    const limit = targetMs("personal", level);
    const expired = rows.filter(row => row.retrievalMs >= deadlineMs).length;
    return {phase, level, n:perTier, ...times, targetMs:limit,
      retrievalP95Pass:times.retrievalMs.p95 <= limit, retrievalDeadlineMisses:expired};
  });
  const retrievalP95Pass = tiers.every(t => t.retrievalP95Pass);
  const retrievalDeadlineMisses = tiers.reduce((n,t) => n+t.retrievalDeadlineMisses, 0);
  return {contract:"live-v1", revision, fixture, models, liveChain:true, queries, cleared:50,
    retrievalP95Pass, deadlineMs, retrievalDeadlineMisses,
    retrievalPass:retrievalP95Pass && !retrievalDeadlineMisses,
    fullMatrix:false, complete24h:false, tiers};
}

if (import.meta.main) {
  try {
    check(process.argv.length === 3);
    const input = readFileSync(process.argv[2] === "-" ? 0 : process.argv[2], "utf8").trimEnd();
    const events = input.split(/\r?\n/).map(line => JSON.parse(line));
    console.log(JSON.stringify(inspect(events), null, 2));
  } catch {
    // Never print parse errors, filenames, response bodies or credentials.
    console.log(JSON.stringify({liveChain:false, retrievalPass:false, fullMatrix:false,
      complete24h:false, error:"invalid-or-incomplete"}));
    process.exitCode = 1;
  }
}
