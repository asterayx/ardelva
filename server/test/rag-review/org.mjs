// Synthetic SQLite subset. No remote model, ACL cost or production records.
import { candidates, rankPassages } from "../../src/org/knowledge.ts";
import { initKnowledge, signatureFor } from "../../src/org/knowledgeIndex.ts";
import { backfillPostings } from "../../src/rag/postings.ts";
import { EmbeddingClient } from "../../src/memory/retrieval.ts";
import { defaultConfig } from "../../src/defaults.ts";
import { DatabaseSync } from "node:sqlite";
const cfg = defaultConfig(false, { baseURL: "https://example.invalid/v1" });
cfg.services = cfg.services.filter((x) => x.kind === "openaiEmbedding");
const sig = signatureFor(cfg.services[0]);
const v = new Float32Array(1024).fill(1 / 32);
EmbeddingClient.prototype.embedOne = async () => v;
const db = new DatabaseSync(":memory:");
const sql = {
  exec(stmt, ...args) {
    if (/^\s*CREATE/i.test(stmt)) {
      db.exec(stmt);
      return;
    }
    const s = db.prepare(stmt);
    if (!s.columns().length) {
      s.run(...args);
      return;
    }
    return {
      one: () => s.get(...args),
      toArray: () => s.all(...args),
      [Symbol.iterator]: () => s.iterate(...args),
    };
  },
};
db.exec(`CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER);
CREATE TABLE space_items(space TEXT,id TEXT PRIMARY KEY,title TEXT,kind TEXT,rev INTEGER,author TEXT,modified INTEGER,deleted INTEGER,extra TEXT);
CREATE INDEX space_items_list ON space_items(space,modified);
CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT,PRIMARY KEY(item,rev));
CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);
CREATE TABLE document_grants(item TEXT PRIMARY KEY);
CREATE TABLE team_passages(id TEXT,rev INTEGER,part INTEGER,text TEXT,signature TEXT,vector BLOB,PRIMARY KEY(id,part));
BEGIN`);
const rooms = Array.from({ length: 10 }, (_, i) => "r" + i);
for (const r of rooms) db.prepare("insert into spaces values(?,?,0)").run(r, r);
const item = db.prepare(
  "insert into space_items values(?,?,?,'note',2,'a',?,0,'{}')",
);
const version = db.prepare("insert into space_versions values(?,2,?)");
const put = db.prepare("insert into team_passages values(?,2,?,?,?,?)");
const text = "华东地区本年度合同的验收节点和采购回款，参见项目立项书。"
  .repeat(40)
  .slice(0, 995);
for (let i = 0; i < 5000; i++) {
  const id = "d" + i;
  item.run(rooms[i % 10], id, "项目合同" + i, i);
  version.run(id, text.repeat(10));
  for (let j = 0; j < 10; j++) {
    v[0] = (((i * 10 + j) * 7919) % 50000) / 1600000;
    put.run(id, j, text + (i * 10 + j), sig, new Uint8Array(v.buffer));
  }
}
// The original fixture bulk-loads already chunked data, as in a migration.
// Keep the timed section independent of indexing and use the real backfill.
initKnowledge(sql);
for (let n = 0; !backfillPostings(sql,"team_passages",128); n++) {
  if (n > 400) throw Error("FTS backfill incomplete");
}
db.exec("commit");
const q = "采购合同的验收期限和回款计划是什么？";
for (const count of [1, 2, 10]) {
  const rs = rooms.slice(0, count);
  const ts = [], partial = [];
  for (let i = 0; i < 4; i++) {
    const a = performance.now(),
      { docs, complete } = candidates(sql, rs, q),
      b = performance.now();
    const out = await rankPassages(
      sql,
      docs,
      q,
      cfg,
      async () => "",
      () => {},
      rs,
      [],
      complete,
      new AbortController().signal,
    );
    if (!out.methods.includes("向量")) throw Error(JSON.stringify(out.methods));
    partial.push(out.partial);
    ts.push([Math.round(b - a), Math.round(performance.now() - b)]);
  }
  console.log(
    JSON.stringify({
      rooms: count,
      passages: count * 5000,
      lexicalAndRankMs: ts,
      partial,
    }),
  );
}
