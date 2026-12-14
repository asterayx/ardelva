// Only synthetic data is sent. Remote calls require explicit --live.
// IDs and labels are separate from the text that reaches the models.
import assert from "node:assert/strict";
import { MemoryDB } from "../../src/memory/db.ts";
import { MemoryService } from "../../src/memory/service.ts";
import { EmbeddingClient, VectorMath } from "../../src/memory/retrieval.ts";
import { defaultConfig } from "../../src/defaults.ts";
import { fakeSql } from "../memory-helpers.ts";

const corpus = [
  "紫苏项目采购合同编号 HT-2025-00318，质保十八个月。",
  "紫苏项目采购合同编号 HT-2025-00381，质保六个月。",
  "飞鹭项目的生产变更由陈蔚签字批准，发布日为周二。",
  "飞鹭项目的预算由张宁批准，每季度复核支出。",
  "团队跨城出差可报销二等座。机票需事先审批。",
  "青松试点总预算八十万元，分两期拨付。",
  "青松试点采购已支付三十万元。",
  "青松试点冻结十五万元，不可挪用。",
  "红松试点总预算六十万元，采购支付十五万元。",
  "离职当天交回电脑和门禁卡，由行政签收。",
  "零件批号 AzX-19b 适配蓝鲸二代，额定温度五十度。",
  "零件批号 AZX-19B 适配蓝鲸一代，额定温度四十度。",
  "极光服务的恢复时间目标为二小时，每月开展故障演练。",
  "华东机械的供货周期为六周，回款负责人是李杏。",
  "华东机电的供货周期为三周，回款负责人是张羽。",
  "去年第四季度差旅审批人是周林，现已卸任。",
  "本季度差旅审批人是陈芷，接替周林。",
  "Boarding passes and receipts must be kept for expense claims.",
  "蜜桃一号试运行已结束，用户反馈由田林汇总。",
  "蜜桃二号试运行将在九月开始，田林负责维护。",
  "周报周四前提交，月末最后一个工作日提交报表。",
  "验收报告由采购和财务联合签字，报表由会计签字。",
  "办公区访客需要前台登记，门禁卡不得外借。",
  "请假三天以上须向部门经理报备。",
];
const queries = [
  ["id", "HT-2025-00318 的保修期是多久？", [0]],
  ["role", "飞鹭系统上线改动谁拍板？", [2]],
  ["policy", "出差乘高铁能报什么座位？", [4]],
  ["multi", "青松试点扣掉已花和冻结的钱还剩多少？", [5, 6, 7]],
  ["offboarding", "辞职的时候哪些物品要还给公司？", [9]],
  ["case", "AzX-19b 配哪一代设备？严格区分大小写。", [10]],
  ["recovery", "极光宕机后要求多久恢复？", [12]],
  ["entity", "华东机械交期和收款联系人是什么？", [13]],
  ["time", "本季度出差找谁批？", [16]],
  ["crossLingual", "报销时要保存登机牌和什么？", [17]],
  ["version", "蜜桃一号试用意见谁整理？", [18]],
  ["compare", "对比华东机械和华东机电的供货时间。", [13, 14]],
];
function scores(ids, gold) {
  const hit = ids.findIndex((i) => gold.includes(i));
  const recall = (k) =>
    gold.filter((i) => ids.slice(0, k).includes(i)).length / gold.length;
  const dcg = (a) =>
    a
      .slice(0, 6)
      .reduce(
        (sum, i, j) => sum + Number(gold.includes(i)) / Math.log2(j + 2),
        0,
      );
  return {
    top1: Number(hit === 0),
    recall6: recall(6),
    mrr10: hit < 0 || hit >= 10 ? 0 : 1 / (hit + 1),
    ndcg6: dcg(ids) / dcg(gold),
  };
}
assert.deepEqual(scores([2, 1], [1, 2]), {
  top1: 1,
  recall6: 1,
  mrr10: 1,
  ndcg6: 1,
});
assert.equal(scores([0, 1], [1, 2]).recall6, 0.5);
assert.equal(scores([0], [1]).mrr10, 0);
assert.ok(
  queries.every(([, q, g]) => q && g.length && g.every((i) => corpus[i])),
);
const live = process.argv.includes("--live");
const cfg = defaultConfig(false, { baseURL: "https://tg.ardelva.ai/v1" });
const model = cfg.services.find((s) => s.kind === "openaiEmbedding");
const rerank = cfg.services.find((s) => s.kind === "rerankAPI");
const sql = fakeSql(),
  db = new MemoryDB(sql);
