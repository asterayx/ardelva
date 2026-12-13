// 私有化部署：从云端版的构建产物生成本地运行用的 wrangler 配置。
// 云端版和私有化版跑的是同一份构建产物（dist/ardelva_agent/index.js + dist/client），
// 这里只改运行环境相关的部分：去掉自定义域名、改用绝对路径、打开本地容器（沙盒用本机 Docker）。
// 用法：npm run build && node selfhost/prepare.mjs
//   SANDBOX_DOCKERFILE  可选：沙盒镜像的 Dockerfile（默认 sandbox/Dockerfile）
//   SANDBOX=off         可选：不启用 run_python 沙盒（机器上没有 Docker 时）
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const built = resolve(root, "dist/ardelva_agent");
const src = resolve(built, "wrangler.json");
if (!existsSync(src)) {
  console.error("找不到 dist/ardelva_agent/wrangler.json，请先运行 npm run build");
  process.exit(1);
}
const cfg = JSON.parse(readFileSync(src, "utf8"));
const outDir = resolve(root, "dist/selfhost");
mkdirSync(outDir, { recursive: true });

// 云端专用的设置
delete cfg.routes;
delete cfg.route;
delete cfg.workers_dev;
delete cfg.preview_urls;
delete cfg.account_id;
delete cfg.observability;

cfg.main = resolve(built, cfg.main);
cfg.assets = { ...cfg.assets, directory: resolve(built, cfg.assets.directory) };
// 运行时变量全部来自启动器指定的环境文件（见 selfhost/ardelva.env.example）；这里清空云端的默认值，
// 避免私有化部署时不知不觉连到云端版的 Logto
cfg.vars = { SELFHOSTED: "1" };

const sandboxOff = process.env.SANDBOX === "off";
if (sandboxOff) {
  // 没有 Docker：去掉容器和 SANDBOX 绑定，run_python 不出现在工具列表里
  delete cfg.containers;
  cfg.durable_objects.bindings = cfg.durable_objects.bindings.filter((b) => b.name !== "SANDBOX");
} else {
  const dockerfile = resolve(process.env.SANDBOX_DOCKERFILE || resolve(root, "sandbox/Dockerfile"));
  for (const c of cfg.containers ?? []) {
    for (const img of Object.values(c.images ?? {})) img.dockerfile = dockerfile;
  }
}
cfg.dev = { ...(cfg.dev ?? {}), enable_containers: !sandboxOff, local_protocol: "http", generate_types: false };

const out = resolve(outDir, "wrangler.json");
writeFileSync(out, JSON.stringify(cfg, null, 2));
console.log(`已生成 ${out}（沙盒：${sandboxOff ? "关闭" : "本机 Docker"}）`);
