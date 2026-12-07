// 把内置技能的文件（这个文件夹下的 pptx/、brand/ 等）打包成 files.gen.ts，随服务器一起构建（Worker 里没有文件系统）。
// 改了内置技能的任何文件后运行：npm run skills:bundle（npm run build 也会先跑它；test/skills.test.ts 检查生成的文件是最新的）。
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "files.gen.ts");
const SKIP = new Set(["index.ts", "files.gen.ts", "bundle.mjs"]);

export function collect() {
  const files = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".") || name === "__pycache__" || name.endsWith(".pyc")) continue;
      const p = join(dir, name);
      if (dir === here && SKIP.has(name)) continue;
      if (statSync(p).isDirectory()) { walk(p); continue; }
      const rel = relative(here, p).split(sep).join("/");
      const data = readFileSync(p);
      let text = null;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { /* 二进制 */ }
      files[rel] = text !== null && !text.includes("\u0000") ? { text } : { b64: data.toString("base64") };
    }
  };
  walk(here);
  return files;
}

export function render(files) {
  const lines = Object.entries(files).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  return `// 由 bundle.mjs 生成，不要手改：改 src/skills/builtin/ 下的文件后运行 npm run skills:bundle\n` +
    `export const BUILTIN_FILES: Record<string, { text?: string; b64?: string }> = {\n${lines.join("\n")}\n};\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = render(collect());
  writeFileSync(OUT, out);
  console.log(`${relative(process.cwd(), OUT)}: ${Object.keys(collect()).length} files, ${Math.round(out.length / 1024)} KB`);
}
