import { writeFileSync, rmSync, mkdtempSync, cpSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function testWorkspace(vars) {
  // 测试账号、数据库和 R2 仅在临时目录中创建，不覆盖开发者的 .dev.vars 和本机数据。
  const root = fileURLToPath(new URL("../", import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), "ardelva-web-"));
  process.once("exit", () => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  for (const entry of ["core", "src", "web", "public", "index.html", "package.json", "tsconfig.json",
    "tsconfig.web.json", "vite.config.ts", "wrangler.jsonc", "sandbox/Dockerfile"]) {
    cpSync(join(root, entry), join(cwd, entry), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"), "junction");
  writeFileSync(join(cwd, ".dev.vars"), vars);
  return cwd;
}
