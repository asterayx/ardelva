// Reproduce edge cases without any provider calls. Findings are output, not required failure modes.
import assert from "node:assert/strict";
import { MemoryService } from "../../src/memory/service.ts";
import { MemoryDB } from "../../src/memory/db.ts";
import { fakeSql } from "../memory-helpers.ts";
import { defaultConfig } from "../../src/defaults.ts";
import { embeddingSignature } from "../../src/memory/retrieval.ts";
import { NotesService } from "../../src/notes/index.ts";
const cfg = defaultConfig(false, { baseURL: "https://example.invalid/v1" });
const model = cfg.services.find((s) => s.kind === "openaiEmbedding");
const sql = fakeSql(),
  db = new MemoryDB(sql);
db.init();
const chunks = Array.from({ length: 301 }, (_, i) => ({
  id: String(i),
  source: "note",
  sourceID: "s" + i,
  convID: null,
  title: "采购",
  context: "",
  ord: 0,
  content: i === 300 ? "XW73931" : "无关条目",
  created: 0,
}));
db.insertChunks(
  chunks,
  chunks.map((_, i) =>
    i === 300 ? Float32Array.of(0, 1) : Float32Array.of(1, 0),
  ),
  embeddingSignature(model),
);
const svc = new MemoryService({
  sql,
  config: () => cfg,
  secret: async () => "",
  timeZone: () => "UTC",
  changed: () => {},
});
svc.init();
const find = async () =>
  (
    await svc.search("XW73931", { useRerank: false, scope: "documents" })
  ).hits.some((h) => h.chunk.id === "300");
svc.embedder = async () => ({
  signature: embeddingSignature(model),
  embedOne: async () => Float32Array.of(1, 0),
});
const vectorModeFound = await find();
svc.embedder = async () => null;
const keywordModeFound = await find();
assert(keywordModeFound);
const local = fakeSql();
const s = new MemoryService({
  sql: local,
  config: () => ({ ...cfg, services: [] }),
  secret: async () => "",
  timeZone: () => "UTC",
  changed: () => {},
});
s.init();
const notes = new NotesService({
  sql: local,
  bucket: {},
  blobPrefix: () => "",
  changed: () => {},
  index: (...a) => s.indexNote(...a),
  unindex: (id) => s.deleteNote(id),
  saved: (id, path, t) => {
    void s.sourceChanged(id, t, path);
  },
  timeZone: () => "UTC",
  conversation: () => null,
});
notes.init();
const save = (code, rev) =>
  notes.saveMd(
    {
      path: "客户.md",
      baseRev: rev,
      content: "这是新的客户资料，办理手续时请仔细核对最终编号 " + code,
    },
    "设备",
  );
const old = await save("OLD4931", 0);
await notes.flushIndex();
const found = async () =>
  (await s.search("OLD4931", { scope: "documents" })).hits.some((h) =>
    h.text.includes("OLD4931"),
  );
assert(await found());
const next = await save("NEW6391", old.note.rev);
assert.equal(next.note.id, old.note.id);
assert(next.note.rev > old.note.rev);
const oldBeforeFlush = await found();
await notes.flushIndex();
const oldAfterFlush = await found();
assert(!oldAfterFlush);
// Simulate a source being removed while the asynchronous reranking call is in flight.
s.reranker = async () => ({
  async rerank(query, texts) {
    assert(texts.some(text => text.includes("NEW6391")));
    s.deleteNote(old.note.id);
    await s.idle();
    assert.equal(new MemoryDB(local).hasChunks(old.note.id), false);
    return texts.map((_, index) => ({ index, score: 1 }));
  },
});
const pending = await s.recall("chat", "NEW6391");
const returnedAfterRemoval = pending.chunks.some(c => c.chunk.sourceID === old.note.id);

// Observe inputs at the reranker boundary without sending anything over the network.
const testSql = fakeSql();
const cache = new MemoryDB(testSql);
cache.init();
cache.upsert({
  id: "stale", category: "实体", kind: "knowledge", content: "旧数据 STALE831",
  created: 1, updated: 1, core: false, stale: true,
  source: { noteId: "n", path: "测试.md", anchor: "", hash: "h", rev: 1 },
}, null, null);
const probe = new MemoryService({
  sql: testSql, config: () => ({ ...cfg, services: [] }),
  timeZone: () => "UTC", secret: async () => "", changed: () => {},
});
probe.init();
let staleToReranker = false;
probe.reranker = async () => ({
  async rerank(query, texts) {
    staleToReranker = texts.some(text => text.includes("STALE831"));
    return texts.map((_, index) => ({ index, score: 1 }));
  },
});
const recalled = await probe.recall("chat", "STALE831");
assert(!recalled.memories.some(m => m.item.id === "stale"));
console.log(
  JSON.stringify({
    keywordModeFound,
    vectorModeFound,
    oldBeforeFlush,
    oldAfterFlush,
    returnedAfterRemoval,
    staleToReranker,
    stalePointers: recalled.pointers.length,
  }),
);

// Optional acceptance gate. Keep the default diagnostic usable on the original implementation.
if (process.argv.includes("--strict")) {
  assert.deepEqual(
    { vectorModeFound, oldBeforeFlush, returnedAfterRemoval, staleToReranker },
    { vectorModeFound: true, oldBeforeFlush: false, returnedAfterRemoval: false, staleToReranker: false },
  );
}
