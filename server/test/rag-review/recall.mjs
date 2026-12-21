// Real 4s recall budget. Synthetic fixtures only. No generation or customer credentials.
import assert from "node:assert/strict";
import { MemoryDB } from "../../src/memory/db.ts";
import { MemoryService } from "../../src/memory/service.ts";
import { EmbeddingClient } from "../../src/memory/retrieval.ts";
import { defaultConfig } from "../../src/defaults.ts";
import { fakeSql } from "../memory-helpers.ts";
import { embedText } from "../../src/memory/model.ts";

assert(process.argv.includes("--live"), "Explicit --live required");
const config = defaultConfig(false, { baseURL: "https://tg.ardelva.ai/v1" });
const client = new EmbeddingClient(config.services.find(s => s.kind === "openaiEmbedding"), "");
const sql = fakeSql();
const db = new MemoryDB(sql);
db.init();
const docs = [
  ["note", "松露项目的预算上限为八十三万元。"],
  ["document", "松露项目已花费三十六万元，冻结十二万元。"],
  ["conversation", "上次我们讨论过松露项目，用户提出需要按季度跟踪。"],
  ["conversation", "松露项目在本轮对话里重复的预算上限为八十三万元。"],
  ["note", "松塔项目的预算是九百九十万元。"],
].map(([source, content], i) => ({
  id: "d" + i, source, sourceID: "s" + i, title: "记录" + i, context: "", content,
  convID: i === 3 ? "current" : i === 2 ? "previous" : null, ord: 0, created: 0,
}));
const memories = [
  { id: "core", content: "用户使用简体中文。", core: true },
  { id: "pref", content: "用户偏好按季度用表格展示松露项目的预算。", core: false },
  { id: "expired", content: "用户上周出差跟进松露项目的预算。", core: false, expires: 1 },
  { id: "old", content: "松露项目的预算是二百万元。", core: false, kind: "knowledge",
    stale: true, source: { noteId: "s0", path: "记录0.md", anchor: "预算", hash: "old", rev: 1 } },
];
const vectors = await client.embed([...docs.map(embedText), ...memories.map(m => m.content)]);
db.insertChunks(docs, vectors.slice(0, docs.length), client.signature);
memories.forEach((m, i) => db.upsert({ created: 1, updated: 1, category: "其他", ...m },
  vectors[docs.length + i], client.signature));
const svc = new MemoryService({
  sql, config: () => config, secret: async () => "", timeZone: () => "UTC", changed: () => {},
});
svc.init();
const results = [];
for (const [question, expected] of [
  ["松露项目预算上限是多少？", ["d0"]],
  ["松露项目预算扣除花费和冻结后还剩多少钱？", ["d0", "d1"]],
  ["我偏好如何展示松露项目的预算？", ["pref"]],
  ["之前聊过松露项目按什么周期跟踪？", ["d2"]],
]) {
  const start = performance.now();
  const r = await svc.recall("current", question);
  const ids = [...r.memories.map(m => m.item.id), ...r.chunks.map(c => c.chunk.id)];
  assert.deepEqual(r.core.map(m => m.id), ["core"]);
  assert(!ids.some(id => ["old", "expired", "d3"].includes(id)));
  results.push({ question, expected, ids, allFound: expected.every(id => ids.includes(id)),
    pointers: r.pointers.length, degraded: !!r.degraded, ms: Math.round(performance.now() - start) });
}
console.log(JSON.stringify(results, null, 2));
