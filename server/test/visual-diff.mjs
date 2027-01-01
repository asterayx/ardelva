// 两组截图逐张对比（web-visual.mjs 在两个版本上各截一组）：
//   node test/visual-diff.mjs <旧版截图目录> <新版截图目录> <输出目录>
// 输出目录里有：有差别的每张图拼成「旧 | 新 | 差」三联图、index.html（按变化大小排序，可以直接打开看）、
// summary.md（给 CI 的运行摘要）和 summary.json。只报告，不判对错：样式改动本来就会改截图，要人看一眼。
// 通道差超过 8 的像素算变了；变了的不到 5 个像素算一样（抗锯齿、字体渲染的抖动）。
import { mkdirSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";

const [before, after, out] = process.argv.slice(2);
if (!out) throw new Error("用法：node test/visual-diff.mjs <旧版截图目录> <新版截图目录> <输出目录>");
mkdirSync(out, { recursive: true });

const pngs = (dir) => existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".png")) : [];
const names = [...new Set([...pngs(before), ...pngs(after)])].sort();
const load = (path) => sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

/** 两张图放到同样大小（右边、下边补白），逐像素比 */
function compare(A, B) {
  const width = Math.max(A.info.width, B.info.width), height = Math.max(A.info.height, B.info.height);
  const at = (img, x, y) => x < img.info.width && y < img.info.height ? (y * img.info.width + x) * 4 : -1;
  const diff = Buffer.alloc(width * height * 4);
  let changed = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = at(A, x, y), j = at(B, x, y), o = (y * width + x) * 4;
    const d = i < 0 || j < 0 ? 255 : Math.max(...[0, 1, 2].map((c) => Math.abs(A.data[i + c] - B.data[j + c])));
    if (d > 8) { changed++; diff[o] = 230; diff[o + 1] = 20; diff[o + 2] = 60; }
    else { const g = i < 0 ? 255 : A.data[i] / 3 + 170; diff[o] = diff[o + 1] = diff[o + 2] = g; }
    diff[o + 3] = 255;
  }
  return { width, height, diff, changed };
}

const rows = [];
for (const name of names) {
  const a = join(before, name), b = join(after, name);
  if (!existsSync(a)) { rows.push({ name, status: "new" }); continue; }
  if (!existsSync(b)) { rows.push({ name, status: "missing" }); continue; }
  const [A, B] = await Promise.all([load(a), load(b)]);
  const { width, height, diff, changed } = compare(A, B);
  const resized = A.info.width !== B.info.width || A.info.height !== B.info.height;
  if (changed <= 4 && !resized) continue;
  const percent = changed / (width * height) * 100;
  rows.push({ name, status: "changed", changed, percent, size: resized ? `${A.info.width}×${A.info.height} → ${B.info.width}×${B.info.height}` : null });
  await sharp({ create: { width: width * 3 + 16, height, channels: 4, background: "#ffffff" } })
    .composite([
      { input: a, left: 0, top: 0 },
      { input: b, left: width + 8, top: 0 },
      { input: diff, raw: { width, height, channels: 4 }, left: width * 2 + 16, top: 0 },
    ])
    .png().toFile(join(out, name));
}
rows.sort((x, y) => (y.percent ?? 101) - (x.percent ?? 101) || x.name.localeCompare(y.name));

const label = (r) => r.status === "new" ? "新增" : r.status === "missing" ? "新版没有截到" : `${r.percent.toFixed(2)}%${r.size ? `，尺寸 ${r.size}` : ""}`;
const summary = rows.length
  ? [`### 截图对比：${names.length} 张里 ${rows.length} 张有变化`, "", "| 截图 | 变化 |", "|---|---|", ...rows.map((r) => `| ${r.name.replace(/\.png$/, "")} | ${label(r)} |`), "", "三联图（旧 | 新 | 差）在运行产物 visual-diff 里，打开 index.html 看。"]
  : [`### 截图对比：${names.length} 张都没有变化`];
writeFileSync(join(out, "summary.md"), summary.join("\n") + "\n");
writeFileSync(join(out, "summary.json"), JSON.stringify({ total: names.length, rows }, null, 2));
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
writeFileSync(join(out, "index.html"), `<!doctype html><meta charset="utf-8"><title>截图对比</title>
<style>body{font:14px/1.6 system-ui,sans-serif;margin:24px;color:#222}figure{margin:0 0 32px}figcaption{margin-bottom:8px;font-weight:600}img{max-width:100%;border:1px solid #ddd}</style>
<h1>截图对比：${names.length} 张里 ${rows.length} 张有变化</h1><p>每张从左到右：旧版 | 新版 | 差别（红色是变了的像素）</p>
${rows.map((r) => `<figure><figcaption>${esc(r.name)} · ${esc(label(r))}</figcaption>${r.status === "changed" ? `<img loading="lazy" src="${encodeURIComponent(r.name)}">` : ""}</figure>`).join("\n")}
`);
console.log(summary.join("\n"));
