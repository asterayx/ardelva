// 在真正的 JavaScriptCore 里运行 ArdelvaCore.js（和 App 里一样的引擎、一样的文件），不需要 Mac：
// Linux 上是 WebKitGTK 自带的 jsc（apt install libjavascriptcoregtk-bin），Mac 上是系统框架里的 jsc。
// 找不到 jsc 时退回到 Node 里一个「什么都没有」的环境（只有 ECMAScript 自带的东西），至少能查出用了运行环境里没有的东西。
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { resetLocal } from "../../core/local";

export const CORE_JS = fileURLToPath(new URL("../../../Ardelva/Resources/ArdelvaCore.js", import.meta.url));

const JSC_PATHS = [
  "/usr/bin/jsc",
  "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc",
  "/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc",
];
export const jscPath = (): string | null => process.env.JSC ?? JSC_PATHS.find((p) => existsSync(p)) ?? null;

/// 顶替 App 的那一侧（JSCore.provide 提供的 vault.*）：内存里的一个笔记库，开始时是 test/fixtures/local-vault.json 里的文件。
/// 写成一段普通的 JavaScript：Node、空环境、jsc 里都用这同一段。修改时间用一个每次写入加一的计数（结果可以重复）
const VAULT = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/local-vault.json", import.meta.url)), "utf8")) as { files: Record<string, string> };
export const HOST_JS = `
(function () {
  var files, clock;
  function reset() {
    files = {}; clock = 1000;
    var init = ${JSON.stringify(VAULT.files)};
    for (var p in init) files[p] = { content: init[p], mtime: clock };
  }
  function size(s) { return unescape(encodeURIComponent(s)).length; }
  var fns = {
    "vault.list": function () {
      var out = [], dirs = {};
      Object.keys(files).sort().forEach(function (p) {
        var parts = p.split("/");
        for (var i = 1; i < parts.length; i++) dirs[parts.slice(0, i).join("/")] = true;
        out.push({ path: p, dir: false, size: size(files[p].content), mtime: files[p].mtime, created: 1000 });
      });
      Object.keys(dirs).sort().forEach(function (d) { out.push({ path: d, dir: true, size: 0, mtime: 1000, created: 1000 }); });
      return out;
    },
    "vault.read": function (p) { return files[p] ? files[p].content : null; },
    "vault.remove": function(p){ delete files[p]; return null; },
    "vault.write": function (p, content) { files[p] = { content: content, mtime: ++clock }; return null; },
    // 同步用的那几个（core/sync.ts 的 hostFiles）。哈希用一个简单的替身：这里只比较两个引擎的结果是否一样
    "sync.list": function () { return fns["vault.list"]().map(function (f) { return { path: f.path, dir: f.dir, size: f.size }; }); },
    "sync.hash": function (p) { return files[p] ? "h" + size(files[p].content) + ":" + files[p].content.slice(0, 8) : null; },
    "sync.read": function (p) { return files[p] ? files[p].content : null; },
    "sync.write": function (p, content) { files[p] = { content: content, mtime: ++clock }; return null; },
    "sync.remove": function (p) { delete files[p]; return null; },
    "sync.move": function (a, b) { if (!files[a]) return false; files[b] = files[a]; delete files[a]; return true; },
    "sync.mkdir": function () { return null; },
    "sync.isEmptyDir": function () { return false; },
  };
  reset();
  globalThis.ArdelvaHost = {
    reset: reset,
    call: function (name, argsJSON) {
      try {
        if (!fns[name]) return JSON.stringify({ error: "unknown host function" });
        var r = fns[name].apply(null, JSON.parse(argsJSON));
        return JSON.stringify({ ok: r === undefined ? null : r });
      } catch (e) { return JSON.stringify({ error: String(e) }); }
    },
  };
})();
`;

/// 在 Node 里装上（或重置）这个假的 App 一侧：直接运行源码时用
export function installTestHost() {
  resetLocal();
  const g = globalThis as unknown as { ArdelvaHost?: { reset(): void } };
  if (g.ArdelvaHost) g.ArdelvaHost.reset();
  else vm.runInThisContext(HOST_JS);
}

export type Call = [name: string, args: unknown[]];
export type Reply = { ok?: unknown; error?: string };

/// 依次调用，返回每次的结果（{ ok } 或 { error }）
export function runCore(calls: Call[], engine: "jsc" | "bare" = jscPath() ? "jsc" : "bare"): Reply[] {
  if (engine === "bare") {
    const ctx = vm.createContext(Object.create(null));
    vm.runInContext(HOST_JS, ctx);
    vm.runInContext(readFileSync(CORE_JS, "utf8"), ctx);
    const core = (ctx as { ArdelvaCore: { call(n: string, a: string): string } }).ArdelvaCore;
    return calls.map(([n, a]) => JSON.parse(core.call(n, JSON.stringify(a))) as Reply);
  }
  const dir = mkdtempSync(join(tmpdir(), "ardelva-core-"));
  try {
    writeFileSync(join(dir, "calls.json"), JSON.stringify(calls));
    writeFileSync(join(dir, "run.js"), `
      ${HOST_JS}
      load(${JSON.stringify(CORE_JS)});
      const calls = JSON.parse(readFile(${JSON.stringify(join(dir, "calls.json"))}));
      print(JSON.stringify(calls.map(([n, a]) => JSON.parse(ArdelvaCore.call(n, JSON.stringify(a))))));
    `);
    const out = execFileSync(jscPath()!, [join(dir, "run.js")], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    return JSON.parse(out) as Reply[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/// App 里的方法名单
export function coreMethods(): string[] {
  const ctx = vm.createContext(Object.create(null));
  vm.runInContext(readFileSync(CORE_JS, "utf8"), ctx);
  return [...(ctx as { ArdelvaCore: { methods: string[] } }).ArdelvaCore.methods];
}
