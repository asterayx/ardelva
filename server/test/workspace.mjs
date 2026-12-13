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
    "tsconfig.web.json", "wrangler.jsonc", "sandbox/Dockerfile"]) {
    cpSync(join(root, entry), join(cwd, entry), { recursive: true });
  }
  // 只共享依赖。并发运行不同的 Vite 测试时，各自优化的依赖不能相互覆盖。
  cpSync(join(root, "vite.config.ts"), join(cwd, "vite.base.ts"));
  writeFileSync(join(cwd, "vite.config.ts"),
    'import config from "./vite.base";\nexport default { ...config, cacheDir: ".vite" };\n');
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"), "junction");
  // Local test accounts do not use the production creator allowlist.
  const defaults = /^ORG_CREATE=/m.test(vars) ? "" :
    /^DEFAULT_ORG=.+/m.test(vars) ? "ORG_CREATE=off\n" : "ORG_CREATE=anyone\n";
  writeFileSync(join(cwd, ".dev.vars"), defaults + vars);
  return cwd;
}