db.init();
const docs = corpus.map((content, i) => ({
  id: String(i),
  source: "note",
  sourceID: "s" + i,
  convID: null,
  title: "",
  content,
  context: "",
  ord: 0,
  created: 0,
}));
const embed = new EmbeddingClient(model, "");
const start = performance.now();
const vectors = live ? await embed.embed(corpus) : docs.map(() => null);
const docMs = performance.now() - start;
const t = performance.now();
const qvectors = live
  ? await embed.embed(
      queries.map(([, q]) => q),
      true,
    )
  : [];
if (live)
  assert(
    [...vectors, ...qvectors].every(
      (v) => v.length === 1024 && v.every(Number.isFinite),
    ),
  );
const queryMs = performance.now() - t;
const rows = [];
const modes = [
  "keyword",
  ...(live ? ["dense", "hybrid", "rerank", "int8_512"] : []),
];
db.insertChunks(docs, vectors, live ? embed.signature : null);
function svcFor(config) {
  const s = new MemoryService({
    sql,
    config: () => config,
    secret: async () => "",
    timeZone: () => "UTC",
    changed: () => {},
  });
  s.init();
  return s;
}
const lexical = svcFor({ ...cfg, services: [] });
const full = svcFor(cfg);
function quant(v) {
  const a = VectorMath.normalized(v.slice(0, 512));
  const scale = Math.max(...a.map(Math.abs)) / 127 || 1;
  return VectorMath.normalized(
    Float32Array.from(a, (x) => Math.round(x / scale)),
  );
}
for (const [i, [id, q, gold]] of queries.entries()) {
  const row = { id, gold };
  for (const mode of modes) {
    let ids;
    if (mode === "dense" || mode === "int8_512") {
      const qv = qvectors[i];
      ids = vectors
        .map((v, j) => [
          j,
          mode === "dense"
            ? VectorMath.dot(qv, v)
            : VectorMath.dot(VectorMath.normalized(qv.slice(0, 512)), quant(v)),
        ])
        .sort((a, b) => b[1] - a[1])
        .map(([j]) => j);
    } else {
      const svc = mode === "keyword" ? lexical : full;
      // Reuse the same real query embedding across ablations.
      if (svc === full)
        svc.embedder = async () => ({
          signature: embed.signature,
          embedOne: async () => qvectors[i],
        });
      const ts = performance.now();
      const { hits, degraded } = await svc.search(q, {
        scope: "documents",
        useRerank: mode === "rerank",
        limit: 10,
      });
      if (svc === full) assert.equal(degraded, null);
      if (mode === "rerank") {
        assert(hits.length && hits.every((h) => Number.isFinite(h.rerank)));
        row.rerankMs = Math.round(performance.now() - ts);
      }
      ids = hits.map((h) => Number(h.chunk.id));
    }
    row[mode] = ids.slice(0, 10);
  }
  rows.push(row);
}
const metrics = {};
for (const mode of modes) {
  const all = rows.map((r) => scores(r[mode], r.gold));
  metrics[mode] = Object.fromEntries(
    Object.keys(all[0]).map((k) => [
      k,
      all.reduce((n, r) => n + r[k], 0) / rows.length,
    ]),
  );
}
console.log(
  JSON.stringify(
    {
      live,
      corpus: corpus.length,
      questions: rows.length,
      ...(live
        ? { model: model.model, reranker: rerank.model, docMs, queryMs }
        : {}),
      metrics,
      rows,
    },
    null,
    2,
  ),
);
