// 在真正的 JavaScriptCore 里运行 ArdelvaCore.js（和 App 里一样的引擎、一样的文件），不需要 Mac：
// Linux 上是 WebKitGTK 自带的 jsc（apt install libjavascriptcoregtk-bin），Mac 上是系统框架里的 jsc。
// 找不到 jsc 时退回到 Node 里一个「什么都没有」的环境（只有 ECMAScript 自带的东西），至少能查出用了运行环境里没有的东西。
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export const CORE_JS = fileURLToPath(new URL("../../../Ardelva/Resources/ArdelvaCore.js", import.meta.url));

const JSC_PATHS = [
  "/usr/bin/jsc",
  "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc",
  "/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc",
];
export const jscPath = (): string | null => process.env.JSC ?? JSC_PATHS.find((p) => existsSync(p)) ?? null;

export type Call = [name: string, args: unknown[]];
export type Reply = { ok?: unknown; error?: string };

/// 依次调用，返回每次的结果（{ ok } 或 { error }）
export function runCore(calls: Call[], engine: "jsc" | "bare" = jscPath() ? "jsc" : "bare"): Reply[] {
  if (engine === "bare") {
    const ctx = vm.createContext(Object.create(null));
    vm.runInContext(readFileSync(CORE_JS, "utf8"), ctx);
    const core = (ctx as { ArdelvaCore: { call(n: string, a: string): string } }).ArdelvaCore;
    return calls.map(([n, a]) => JSON.parse(core.call(n, JSON.stringify(a))) as Reply);
  }
  const dir = mkdtempSync(join(tmpdir(), "ardelva-core-"));
  try {
    writeFileSync(join(dir, "calls.json"), JSON.stringify(calls));
    writeFileSync(join(dir, "run.js"), `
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
