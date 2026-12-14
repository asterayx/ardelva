// Standalone benchmark. No credentials, no network or persistent input files.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setImmediate as defer, setTimeout as sleep } from "node:timers/promises";
import { open } from "./sql.mjs";
import { seed, createQuery } from "./fixture.mjs";

const { values } = parseArgs({ options: {
  domain: { type:"string" }, size: { type:"string" }, samples: { type:"string", default:"1" },
  soak: { type:"string", default:"0" }, maxBatchMs: { type:"string", default:"20000" },
  experimental: { type:"boolean", default:false }, compareLexical: { type:"boolean", default:false }, levels: { type:"string", default:"1,10,50" }, strict: { type:"boolean", default:false },
} });
const {domain} = values;
const size = Number(values.size);
const samples = Number(values.samples);
const soak = Number(values.soak);
const maxBatchMs = Number(values.maxBatchMs);
const levels = values.levels.split(",").map(Number);
assert.ok(["personal","org","sparse"].includes(domain));
assert.ok(size >= 100 && size % 100 === 0 && size <= (domain === "personal" ? 100000 : 500000));
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 10000);
assert.ok(Number.isInteger(soak) && soak >= 0 && soak <= 86400);
assert.ok(maxBatchMs >= 100 && maxBatchMs <= 300000);
assert.ok(levels.length <= 3 && levels.every(n => [1,10,50].includes(n)));
assert.ok(global.gc, "run with --expose-gc");
const space = statfsSync(tmpdir());
assert.ok(space.bavail * space.bsize > size * 30000 + 1024**3, "insufficient scratch space");
assert.ok(!values.compareLexical || (!soak && domain!=="personal"));
assert.ok(!values.experimental || domain==="personal");
const dir = mkdtempSync(join(tmpdir(),"mrag-synthetic-"));
const path = join(dir,"fixture.db");
const round = v => +v.toFixed(2);
const mib = n => round(n / 2**20);
const log = row => console.log(JSON.stringify(row));
const cpuMs = since => {
  const usage = process.cpuUsage(since);
  return round((usage.user + usage.system)/1000);
};
function retained() {
  global.gc();
  global.gc();
  const {heapUsed,arrayBuffers} = process.memoryUsage();
  return heapUsed + arrayBuffers;
}
const memory = () => ({
  rssMiB:mib(process.memoryUsage().rss),
  peakRssMiB:mib(process.resourceUsage().maxRSS*1024),
});
const p95Target = domain === "personal" ? 150 : 500;
let failed = false;
try {
  globalThis.fetch = async () => { throw Error("external requests disabled"); };
  log({phase:"setup",runtime:process.version,sqlite:process.versions.sqlite,domain,size,
    samples,levels,soak,maxBatchMs,p95Target,dimensions:1024,...(values.experimental ? {experimental:true} : {})});
  const start = performance.now(), cpu = process.cpuUsage();
  const writer = open(path);
  for(let offset = 0; offset < size; offset+=1000){
    writer.db.exec("BEGIN");
    seed(writer.sql,domain,offset,Math.min(size-offset,1000));
    writer.db.exec("COMMIT");
  }
  const table = domain === "personal" ? "memory_chunks" : "team_passages";
  const count = writer.sql.exec("SELECT count(*) n FROM " + table).one().n;
  assert.equal(count,size);
  writer.db.close();
  const bytes = statSync(path).size;
  log({phase:"seed",ms:round(performance.now()-start),cpuMs:cpuMs(cpu),bytes,count,...memory()});
  for (const lexicalOnly of values.compareLexical && domain!=="personal" ? [true,false] : [false]) {
    if (values.compareLexical) log({phase:"mode",lexicalOnly});
    const violations = new Set();
    if(bytes >= 1e10) violations.add("db-capacity");
    const {db,sql,stats} = open(path);
    const base = retained();
    const before = performance.now();
    const query = createQuery(sql,domain,size,lexicalOnly,values.experimental);
    const initMs = round(performance.now()-before);
    let cursor = 0;
    async function batch(level) {
      const at = performance.now();
      // All requests share an admission time. Each queued job awaits its own event-loop turn.
      return Promise.all(Array.from({length:level}, async () => {
        const index = cursor++;
        await defer();
        const result = await query(index);
        return { ...result, ms:round(performance.now()-at) };
      }));
    }
    const first = (await batch(1))[0];
    const delta = mib(retained() - base);
    log({phase:"first",initMs,...first,retainedDeltaMiB:delta,...memory(),...stats});
    if(domain==="personal" && delta > 32) violations.add("personal-retained");
    if (!first.found || first.partial) violations.add("first-evidence");
    let serviceMs = first.ms;
    const until = performance.now() + 1000 * soak;
    let cycle=0;
    do {
      cycle++;
      for(const level of levels) {
        if (level * serviceMs > maxBatchMs || memory().rssMiB > 2048) {
          log({phase:"skipped",cycle,level,serviceMs,maxBatchMs,...memory()});
          violations.add("capacity-guard");
          continue;
        }
        const cpu = process.cpuUsage();
        const prev = {...stats};
        const begin = performance.now();
        const rows = [];
        let aborted = false;
        while (rows.length < samples) {
          const a=performance.now();
          rows.push(...await batch(level));
          serviceMs = round((performance.now()-a)/level);
          if (level * serviceMs > maxBatchMs || memory().rssMiB > 2048) {
            aborted = true;
            violations.add("capacity-guard");
            break;
          }
        }
        const sorted = rows.map(r => r.ms).sort((a,b) => a-b);
        const q = p => sorted[Math.ceil(p*rows.length)-1];
        if (q(.95)>p95Target) violations.add("p95");
        const missed = rows.filter(r => !r.found).length;
        const partial = rows.filter(r => r.partial).length;
        if (missed || partial) violations.add("evidence");
        log({ phase:"hot",cycle,level,n:rows.length,p50:q(.5),p95:q(.95),p99:q(.99),missed,partial,
          ms:round(performance.now()-begin),cpuMs:cpuMs(cpu),statements:stats.statements-prev.statements,
          deliveredRows:stats.deliveredRows-prev.deliveredRows,...memory(),aborted });
      }
      if (violations.has("capacity-guard") || !soak || performance.now() >= until) break;
      await sleep(1000);
    } while (performance.now()<until);
    db.close();
    log({phase:"end",cycles:cycle,totalQueries:cursor,violations:[...violations],
      soakElapsedSec:round(soak+(performance.now()-until)/1000),...memory()});
    failed ||= violations.size>0;
  }
  if(values.strict && failed) process.exitCode = 1;
} finally {
  rmSync(dir,{recursive:true,force:true});
}
