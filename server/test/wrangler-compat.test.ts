// workerd 的 fetch 只有开了 fetch_redirect_error 兼容标志（或兼容日期不早于 2026-12-22）才接受 redirect: "error"，
// 否则直接抛 TypeError；Node 里的单元测试测不出来，所以这里对照源码和 wrangler.jsonc 检查。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
}

test("服务器用了 redirect: \"error\" 时 wrangler.jsonc 开了 fetch_redirect_error", () => {
  const users = sources(join(root, "src")).filter((p) => /redirect:\s*["']error["']/.test(readFileSync(p, "utf8")));
  if (!users.length) return;
  const cfg = readFileSync(join(root, "wrangler.jsonc"), "utf8");
  const date = /"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/.exec(cfg)?.[1] ?? "";
  const flags = /"compatibility_flags"\s*:\s*\[([^\]]*)\]/.exec(cfg)?.[1] ?? "";
  const on = (/"fetch_redirect_error"/.test(flags) || date >= "2026-12-22") && !/"no_fetch_redirect_error"/.test(flags);
  assert.ok(on, `这些文件用了 redirect: "error"，但 wrangler.jsonc 没开 fetch_redirect_error：${users.map((p) => p.slice(root.length)).join("、")}`);
});
