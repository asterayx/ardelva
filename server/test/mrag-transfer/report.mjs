// Render the committed result table without calling a model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { summary } from "../mrag-quality/metrics.mjs";

const digest = createHash("sha256").update(readFileSync(new URL("./holdout.mjs",import.meta.url))).digest("hex");
const groups = {cross:"跨语言",paraphrase:"同义表达",caseSensitive:"大小写",all:"整体"};
const table = ["| 模式 | 题类 | 首位命中 | 前六命中 | 干扰项首位 | 干扰项入前六 |",
  "| --- | --- | ---: | ---: | ---: | ---: |"];
let baseline;
for (const live of [false,true]) {
  const name = live ? "live" : "offline";
  const source = new URL("../../../docs/memory-rag/results/transfer-"+name+".json",import.meta.url);
  const report = JSON.parse(readFileSync(source,"utf8"));
  assert.equal(report.live,live);
  assert.equal(report.digest,digest);
  assert.equal(report.partial,false);
  assert.equal(report.rows.length,48);
  const labels = report.rows.map(({id,gold,category,distractors})=>({id,gold,category,distractors}));
  if (live) assert.deepEqual(labels,baseline);
  else baseline=labels;
  assert.equal(new Set(labels.map(q=>q.id)).size,48);
  assert.equal(new Set(labels.flatMap(q=>[...q.gold,...q.distractors])).size,96);
  for (const [key,label] of Object.entries(groups)) {
    const rows = report.rows.filter(r=>key==="all" || r.category===key);
    const n = rows.length;
    assert.equal(n,key==="all"?48:16);
    const first = rows.filter(r=>r.gold.includes(r.top[0])).length;
    const distractorFirst = rows.filter(r=>r.distractors.includes(r.top[0])).length;
    const metrics = summary(rows);
    assert.equal(metrics.partial,0);
    assert.deepEqual({...metrics,distractorFirst},key==="all"?report.all:report.categories[key]);
    const mode = live?"向量＋重排":"离线";
    table.push(`| ${mode} | ${label} | ${first}/${n} | ${metrics.found6}/${n} | ${distractorFirst} | ${metrics.distractors6} |`);
  }
}
console.log(table.join("\n"));
