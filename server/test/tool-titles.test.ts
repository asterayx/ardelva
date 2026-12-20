// 服务器上的每个工具都要有显示名：运行统计和对话里的工具调用显示中文（或界面语言），
// 不显示 calendar_free_busy 这类原名。新加工具时在 web/lib/tools.ts 里补上。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { toolTitle } from "../web/lib/tools";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.ts$/.test(f) && !/\.gen\.ts$/.test(f) ? [p] : [];
  });
}

const names = new Set<string>();
for (const f of files(join(import.meta.dirname, "../src"))) {
  // 工具定义：name 后面紧跟 description
  for (const m of readFileSync(f, "utf8").matchAll(/name: "([a-z][a-z_]+)",[^\n]*\n\s*description:/g)) names.add(m[1]);
}

test("找到了服务器的工具定义", () => {
  assert.ok(names.size > 40, `只找到 ${names.size} 个`);
  for (const n of ["note_tasks", "calendar_free_busy", "company_search"]) assert.ok(names.has(n), n);
});

test("每个服务器工具都有显示名", () => {
  const missing = [...names].filter((n) => toolTitle(n) === n).sort();
  assert.deepEqual(missing, [], `这些工具在 web/lib/tools.ts 里没有显示名：${missing.join(", ")}`);
});
