// 合成语料与向量。精确召回、短笔记和修订失效在默认回归中执行。
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryService } from "../src/memory";
import { NotesService } from "../src/notes";
import { EmbeddingClient } from "../src/memory/retrieval";
import { localHits, localTerms } from "../src/notes/deviceEvidence";
import { emptyConfig } from "../src/types";
import { fakeSql } from "./memory-helpers";

function harness() {
  const config = emptyConfig();
  const sql = fakeSql();
  const svc = new MemoryService({
    sql, config: () => config, timeZone: () => "UTC",
    secret: async () => "", note() {}, changed() {}, readText: async () => null,
    complete: async () => { throw Error("此测试不需要生成模型"); },
  });
  svc.init();
  return { config, svc, sql };
}

test("个人检索：精确编号在向量前 300 名边界、缺向量、查询服务降级时的覆盖", async t => {
  const { config, svc } = harness();
  config.services = [{
    id: "fixture", kind: "openaiEmbedding", name: "fixture", model: "synthetic",
    baseURL: "https://example.invalid", language: "", extraHeaders: "",
  }];
  const code = "ORCHID7429";
  let failQuery = false;
  t.mock.method(EmbeddingClient.prototype, "embed", async (texts: string[], query = false) => {
    if (query && failQuery) throw Error("synthetic outage");
    if (query) return [Float32Array.of(1, 0)];
    if (texts.some(s => s.includes("pending"))) throw Error("synthetic indexing failure");
    // 无关资料的向量分虽高于目标，但都不足 0.2，不会单凭向量进入结果。
    return texts.map(s => s.includes(code) ? Float32Array.of(-1, 0) : Float32Array.of(0, 1));
  });
  const find = async () => {
    const result = await svc.search(code, { scope: "documents", limit: 10 });
    return result.hits.map(h => h.chunk?.sourceID);
  };
  const add = (n: number) => svc.indexNote("noise-" + n, "archive.md", "Unrelated reference note " + n);
  for (let n = 0; n < 299; n++) await add(n);
  await svc.indexNote("target", "contract.md", "Receipt identifier " + code);
  assert.deepEqual(await find(), ["target"]);
  await add(299);
  const outside = await find();
  await svc.indexNote("target", "contract.md", "pending receipt identifier " + code);
  assert.match(svc.lastError ?? "", /synthetic indexing failure/);
  const missing = await find();
  failQuery = true;
  const lexical = await find();
  assert.deepEqual(lexical, ["target"]);
  t.diagnostic(JSON.stringify({ total: 301, outside, missing, lexical }));
  assert.deepEqual({ outside, missing }, { outside: lexical, missing: lexical });
});

test("个人检索：同一路径修改、缩短与设备证据的对照", async t => {
  const { svc } = harness();
  const path = "交接.md";
  await svc.indexNote("note", path, "旧的交接编号是 ZINNIA8436，请在联络时附上。");
  const body = "新的交接编号是 LUPINE2198，请在联络时附上。";
  await svc.indexNote("note", path, body);
  const hits = async (q: string) => (await svc.search(q, { scope: "documents" })).hits.map(h => h.chunk?.title);
  assert.deepEqual(await hits("ZINNIA8436"), []);
  assert.deepEqual(await hits("LUPINE2198"), ["交接"]);
  const content = "编号 LUPINE2198";
  await svc.indexNote("note", path, content);
  const server = await hits("LUPINE2198");
  const device = localHits([{ path, content }], localTerms("LUPINE2198"));
  assert.deepEqual(device, [{ path, text: content }]);
  t.diagnostic(JSON.stringify({ server, device }));
  assert.deepEqual(server, ["交接"]);
});

test("个人检索：服务端笔记已保存，片段后台更新前后分别查询", async t => {
  const { svc, sql } = harness();
  const notes = new NotesService({
    sql, bucket: {} as R2Bucket, blobPrefix: () => "fixture/", changed() {},
    index: (id, path, text) => svc.indexNote(id, path, text),
    unindex: id => svc.deleteNote(id),
    saved: (id, path, text) => { void svc.sourceChanged(id, text, path); },
    timeZone: () => "UTC", conversation: () => null,
  });
  notes.init();
  const path = "订单.md";
  const save = (code: string, baseRev: number) =>
    notes.saveMd({ path, baseRev, content: "Receipt identifier " + code }, "web");
  const find = async (q: string) => (await svc.search(q, { scope: "documents" })).hits.length;
  const first = await save("ORCHID7429", 0);
  await notes.flushIndex();
  assert.equal(await find("ORCHID7429"), 1);
  await save("LUPINE2198", first.note.rev);
  assert.match(notes.find({ path })!.content!, /LUPINE2198/);
  await svc.settled();
  const staleHits = await find("ORCHID7429");
  await notes.flushIndex();
  assert.equal(await find("ORCHID7429"), 0);
  assert.equal(await find("LUPINE2198"), 1);
  t.diagnostic(JSON.stringify({ staleHits }));
  assert.equal(staleHits, 0);
});

test("RRF 保留语义候选且不挤掉精确编号，不增加出站数量", async () => {
  const {rerankPool}=await import("../src/rag/lexical");
  const rows=Array.from({length:60},(_,i)=>({vector:i/60}));
  const exact=new Map(rows.slice(0,35).map(r=>[r,1]));
  const pool=rerankPool(rows,40,exact);
  assert.equal(new Set(pool).size,40);
  assert.deepEqual(pool.slice(0,35),rows.slice(0,35));
  assert.ok(rows.slice(-5).every(r=>pool.includes(r)));
  assert.equal(rows[39].vector,39/60);
  assert.deepEqual(rerankPool(rows,40,new Map(rows.map(r=>[r,1]))),rows.slice(0,40));
});
