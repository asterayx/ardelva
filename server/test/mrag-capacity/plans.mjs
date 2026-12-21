// Disposable SQL plan comparison on the synthetic 500k organization fixture.
// Changes are confined to this process. No writes, no network, no model calls.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createQuery } from "./fixture.mjs";
import { open } from "./sql.mjs";
import { eligible } from "../../src/org/knowledgeIndex.ts";
import { matchTerm } from "../../src/rag/postings.ts";
import { exactHits, identifiers } from "../../src/rag/lexical.ts";
import { rankPassages } from "../../src/org/knowledge.ts";
import { emptyConfig } from "../../src/types.ts";

globalThis.fetch = async () => { throw Error("external requests disabled"); };
const snapshot = process.argv[2];
assert.match(snapshot, /^mrag-synthetic-[A-Za-z0-9]{6}$/);
const {db,sql} = open(join(tmpdir(),snapshot,"fixture.db"),true);
const size = 500000;
assert.equal(sql.exec("SELECT count(*) n FROM team_passages").one().n,size);
assert.ok(sql.exec("SELECT text FROM team_passages WHERE id='d0' AND part=0").one().text.startsWith("MRC0000000 蓝杉验收"));
assert.equal(sql.exec("SELECT count(*) n FROM team_passages_fts_pending").one().n,0);
assert.equal(sql.exec("SELECT count(*) n FROM team_text_missing").one().n,0);
const log = row => console.log(JSON.stringify(row));
const round = n => +n.toFixed(2);
function timer() {
  const start = performance.now(), cpu = process.cpuUsage();
  return () => {
    const {user,system} = process.cpuUsage(cpu);
    return {ms:round(performance.now()-start),cpuMs:round((user+system)/1000)};
  };
}

// Keep the actual outer access checks, circular order, limit and ranking.
// Only preselect possible rowids using the two existing B-tree indexes.
const shown = new Set();
async function hybrid(index, prefilter) {
  const seen = createHash("sha256");
  let count = 0;
  const proxy = {exec(query,...args) {
    if (!query.includes("CASE WHEN p.signature IS ? THEN p.vector END vector")) return sql.exec(query,...args);
    assert.equal(JSON.parse(args[1]).length,1);
    if (prefilter) {
      query = query.replace("ORDER BY p.rowid LIMIT ?", `AND p.rowid IN (
        SELECT x.rowid FROM space_items z CROSS JOIN team_passages x ON x.id=z.id
        WHERE z.space IN (SELECT value FROM json_each(?)))
        ORDER BY p.rowid LIMIT ?`);
      args.splice(-1,0,args[1]);
    }
    if (!shown.has(prefilter)) {
      shown.add(prefilter);
      log({prefilter,plan:db.prepare("EXPLAIN QUERY PLAN "+query).all(...args).map(r=>r.detail)});
    }
    const cursor = sql.exec(query,...args);
    return { *[Symbol.iterator]() {
      for (const row of cursor) {
        assert.notEqual(row.id,"d0");
        assert.equal(Number(row.id.slice(1))%10, Number(JSON.parse(args[1])[0].slice(1)));
        count++;
        seen.update(row.id+":"+row.part+";");
        yield row;
      }
    }};
  }};
  // Pair the same deterministic circular origin in each test, including wrap.
  const original = Math.random;
  Math.random = () => index === 0 ? 0.2 : 0.94;
  const stop = timer();
  try {
    const result = await createQuery(proxy,"sparse",size)(index);
    const elapsed = stop();
    assert.ok(result.found && result.partial);
    assert.equal(count,8193);
    const digest = seen.digest("hex");
    log({mode:"hybrid",index,prefilter,count,digest,...result,...elapsed});
    return digest;
  } finally { Math.random = original; }
}

// Lexical-only single-document exact-code experiment. A real implementation would
// fall back on ambiguity or pending postings and recheck before use.
function exact(question, rooms, denied) {
  const codes=identifiers(question);
  if(codes.length!==1 || codes[0]!==question) return [];
  const rows=sql.exec(`SELECT i.space,s.name room,i.id,i.rev,i.title,p.part,p.text
    FROM team_passages_fts f CROSS JOIN team_passages p ON p.rowid=f.rowid
    CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON i.space=s.id
    WHERE team_passages_fts MATCH ? AND s.archived=0 AND i.space IN (SELECT value FROM json_each(?))
      AND i.id NOT IN (SELECT value FROM json_each(?)) AND ${eligible} LIMIT 3`,
    matchTerm("="+question),JSON.stringify(rooms),JSON.stringify(denied)).toArray();
  return rows.length<=2 && rows.every(r=>r.id===rows[0].id && exactHits(codes,r.title+" "+r.text)===1) ? rows : [];
}
const rooms = Array.from({length:10},(_,i)=>"r"+i);
assert.deepEqual(exact("MRC0000000",rooms,["d0"]),[]);
assert.deepEqual(exact("MRC0000027",["r0"],[]),[]);
assert.deepEqual(exact("MRC0000027 中文",rooms,[]),[]);
async function lexical(domain, useExact) {
  const baseline = createQuery(sql,domain,size,true);
  const stop=timer(), times=[];
  for(let index=0;index<50;index++) {
    if (!useExact) {
      const row=await baseline(index);
      assert.ok(row.found && !row.partial);
    } else {
      const target = 10 + ((index * 7919 + 17) % (size - 10));
      const query = "MRC"+String(target).padStart(7,"0");
      const scope = domain==="sparse" ? [rooms[Math.floor(target/10)%10]] : rooms;
      const docs = exact(query,scope,["d0"]);
      const valid = checked => assert.ok(checked.every(d=>scope.includes(d.space) && d.id!=="d0" && d.rev===2));
      valid(docs);
      const {sources}=await rankPassages(sql,docs,query,emptyConfig(),async()=>"",valid,
        scope,["d0"],false,new AbortController().signal);
      assert.equal(sources[0].id,"d"+Math.floor(target/10));
      assert.ok(sources.some(r=>r.part===target%10));
    }
    times.push(stop().ms);
  }
  log({mode:"lexical",domain,useExact,n:times.length,p95:times[47],...stop()});
}
for (const domain of ["org","sparse"]) {
  for (const direct of [false,true,true,false]) await lexical(domain,direct);
}
assert.equal(await hybrid(0,false),await hybrid(0,true));
assert.equal(await hybrid(1,true),await hybrid(1,false));
db.close();
log({phase:"end",ok:true});
