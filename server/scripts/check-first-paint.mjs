// 首屏不能预加载编辑器和公式库：构建后检查 index.html 引用的脚本。
// 笔记编辑器（CodeMirror）很大，只在打开笔记时加载；一条多余的 import 就会把它带进首屏
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../dist/client/index.html", import.meta.url), "utf8");
const assets = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map((m) => m[1]);
const banned = assets.filter((a) => /vendor-codemirror|sql-asm|sql-wasm|mermaid|cytoscape|elk|katex(?!.*\.css)/.test(a));
if (banned.length) {
  console.error("首屏预加载了应该按需加载的脚本：\n  " + banned.join("\n  "));
  process.exit(1);
}
console.log(`首屏资源 ${assets.length} 个，未包含编辑器`);
