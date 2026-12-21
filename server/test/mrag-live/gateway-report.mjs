// Offline diagnostic. Both files must be extracted from the same job: the
// gateway trace identifies queries by index only and cannot attest a release.
import { readFileSync } from "node:fs";
import { inspect as inspectLive } from "./report.mjs";
import { gatewayCalls } from "./gateway.mjs";

const kinds = ["embedding", "rerank", "llm"];
function check(ok) {
  if (!ok) throw Error("Invalid gateway evidence");
}
function validate(row, index) {
  check(row && typeof row === "object" && !Array.isArray(row) &&
    Object.keys(row).length === 2 && Object.hasOwn(row,"index") &&
    Object.hasOwn(row,"calls") && row.index === index);
  return {index, calls:gatewayCalls(row.calls, kinds)};
}

// Nearest rank over observed calls only. Keep a true zero distinct from an
// absent observation. In particular the two timings need not share a clock.
function distribution(values) {
  values.sort((a,b) => a-b);
  const rank = p => values[Math.ceil(p * values.length / 100) - 1] ?? null;
  return {n:values.length, p50:rank(50), p95:rank(95), p99:rank(99), max:values.at(-1) ?? null};
}

function summarize(rows, kind) {
  const ttfb = [], origin = [], difference = [], colos = {};
  let attempts = 0, okQueries = 0, completeOriginQueries = 0, missingColo = 0;
  for (const {calls} of rows) {
    const selected = calls.filter(c => c.kind === kind);
    attempts += selected.length;
    const success = selected.filter(c => c.ok);
    if (!success.length) continue;
    okQueries++;
    if (success.every(c => c.originMs !== null)) completeOriginQueries++;
    for (const {ttfbMs,originMs,colo} of success) {
      ttfb.push(ttfbMs);
      if (colo === null) missingColo++;
      else colos[colo] = (colos[colo] ?? 0) + 1;
      if (originMs === null) continue;
      origin.push(originMs);
      difference.push(ttfbMs - originMs);
    }
  }
  return {attempts, ok:ttfb.length, failed:attempts-ttfb.length, okQueries, completeOriginQueries,
    originCoverage:ttfb.length ? origin.length/ttfb.length : null,
    negativeDifferences:difference.filter(n => n < 0).length,
    ttfbMs:distribution(ttfb), originMs:distribution(origin),
    ttfbMinusOriginMs:distribution(difference), colos, missingColo};
}

// Sum every successful retrieval attempt within the same query. Never pair
// different requests, add marginal P95s, or treat missing origins as zero.
function retrievalPair(rows, target) {
  const totals = [];
  for (const {calls} of rows) {
    const success = calls.filter(c => c.ok && c.kind !== "llm");
    if (!success.some(c => c.kind === "embedding") || !success.some(c => c.kind === "rerank") ||
        success.some(c => c.originMs === null)) continue;
    totals.push(success.reduce((sum,c) => sum + c.originMs, 0));
  }
  const missing = rows.length - totals.length;
  const observedP95 = distribution(totals).p95;
  const over = totals.filter(n => n > target).length;
  return {observed:totals.length, missing, coverage:totals.length/rows.length,
    observedP95, p95:missing ? null : observedP95, observedOver:over,
    over:missing ? null : over, overBounds:[over,over+missing]};
}

export function inspect(live, gateway) {
  const base = inspectLive(live);
  check(Array.isArray(gateway) && gateway.length === base.queries);
  const linked = Array.from(gateway, (row,i) => validate(row, live[i+2].index));
  let offset = 0;
  const tiers = base.tiers.map(({phase,level,n,targetMs,retrievalMs}) => {
    const rows = linked.slice(offset, offset+n);
    offset += n;
    return {phase, level, n, targetMs, liveRetrievalP95Ms:retrievalMs.p95,
      models:Object.fromEntries(kinds.map(kind => [kind, summarize(rows, kind)])),
      retrievalOriginMs:retrievalPair(rows, targetMs)};
  });
  const {contract,revision,fixture,models,queries,liveChain,retrievalPass} = base;
  return {contract, revision, fixture, models, queries, liveChain, retrievalPass,
    diagnosticOnly:true, fullMatrix:false, complete24h:false, tiers};
}

function read(path) {
  // The runner emits compact JSON.stringify records. Reject duplicate keys
  // that could silently shadow observations during JSON.parse.
  return readFileSync(path === "-" ? 0 : path, "utf8").trimEnd().split(/\r?\n/).map(line => {
    const row = JSON.parse(line);
    check(JSON.stringify(row) === line);
    return row;
  });
}

if (import.meta.main) {
  try {
    check(process.argv.length === 4);
    console.log(JSON.stringify(inspect(read(process.argv[2]),read(process.argv[3])), null, 2));
  } catch {
    console.log(JSON.stringify({diagnosticOnly:true, fullMatrix:false, complete24h:false,
      error:"invalid-or-incomplete"}));
    process.exitCode = 1;
  }
}
