import { test } from "node:test";
import assert from "node:assert/strict";
import { vocabulary, dictationVocabulary } from "../src/org/vocabulary";
import { applySpeechFixes } from "../src/meetings/transcript";

test("组织优先，个人补充，词库不互相改写", () => {
  const team = vocabulary({ terms: ["Ardelva", "交付中心"], fixes: [{ wrong: "青兰", right: "青岚" }] }, 1)!;
  const personal = [
    { wrong: "青兰", right: "青蓝" },
    { wrong: "青岚项目", right: "错名" },
    { wrong: "明田", right: "明天" },
  ];
  const merged = dictationVocabulary(team, ["ardelva", "青蓝", "错名", "明天"], personal);
  assert.deepEqual(merged.hints, ["青岚", "Ardelva", "交付中心", "明天"]);
  assert.equal(applySpeechFixes("青兰项目，明田", merged.fixes), "青岚项目，明天");
  assert.equal(applySpeechFixes("青兰项目，明田", personal), "青蓝项目，明天");
  assert.equal(team.fixes.length, 1);
});
test("拒绝无效或互相冲突的替换规则", () => {
  for (const fixes of [
    [{ wrong: "", right: "a" }],
    [
      { wrong: "甲", right: "乙" },
      { wrong: "乙", right: "丙" },
    ],
    [null],
  ]) {
    assert.equal(vocabulary({ terms: [], fixes }, 1), null);
  }
  assert.equal(vocabulary({ terms: ["a\nb"], fixes: [] }, 1), null);
});
test("转写只替换一次，最长词优先，保留英文单词边界和字面量", () => {
  assert.equal(applySpeechFixes("青兰项目，青兰，A+B，XA+B", [
    {wrong:"青兰",right:"青岚"}, {wrong:"青岚",right:"其他"}, {wrong:"青兰项目",right:"青岚计划"},
    {wrong:"A+B",right:"$1"},
  ]), "青岚计划，青岚，$1，XA+B");
});
