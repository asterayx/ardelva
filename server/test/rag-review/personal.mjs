// Run in its own process with --expose-gc. Instrument private fields on the pinned review baseline.
import { MemoryService } from "../../src/memory/service.ts";
import { fakeSql } from "../memory-helpers.ts";
import { MemoryDB } from "../../src/memory/db.ts";
import { defaultConfig } from "../../src/defaults.ts";
import { chunkText } from "../../src/memory/prompts.ts";
import { embeddingSignature, VectorMath } from "../../src/memory/retrieval.ts";
const n = +process.argv[2],
  len = +process.argv[3] || 1000;
const sql = fakeSql(),
  db = new MemoryDB(sql);
db.init();
const cfg = defaultConfig(false, { baseURL: "https://example.invalid/v1" });
const sig = embeddingSignature(
  cfg.services.find((s) => s.kind === "openaiEmbedding"),
);
let seed = 100;
const rnd = () =>
  ((seed = (Math.imul(1664525, seed) + 1013904223) | 0) >>> 0) / 4294967296;
const vector = () =>
  VectorMath.normalized(Float32Array.from({ length: 1024 }, () => rnd() - 0.3));
const q = vector();
const mk = (sz) =>
  "本年度采购合同涉及产品和招标文件，验收结果与客户回款计划。"
    .repeat(3000)
    .slice(0, sz);
const split =
  n === 1000
    ? [500, 1000, 2000, 3000, 5000, 10000, 30000, 60000].map((s) => [
        s,
        chunkText(mk(s)).length,
        chunkText(
          mk(s)
            .match(/.{1,91}/g)
            .join("\n"),
        ).length,
      ])
    : undefined;
for (let i = 0; i < n; i++) {
  const title = "个人资料/合作协议" + i;
  db.insertChunks(
    [
      {
        id: crypto.randomUUID(),
        source: "note",
        sourceID: crypto.randomUUID(),
        title,
        context: "笔记：" + title,
        convID: null,
        content: mk(len - 9) + String(i).padStart(9, "0"),
        ord: 0,
        created: Date.now(),
      },
    ],
    [vector()],
    sig,
  );
}
const svc = new MemoryService({
  sql,
  experimentalQwenIndex: process.argv.includes("--experimental"),
  config: () => cfg,
  secret: async () => "",
  timeZone: () => "UTC",
  changed: () => {},
});
svc.init();
svc.embedder = async () => ({
  embedOne: async () => q,
  signature: sig,
  embed: async () => {
    throw Error("missing");
  },
});
function mem() {
  const m = process.memoryUsage();
  return (m.heapUsed + m.arrayBuffers) / 1048576;
}
function gc3() {
  for (let i = 0; i < 3; i++) global.gc();
}
gc3();
const base = mem(),
  t = performance.now();
svc.ensureLoaded();
const cold = performance.now() - t,
  tmp = mem() - base;
await svc.idle();
gc3();
const loaded = mem() - base;
if (svc.indexedRatio() !== n + "/" + n) throw Error("size " + svc.indexedRatio());
const ds = [];
for (let i = 0; i < 23; i++) {
  const t = performance.now();
  const r = await svc.search("本年度采购合同的验收和回款计划是什么？", {
    limit: 28,
    useRerank: false,
  });
  if (!r.hits.length || r.degraded) throw Error(r.degraded);
  if (i >= 3) ds.push(performance.now() - t);
}
ds.sort((a, b) => a - b);
const result = {
  n,
  len,
  baseMiB: base,
  retainedMiB: loaded,
  experimental: process.argv.includes("--experimental"),
  warmMiB: (gc3(),mem() - base),
  preGcMiB: tmp,
  coldMs: cold,
  p50Ms: ds[9],
  p95Ms: ds[18],
  split,
};
if (n === 1000) {
  svc.embedder = async () => ({
    embed: async (texts) => texts.map(() => q),
    signature: sig,
  });
  for (let i = 0; i < 5; i++)
    await svc.indexNote("edit", "测试.md", mk(3000) + i);
  result.editProbe = {
    live: db.chunkStats(sig).total,
    vectors: db.chunkStats(sig).done,
  };
}
console.log(JSON.stringify(result));
