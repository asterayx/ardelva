import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, rmSync, mkdtempSync, cpSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/// built：用已经构建好的网页和 Worker（server/dist，npm run build）启动，不复制源码。
export function testWorkspace(vars, { built = false } = {}) {
  // 测试账号、数据库和 R2 仅在临时目录中创建，不覆盖开发者的 .dev.vars 和本机数据。
  const root = fileURLToPath(new URL("../", import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), "ardelva-web-"));
  process.once("exit", () => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  for (const entry of built ? ["dist", ".wrangler/deploy", "package.json", "tsconfig.json", "wrangler.jsonc"]
    : ["core", "src", "web", "public", "index.html", "package.json", "tsconfig.json",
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
  // vite preview 读构建产物旁边的那一份
  if (built) {
    writeFileSync(join(cwd, "dist/ardelva_agent/.dev.vars"), defaults + vars);
    // 和开发服务器一样不装 Service Worker：有它在，page.route 拦不到页面的请求。离线外壳由 offline-cold-start 单独测。
    rmSync(join(cwd, "dist/client/sw.js"), { force: true });
  }
  return cwd;
}

// Default stays Vite/workerd. The separate VPS release job opts in explicitly.
export function spawnTestServer(cwd, port) {
  const options = {cwd,stdio:["ignore","pipe","pipe"],detached:true};
  if (process.env.ARDELVA_TEST_RUNTIME !== "node")
    return spawn("npx",["vite","--port",String(port),"--host","127.0.0.1","--strictPort"],options);
  const vars = readFileSync(join(cwd,".dev.vars"),"utf8");
  writeFileSync(join(cwd,"ardelva.env"), [
    "ALLOW_PRIVATE_HOSTS=127.0.0.1", "ALLOW_PUBLIC_LINKS=1",
    "PUBLIC_URL=http://127.0.0.1:"+port, vars
  ].join("\n"));
  return spawn(process.execPath,[fileURLToPath(new URL("../dist/vps/server.mjs",import.meta.url))],
    {...options,env:{...process.env,HOST:"127.0.0.1",PORT:String(port),DATA_DIR:cwd,ENV_FILE:join(cwd,"ardelva.env")}});
}
