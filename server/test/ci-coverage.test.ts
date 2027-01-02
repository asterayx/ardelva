// 每个测试都要有地方跑：test/ 下的脚本要由某个工作流（直接、经 npm 脚本、或由别的测试启动）跑到，
// 单元测试文件要在 npm test 里。确实不进 CI 的（要连真实模型、造数据、长时间压测、截图工具）写进
// notInCI 并注明原因。不在 CI 的测试会慢慢坏掉：界面改了，测试没跟上，没人发现。
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const server = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(server, "..");
const read = (path: string) => readFileSync(join(server, path), "utf8");

const notInCI: Record<string, string> = {
  "plan-visual.mjs": "截图工具，没有断言，手工看计划页",
  "live-memory-voice.mjs": "连真实模型，手动跑",
  "live-models.mjs": "连真实模型，手动跑",
  "live-rag.mjs": "连真实模型，手动跑",
  "live-speech-vocabulary.mjs": "连真实模型和演示站网关，手动跑",
  "live-ten-clients.mjs": "连真实模型，手动跑",
  "mrag-demo-workerd.mjs": "连私有模型，验收时手动跑",
  "knowledge-probe.mjs": "对一台运行中的服务器和真实模型测召回，走查时用",
  "memory-probe.mjs": "对一台运行中的服务器和真实模型测记忆，走查时用",
  "tool-rounds-probe.mjs": "测助理多步任务的轮数和耗时，改系统提示前后手动对比",
  "team-soak.mjs": "200 人长时间压测，手动跑",
  "seed-data.mjs": "造测试数据，不是测试",
  "seed-knowledge.mjs": "企业库文档内容，由 seed-data 读取",
  "seed-knowledge-gen.mjs": "调模型生成企业库文档，不是测试",
  "seed-knowledge-topics.mjs": "企业库文档题目，由 seed-knowledge-gen 读取",
  "app-cases-live.mjs": "连真实模型和 Exa MCP，手工验收",
};

const usesBrowser = (source: string) =>
  /\blaunchBrowser\b|\bchromium\.launch|\bwebkit\.launch|\bfirefox\.launch|openEmbed\(/.test(source);

/** 从全部工作流和 ci-checks.sh 出发能跑到的 test/ 脚本：直接写出、经 npm 脚本、或由别的脚本引用 */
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
  const workflows = join(repo, ".github/workflows");
  for (const f of readdirSync(workflows)) visit(readFileSync(join(workflows, f), "utf8"));
  visit(read("scripts/ci-checks.sh"));
  return seen;
}

test("test/ 下的每个脚本都有工作流跑到，不跑的写明原因", () => {
  const ran = reached();
  const scripts = readdirSync(join(server, "test")).filter((f) => /\.(mjs|sh)$/.test(f) && !/\.test\.mjs$/.test(f));
  const missing = scripts.filter((f) => !ran.has(f) && !notInCI[f]);
  assert.deepEqual(missing, [], "加进 scripts/ci-checks.sh 合适的组（并在 scripts/ci-scope.mjs 登记），或写进 notInCI 并注明原因");
  for (const file of Object.keys(notInCI)) {
    assert.ok(existsSync(join(server, "test", file)), `notInCI 里的 ${file} 已经不存在`);
    assert.ok(!ran.has(file), `${file} 已经有工作流跑了，从 notInCI 删掉`);
  }
  const browser = scripts.filter((f) => usesBrowser(read("test/" + f)));
  assert.ok(browser.length > 30, "没找到浏览器测试，检查 usesBrowser 的写法");
});

test("每个单元测试文件都在 npm test 里", () => {
  const scripts=JSON.parse(read("package.json")).scripts;
  const command: string = scripts.test+" "+scripts["vps:test"];
  const globs = command.split(/\s+/).filter((w) => /\.test\.(ts|mjs)$/.test(w));
  const pattern = new RegExp("^(" + globs.map((g) => g.replace(/[.]/g, "\\.").replace(/\*/g, "[^/]*")).join("|") + ")$");
  const units: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.test\.(ts|mjs)$/.test(entry.name)) units.push(relative(server, path));
    }
  };
  for (const dir of ["test", "demo", "src", "web", "scripts", "core", "runtime"]) if (existsSync(join(server, dir))) walk(join(server, dir));
  assert.ok(units.length > 100, "没找到单元测试文件");
  assert.deepEqual(units.filter((f) => !pattern.test(f)), [], "把这些文件放进 package.json 的 test 脚本能匹配到的位置");
});
