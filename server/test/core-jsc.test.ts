// 运行：npx tsx --test test/core-jsc.test.ts（先 npm run core:build）
// App 用 JavaScriptCore 运行的规则包（Ardelva/Resources/ArdelvaCore.js）：
// 在这里用真正的 JavaScriptCore（Linux 上的 jsc）跑一遍，结果必须和源码在 Node 里的结果一样。
import { test } from "node:test";
import assert from "node:assert/strict";
import { methods } from "../core/methods";
import { allCalls } from "./core/calls";
import { coreMethods, jscPath, runCore, type Reply } from "./core/jsc";

const table = methods as unknown as Record<string, (...a: unknown[]) => unknown>;
/// 源码直接算的结果，经过一次 JSON（和 App 拿到的一样：undefined 变成 null 等）
const direct = (name: string, args: unknown[]): Reply => JSON.parse(JSON.stringify({ ok: table[name](...(JSON.parse(JSON.stringify(args)) as unknown[])) ?? null }));

test("打包的文件里的方法和 core/methods.ts 登记的一样（没过期）", () => {
  assert.deepEqual(coreMethods().sort(), Object.keys(methods).sort(), "ArdelvaCore.js 过期了：npm run core:build");
});

test("每个方法都有调用用例", () => {
  const covered = new Set(allCalls().map(([n]) => n));
  assert.deepEqual(Object.keys(methods).filter((n) => !covered.has(n)), [], "在 test/core/calls.ts 里给这些方法加用例");
});

test("JavaScriptCore 里的结果和源码一样", () => {
  if (!jscPath()) {
    assert.ok(!process.env.CI, "CI 里必须有 jsc（apt install libjavascriptcoregtk-bin）");
    console.log("没有找到 jsc：这次只在 Node 的空环境里跑");
  }
  const calls = allCalls();
  const got = runCore(calls);
  assert.equal(got.length, calls.length);
  calls.forEach(([name, args], i) => assert.deepEqual(got[i], direct(name, args), `${name}(${JSON.stringify(args).slice(0, 200)})`));
});

test("不依赖运行环境：在只有 ECMAScript 自带东西的环境里也能跑", () => {
  const calls = allCalls();
  const got = runCore(calls, "bare");
  calls.forEach(([name, args], i) => assert.deepEqual(got[i], direct(name, args), name));
});

test("出错不会抛到 App：未知方法、参数不是 JSON、函数里出错都回 { error }", () => {
  const [unknown, thrown] = runCore([["no.such", []], ["todo.parse", [null]]]);
  assert.match(unknown.error ?? "", /unknown method/);
  assert.ok(thrown.error, "参数不对时回 error");
});
