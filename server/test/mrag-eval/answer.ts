// 只回放已提交的合成检索排名。上下文与问题取自固定样本，绝不读用户库。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { completeText } from "../../src/llm";
import { documentCases, memories, memoryCases, notes } from "./cases";

const fixture = new URL("../../../docs/memory-rag/results/personal-rag-2.json", import.meta.url);
const { results } = JSON.parse(readFileSync(fixture, "utf8"));
const model = {
  id: "fixture", name: "Inkling", format: "openai", model: "inkling-2-small",
  baseURL: "https://tg.ardelva.ai/v1", stream: true, maxTokens: 0, authStyle: "bearer",
  extraHeaders: "", anthropicVersion: "", thinkingSummary: false, effort: "",
  refusalFallback: false, serverWebSearch: false,
} as const;
const system = "只根据给出的合成材料回答问题。没有直接证据时只答「资料不足」。有依据时只回答所问的值，金额用阿拉伯数字和万元，保留编号大小写。";
const rows = [];
for (const scope of ["memories", "documents"] as const) {
  const cases = scope === "memories" ? memoryCases : documentCases;
  for (const [query, gold] of cases) {
    // 正例对照为一条事实、一条易混淆联系人和跨三份材料的算术题。
    const expected = !gold.length ? "资料不足" : gold.length === 3 ? "40万元"
      : gold[0] === "twin" ? "钱经理" : gold[0] === "allergy" ? "花生" : null;
    if (!expected) continue;
    const row = results[scope].rows.find((r: {query: string}) => r.query === query);
    assert.deepEqual(row.gold, gold);
    const evidence = row.top.map((id: string) => {
      assert.ok(Object.hasOwn(scope === "memories" ? memories : notes, id));
      return scope === "memories" ? memories[id as keyof typeof memories] : notes[id as keyof typeof notes];
    });
    const answer = await completeText(model, "", system, JSON.stringify({ query, evidence }), AbortSignal.timeout(120000));
    const pass = answer.replace(/[\s。]/g, "") === expected;
    rows.push({ scope, query, top: row.top, expected, answer, pass });
  }
}
console.log(JSON.stringify({ model: model.model, system, rows }, null, 2));
assert.equal(rows.length, 7);
assert.ok(rows.every(r => r.pass), "输出与预期不符，请逐题复查");
