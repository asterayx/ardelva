import { sandboxBinding } from "./sandbox.mjs";
import { analyticsBinding } from "./analytics/binding.mjs";
// 无容器的私有化部署不需要 wrangler dev 的开发代理、文件监听和调试器。
// 仍由 Wrangler 解析同一份配置、环境文件、静态资源路由和 Durable Object 迁移。
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { unstable_getMiniflareWorkerOptions, unstable_getVarsForDev } from "wrangler";
import { Miniflare, Response, convertV4MiniflareOptions, Log, LogLevel } from "miniflare";

const [config, port, state, envFile] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(config, "utf8"));
const containers = cfg.dev?.enable_containers !== false || !!cfg.containers?.length;
const image = process.env.SELFHOST_SANDBOX_IMAGE;
const { workerOptions, main } = unstable_getMiniflareWorkerOptions(config, undefined,
  { overrides: { enableContainers: false } });
const sandbox = containers
  ? sandboxBinding(image, process.env.DOCKER_HOST, process.env.WRANGLER_DOCKER_BIN)
  : undefined;
const vars = unstable_getVarsForDev(config, [envFile], {}, undefined, true);
const bindings = Object.fromEntries(Object.entries(vars).map(([key, binding]) => [key, binding.value]));
if (process.env.SELFHOST_DNS_GUARD) bindings.SELFHOST_DNS_GUARD = process.env.SELFHOST_DNS_GUARD;

// Vite 已经分包，显式登记动态 import 的模块，入口必须排第一。
const root = dirname(main);
const chunks = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && /\.(?:m?js|wasm)$/.test(entry.name))
  .map(entry => join(entry.parentPath, entry.name)).filter(path => path !== main);
const level = (process.env.LOG_LEVEL || "info").toUpperCase();
const analytics = bindings.ANALYTICAL_TABLES === "on" ? analyticsBinding(state, { Response }) : undefined;
const mf = new Miniflare(convertV4MiniflareOptions({
  ...workerOptions, name: cfg.name, bindings,
  serviceBindings: { ...workerOptions.serviceBindings, ...(sandbox ? { LOCAL_SANDBOX: sandbox } : {}), ...(analytics ? { ANALYTICS: analytics } : {}) },
  modulesRoot: root, modulesRules: undefined,
  modules: [main, ...chunks].map(path => ({ type: path.endsWith(".wasm") ? "CompiledWasm" : "ESModule", path })),
  host: "127.0.0.1", port: Number(port), cf: false, logRequests: false,
  log: new Log(LogLevel[level] ?? LogLevel.INFO),
  // 与 wrangler dev --persist-to <state> 共享同一套 SQLite 和 R2 路径。
  resourcePersistencePath: join(state, "v3"),
}));

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.once(sig, async () => {
    analytics?.stop();
    await sandbox?.stop();
    await mf.dispose();
    process.exit(0);
  });
}
await mf.ready;
