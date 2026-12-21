// Every browser test in test/ must be started by a CI group, or be listed here
// with the reason it isn't. A browser test outside CI rots: its UI moves on and
// nobody notices until it is run by hand.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const server = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(server, path), "utf8");

const elsewhere: Record<string, string> = {
  "web-performance.mjs": "性能门槛在 .github/workflows/performance.yml 里单独跑",
  "web-visual.mjs": "截图工具，没有断言；visual-diff.mjs 用它对比前后两版的截图",
  "plan-visual.mjs": "截图工具，没有断言，手工看计划页",
};

const usesBrowser = (source: string) =>
  /\blaunchBrowser\b|\bchromium\.launch|\bwebkit\.launch|\bfirefox\.launch|openEmbed\(/.test(source);

/** Test files reached from ci-checks.sh: directly, via npm scripts, or started by another test. */
function reached(): Set<string> {
  const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;
  const files = readdirSync(join(server, "test")).filter((f) => /\.(mjs|sh)$/.test(f));
  const seen = new Set<string>();
  const visit = (text: string) => {
    for (const [, name] of text.matchAll(/npm run ([\w:-]+)/g)) {
      if (seen.has("npm:" + name) || !scripts[name]) continue;
      seen.add("npm:" + name);
      visit(scripts[name]);
    }
    for (const file of files) {
      if (seen.has(file)) continue;
      const named = new RegExp(`(?:test/|\\./|["'\`])${file.replace(/[.-]/g, "\\$&")}\\b`);
      if (!named.test(text)) continue;
      seen.add(file);
      visit(read("test/" + file));
    }
  };
  visit(read("scripts/ci-checks.sh"));
  return seen;
}

test("每个浏览器测试都在 CI 里跑，例外写明原因", () => {
  const browser = readdirSync(join(server, "test"))
    .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs") && usesBrowser(read("test/" + f)));
  assert.ok(browser.length > 30, "没找到浏览器测试，检查 usesBrowser 的写法");
  const ran = reached();
  const missing = browser.filter((f) => !ran.has(f) && !elsewhere[f]);
  assert.deepEqual(missing, [], "加进 scripts/ci-checks.sh 合适的组（并在 scripts/ci-scope.mjs 登记），或写进 elsewhere 并注明原因");
  for (const file of Object.keys(elsewhere)) {
    assert.ok(existsSync(join(server, "test", file)), `elsewhere 里的 ${file} 已经不存在`);
    assert.ok(!ran.has(file), `${file} 已经在 CI 里跑了，从 elsewhere 删掉`);
  }
});
