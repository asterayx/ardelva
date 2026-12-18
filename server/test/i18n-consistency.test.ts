// 三端英文一致：iOS（i18n/ios/*.strings）、网页（web/i18n/en）、服务器（src/i18n/en.ts）的词典都以中文原文为键，
// 同一个中文在两端都有翻译时，英文必须一样。确实因为上下文不同而要不同的，写进 i18n/shared-exceptions.json 并写明原因。
// 比较前统一写法上的差别，这些不算不一致：
// - 变量：iOS 的 %@、%lld、%1$@ 和网页的 {name} 都当作同一个变量
// - 单复数：网页、服务器的 {n:item:items} 按复数形式比较（iOS 没有单复数规则，直接写复数）
// - 引号：“” 和 ""、‘’ 和 ''
// 另外检查 iOS 生成的 en.lproj 没有过期（翻译要写在 i18n/ios 的片段里，再运行 build.py）。
// 运行：npx tsx --test test/i18n-consistency.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { en as web } from "../web/i18n/en";
import { en as server } from "../src/i18n/en";

const repo = fileURLToPath(new URL("../../", import.meta.url));

function iosDict(): Record<string, string> {
  const entry = /^\s*"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;\s*$/;
  const unesc = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c));
  const out: Record<string, string> = {};
  const dir = `${repo}i18n/ios/`;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".strings")).sort())
    for (const line of readFileSync(dir + f, "utf8").split("\n")) {
      const m = entry.exec(line);
      if (m && !(unesc(m[1]) in out)) out[unesc(m[1])] = unesc(m[2]);
    }
  return out;
}

/** 去掉各端写法上的差别：变量、单复数、引号 */
function normalize(s: string): string {
  return s
    .replace(/\{\w+:[^{}:]*:([^{}]*)\}/g, "$1")
    .replace(/%(\d+\$)?(lld|ld|d|@|f|\.\d+f)/g, "{}")
    .replace(/\{[^{}]*\}/g, "{}")
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'");
}

const dicts: Record<string, Record<string, string>> = { iOS: iosDict(), 网页: web, 服务器: server };
const exceptions: Record<string, string> = JSON.parse(readFileSync(`${repo}i18n/shared-exceptions.json`, "utf8"));
delete exceptions["_说明"];

/** 规范化的中文键 -> 各端的英文 */
function shared(): Map<string, Record<string, string>> {
  const by = new Map<string, Record<string, string>>();
  for (const [side, d] of Object.entries(dicts))
    for (const [k, v] of Object.entries(d)) {
      const key = normalize(k);
      const e = by.get(key) ?? {};
      e[side] ??= v;
      by.set(key, e);
    }
  return new Map([...by].filter(([, e]) => Object.keys(e).length > 1));
}

test("normalize：变量、单复数、引号写法不同不算不一致", () => {
  assert.equal(normalize("%lld chats running"), normalize("{n} {n:chat:chats} running"));
  assert.equal(normalize("Monthly on day %1$lld at %2$@"), normalize("Monthly on day {day} at {time}"));
  assert.equal(normalize('Delete "%@"?'), normalize("Delete “{name}”?"));
  assert.notEqual(normalize("Mail"), normalize("Email"));
});

test("同一个中文在 iOS、网页、服务器的英文一致", () => {
  const bad: string[] = [];
  for (const [key, e] of shared()) {
    if (key in exceptions) continue;
    if (new Set(Object.values(e).map(normalize)).size > 1)
      bad.push(`「${key}」\n${Object.entries(e).map(([side, v]) => `    ${side}: ${v}`).join("\n")}`);
  }
  assert.deepEqual(bad, [], `${bad.length} 个中文在各端的英文不一样。改成同一个译法；如果因为上下文不同确实要不同，加进 i18n/shared-exceptions.json 并写明原因：\n  ${bad.join("\n  ")}`);
});

test("i18n/shared-exceptions.json 里没有过时的条目", () => {
  const all = shared();
  const stale = Object.keys(exceptions).filter((k) => {
    const e = all.get(k);
    return !e || new Set(Object.values(e).map(normalize)).size < 2;
  });
  assert.deepEqual(stale, [], "这些例外已经不需要了（只有一端在用，或者各端译法已经一样），从 i18n/shared-exceptions.json 删掉");
  for (const [k, why] of Object.entries(exceptions)) assert.ok(why.trim(), `例外「${k}」要写明为什么不同`);
});

test("网页各区域的词典文件之间，同一个中文只有一个译法", () => {
  // web/i18n/en/index.ts 把各文件合成一个对象，重复的键只有后合并的生效，前一个悄悄失效
  const dir = `${repo}server/web/i18n/en/`;
  const line = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")\s*,?\s*(?:\/\/.*)?$/;
  const seen = new Map<string, [string, string]>();
  const bad: string[] = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "index.ts").sort())
    for (const l of readFileSync(dir + f, "utf8").split("\n")) {
      const m = line.exec(l);
      if (!m) continue;
      const k: string = JSON.parse(m[1]), v: string = JSON.parse(m[2]);
      const prev = seen.get(k);
      if (prev && prev[1] !== v) bad.push(`「${k}」 ${prev[0]}: ${prev[1]} / ${f}: ${v}`);
      seen.set(k, [f, v]);
    }
  assert.deepEqual(bad, [], "网页只有一本英文词典，同一个中文只能有一个译法：");
});

test("iOS 的 en.lproj 是由 i18n/ios 的片段生成的、没有过期", () => {
  const r = spawnSync("python3", [`${repo}i18n/ios/build.py`, "--check"], { encoding: "utf8" });
  assert.equal(r.error, undefined, `运行 python3 失败：${r.error?.message}`);
  assert.equal(r.status, 0, r.stderr);
});

test("Swift 里的界面文字在 i18n/ios 里都有英文", () => {
  const r = spawnSync("python3", [`${repo}i18n/ios/missing.py`], { encoding: "utf8" });
  assert.equal(r.error, undefined, `运行 python3 失败：${r.error?.message}`);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});
