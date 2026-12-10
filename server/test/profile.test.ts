import { test } from "node:test";
import assert from "node:assert/strict";
import { Profiler, mark, recordApiPhase, currentFrame, span, summaryLine, withProfiler } from "../src/profile";
import type { ApiCall } from "../src/protocol";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("分段耗时：嵌套、出错、并行、外部请求挂在所在段下", async () => {
  const p = new Profiler(Date.now() - 100);
  mark(p, "排队", p.t0, 100);
  await withProfiler(p, async () => {
    await span("准备", async () => {
      await Promise.all([
        span("召回记忆", async () => {
          await sleep(20);
          recordApiPhase(currentFrame(), { ts: Date.now() - 15, kind: "embedding", service: "向量", durationMs: 15, status: 200, ttfbMs: 10, ok: true } as ApiCall);
          return 3;
        }, (n) => `${n} 条`),
        span("加载工具", async () => { await sleep(5); }),
      ]);
    });
    await assert.rejects(span("第 1 步：模型", async () => { throw new Error("x"); }));
  });
  const by = (n: string) => p.phases.find((x) => x.name === n)!;
  assert.equal(by("排队").depth, 0);
  assert.equal(by("准备").depth, 0);
  assert.equal(by("召回记忆").depth, 1);
  assert.equal(by("召回记忆").note, "3 条");
  assert.equal(by("加载工具").depth, 1);
  assert.ok(by("准备").ms >= by("召回记忆").ms);
  const api = by("向量 · 向量");
  assert.equal(api.depth, 2);
  assert.equal(api.api, true);
  assert.equal(by("第 1 步：模型").error, true);
  assert.ok(by("准备").at >= 100);
  assert.match(summaryLine("ABCDEF1234", 1000, p.phases), /^\[run ABCDEF12\] 1\.0s = 排队 0\.1 \+ 准备/);
});

test("不在任何一轮里时 span 只执行函数", async () => {
  assert.equal(await span("x", () => 1), 1);
  recordApiPhase(currentFrame(), {} as ApiCall); // 不报错
});
