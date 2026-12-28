// 界面文字：审计日志动作都有名称；邮件界面不露出内部名称
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("服务器记的审计动作在网页都有名称", () => {
  const actions = new Set<string>();
  for (const file of sources(join(root, "src"))) {
    const text = readFileSync(file, "utf8");
    // audit(actor, "x.y" …)、audit("x.y" …)，以及 cond ? "a.b" : "c.d"
    for (const m of text.matchAll(/audit\(\s*(?:[^,()"]+,\s*)?((?:[^,()"]*\?\s*)?"[a-zA-Z.]+"(?:\s*:\s*"[a-zA-Z.]+")?)/g))
      for (const a of m[1].matchAll(/"([a-zA-Z.]+)"/g)) actions.add(a[1]);
  }
  // 拼接出来的空间操作（"space." + op）由「修改内容」兜底，这里只查写死的完整动作名
  const fixed = [...actions].filter((a) => a.includes(".") && !a.endsWith("."));
  assert.ok(fixed.length > 30, "没找到审计动作，检查正则");
  const page = readFileSync(join(root, "web/ui/Org.tsx"), "utf8");
  const table = page.slice(page.indexOf("const ACTIONS"), page.indexOf("};", page.indexOf("const ACTIONS")));
  const missing = fixed.filter((a) => !a.startsWith("space.create.") && !table.includes(`"${a}":`));
  assert.deepEqual(missing, []);
});

test("邮件界面不显示内部名称（Gate N、MAIL_OUTBOUND_MODE）", () => {
  for (const file of ["web/ui/MailSettings.tsx", "web/ui/MailCampaigns.tsx", "web/ui/MailSenders.tsx", "web/i18n/en/campaigns.ts"]) {
    const visible = readFileSync(join(root, file), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");
    assert.doesNotMatch(visible, /Gate \d|MAIL_OUTBOUND_MODE/, file);
  }
});
