import { test } from "node:test";
import assert from "node:assert/strict";
import { analyticsBinding } from "../selfhost/analytics/binding.mjs";

const request = () => new Request("https://analytics/query", { method: "POST", body: "{}" });

test("启动分析进程失败直接返回资源错误", { timeout: 5000 }, async () => {
  const binding = analyticsBinding("/tmp");
  const path = process.env.PATH;
  try {
    process.env.PATH = "/does-not-exist";
    assert.equal((await (await binding(request())).json()).error, "RESOURCE_LIMIT");
  } finally {
    process.env.PATH = path;
    binding.stop();
  }
});

test("停服会关闭活跃和空闲进程，清空等候队列，拒绝新查询", { timeout: 5000 }, async () => {
  const binding = analyticsBinding("/tmp");
  try {
    assert.equal((await (await binding(request())).json()).error, "INVALID_QUERY");
    const pending = Array.from({ length: 25 }, () => binding(request()));
    await new Promise((resolve) => setImmediate(resolve));
    binding.stop();
    const errors = await Promise.all(pending.map(async (p) => (await (await p).json()).error));
    assert.ok(errors.includes("BUSY"));
    assert.ok(errors.includes("RESOURCE_LIMIT"));
    assert.equal((await (await binding(request())).json()).error, "RESOURCE_LIMIT");
  } finally {
    binding.stop();
  }
});
