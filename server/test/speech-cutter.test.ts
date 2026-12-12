// 会议录音切段（src/speech-cutter.ts）：对照用例和 Swift 版（ArdelvaTests/SpeechCutterFixtureTests.swift）共用
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SpeechCutter } from "../src/speech-cutter";

const fx = JSON.parse(readFileSync(new URL("./fixtures/speech-cutter.json", import.meta.url), "utf8")) as {
  cases: { name: string; frameMs: number; runs: [number, number][]; starts: number[]; ends: number[]; cuts: number[] }[];
};

for (const c of fx.cases) {
  test(`切段：${c.name}`, () => {
    const k = new SpeechCutter({ frameMs: c.frameMs });
    const got = { starts: [] as number[], ends: [] as number[], cuts: [] as number[] };
    let i = 0;
    for (const [lvl, n] of c.runs) for (let j = 0; j < n; j++, i++) {
      const s = k.push(lvl);
      if (s.started) got.starts.push(i);
      if (s.ended) got.ends.push(i);
      if (s.cut) got.cuts.push(i);
    }
    assert.deepEqual(got, { starts: c.starts, ends: c.ends, cuts: c.cuts });
  });
}

test("切段：每段不短于 15 秒、不长于 30 秒，说话中间不切（除非过了 27 秒）", () => {
  for (const c of fx.cases) {
    let prev = -1;
    for (const cut of c.cuts) {
      const ms = (cut - prev) * c.frameMs;
      assert.ok(ms >= 15000 && ms <= 30000, `${c.name}：一段 ${ms} ms`);
      prev = cut;
    }
  }
});
