// 联网验收只加载同目录合成数据。与离线脚本使用相同的查询、来源 ID 和前三名口径。
import assert from "node:assert/strict";
import { MemoryService } from "../../src/memory";
import { emptyConfig } from "../../src/types";
import { fakeSql } from "../memory-helpers";
import { score, seedPersonal, personalIds } from "./score";

const config = emptyConfig();
config.services = [];
config.providers = [];
const svc = new MemoryService({
  sql: fakeSql(), config: () => config, secret: async () => "",
  complete: async () => { throw Error("此项只评估检索"); },
  readText: async () => null, note() {}, changed() {}, timeZone: () => "UTC",
});
svc.init();
await seedPersonal(svc);

const baseURL = "https://tg.ardelva.ai/v1";
const common = { baseURL, language: "", extraHeaders: "", qwenTemplate: true };
config.services = [
  { ...common, id: "E", name: "向量", kind: "openaiEmbedding", model: "Qwen3-Embedding-8B", dimensions: 1024 },
  { ...common, id: "R", name: "重排", kind: "rerankAPI", model: "Qwen3-Reranker-4B" },
];
await svc.rebuildIndex();
assert.equal(svc.lastError, null);
assert.equal(svc.snapshot().indexed, "17/17");

const report = { endpoint: baseURL, models: config.services.map(s => s.model), results: {} as Record<string, unknown> };
for (const scope of ["memories", "documents"] as const) {
  report.results[scope] = await score(scope, async query => {
    const { hits, degraded } = await svc.search(query, { scope, limit: 8 });
    assert.equal(degraded, null);
    for (const h of hits) assert.ok(Number.isFinite(h.rerank));
    return personalIds(scope, hits);
  }, true);
}
console.log(JSON.stringify(report, null, 2));
