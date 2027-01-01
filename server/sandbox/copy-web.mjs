// 把网页端的构建结果（dist/client）复制到 sandbox/print-web，沙盒镜像构建时放进 /opt/print-web：
// 服务器导出 PDF 时，容器里的 Chromium 打开其中的排版页（src/notes/pdf.ts）。npm run build 之后自动运行。
import { cpSync, existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const from = resolve(here, "../dist/client");
const to = resolve(here, "print-web");
if (!existsSync(resolve(from, "index.html"))) {
  console.error("没有找到 dist/client/index.html，先运行 vite build");
  process.exit(1);
}
rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
// version.json 每次构建都变，不复制，免得只改了版本号也重建沙盒镜像
cpSync(from, to, { recursive: true, filter: (p) => !p.endsWith("_headers") && !p.endsWith("version.json") });
// 排版页也不需要页面的提交号。
const index = resolve(to, "index.html");
writeFileSync(index, readFileSync(index, "utf8").replace(/<meta name="ardelva-commit"[^>]*>/, ""));
// 占位文件：没构建过时镜像也能构建（导出 PDF 会报「镜像里没有排版页」）
writeFileSync(resolve(to, ".keep"), "");
console.log("已复制网页到 sandbox/print-web");
