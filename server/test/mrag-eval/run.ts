// cd server && node --import tsx test/mrag-eval/run.ts [--check]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryService } from "../../src/memory";
import { candidates, rankPassages, type Passage } from "../../src/org/knowledge";
import { initKnowledge } from "../../src/org/knowledgeIndex";
import { emptyConfig } from "../../src/types";
import { fakeSql } from "../memory-helpers";
import { documentCases, memories, memoryCases, notes } from "./cases";

const disabled = async (): Promise<never> => { throw Error("离线评测禁用外部调用"); };
globalThis.fetch = disabled;
const config = emptyConfig();
config.services = [];
config.providers = [];
const svc = new MemoryService({
  sql: fakeSql(), config: () => config, secret: disabled, complete: disabled,
  readText: disabled, note() {}, changed() {}, timeZone: () => "UTC",
});
svc.init();
await svc.apply(Object.entries(memories).map(([id, content]) => ({ id, content, op: "add" })),
  "seed", null, "合成数据", true);
await svc.add("用户以前住在杭州工业园区", "其他", false, null, "过期", 1);
for (const [id, [title, text]] of Object.entries(notes)) await svc.indexNote(id, title + ".md", text);

const db = fakeSql();
db.exec(`CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER);
  CREATE TABLE space_items(id TEXT PRIMARY KEY,space TEXT,kind TEXT,rev INTEGER,title TEXT,deleted INTEGER,extra TEXT,modified INTEGER);
  CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT);
  CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);
  CREATE TABLE document_grants(item TEXT,subject TEXT);
  INSERT INTO spaces VALUES('A','采购',0),('B','其他',0);`);
initKnowledge(db);
function seed(id: string, title: string, text: string, space = "A", kind = "note", approved = false) {
  db.exec("INSERT INTO space_items VALUES(?,?,?,2,?,0,?,1)", id, space, kind, title, JSON.stringify({approved}));
  db.exec("INSERT INTO space_versions VALUES(?,2,?)", id, text);
}
for (const [id, [title, text]] of Object.entries(notes)) {
  seed(id, title, text, "A", id === "freeze" ? "memory" : "note", id === "freeze");
}
for (const id of ["draft", "denied", "other"]) {
  seed(id, "青岚审计", "青岚项目审计冻结款九十万元，凭证为 XX-123。",
    id === "other" ? "B" : "A", "memory", id !== "draft");
}

async function retrieve(scope: "memories" | "documents" | "org", query: string) {
  if (scope !== "org") {
    const { hits } = await svc.search(query, { scope, limit: 8 });
    return hits.map(h => h.memory?.id ?? h.chunk!.sourceID);
  }
  const rooms = ["A"], denied = ["denied"];
  const pool = candidates(db, rooms, query, denied);
  const validate = (docs: Passage[]) => {
    for (const d of docs) assert.ok(d.space === "A" && d.rev === 2 && Object.hasOwn(notes, d.id), d.id);
  };
  validate(pool.docs);
  const result = await rankPassages(db, pool.docs, query, config, disabled, validate,
    rooms, denied, pool.complete, new AbortController().signal);
  assert.deepEqual(result.methods, ["全文"]);
  return result.sources.map(d => d.id);
}

// 检查种子语料确实入库，避免材料缺失造成假阴性。
for (const [id, text] of Object.entries(memories)) {
  assert.ok((await retrieve("memories", text)).includes(id), id);
}
for (const [id, [title]] of Object.entries(notes)) {
  for (const scope of ["documents", "org"] as const) {
    assert.ok((await retrieve(scope, title)).includes(id), id);
  }
}

const report: Record<string, unknown> = {};
for (const scope of ["memories", "documents", "org"] as const) {
  const cases = scope === "memories" ? memoryCases : documentCases;
  const corpus = scope === "memories" ? memories : notes;
  let positive = 0, top1 = 0, found = 0, relevant = 0, rr = 0, nonempty = 0;
  const rows = [];
  for (const [query, gold] of cases) {
    const ids = await retrieve(scope, query);
    for (const id of [...gold, ...ids]) assert.ok(Object.hasOwn(corpus, id), id);
    const top = [...new Set(ids)].slice(0, 3);
    rows.push({query, gold, top});
    if (!gold.length) {
      if (top.length) nonempty++;
      continue;
    }
    positive++;
    const rank = top.findIndex(id => gold.includes(id)) + 1;
    if (rank === 1) top1++;
    if (rank) rr += 1 / rank;
    relevant += gold.length;
    found += gold.filter(id => top.includes(id)).length;
  }
  report[scope] = { positive, top1, found, relevant, mrr3: +(rr / positive).toFixed(4),
    negative: cases.length - positive, nonempty, rows };
}
console.log(JSON.stringify(report, null, 2));
if (process.argv.includes("--check")) {
  assert.deepEqual(report, JSON.parse(readFileSync(new URL("./baseline.json", import.meta.url), "utf8")));
}
