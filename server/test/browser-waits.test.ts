// 浏览器测试里的等待写法。page.waitForFunction 不等 async 函数：返回的 Promise 本身是真值，
// 条件还没成立就通过了（等的是 import、fetch、navigator.locks 时都会这样写）。这类条件用
// test/embed/host.mjs 的 waitUntil。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

test("浏览器测试不把 async 函数交给 waitForFunction", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const found: string[] = [];
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    if (!/\.(mjs|ts)$/.test(name) || name.endsWith("browser-waits.test.ts")) continue;
    readFileSync(dir + name, "utf8").split("\n").forEach((line, i) => {
      if (/\.waitForFunction\(\s*async\b/.test(line)) found.push(`${name}:${i + 1}`);
    });
  }
  assert.deepEqual(found, [], "改用 waitUntil(page, async () => …)");
});
