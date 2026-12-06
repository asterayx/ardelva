// 导出 PDF 前把笔记的 Markdown 整理成通用的 Markdown（ui/PrintNote.tsx 用）：
// 去掉属性和 %%注释%%、[[双链]] 换成文字、![[图片]] 换成图片、![[笔记]] 嵌入展开（一层）、
// 提示框 > [!note] 换成带标题的引用、表格公式换成计算结果、查询块（tasks / pages / calendar）去掉。

import { baseName, isMarkdown, resolveLink, splitFrontmatter } from "../../src/notes/paths";
import { extractSubpath } from "../../src/notes/structure";
import { computeTablesInMarkdown } from "../../src/notes/formula";

const CALLOUT_NAMES: Record<string, string> = {
  note: "注意", info: "信息", tip: "提示", hint: "提示", important: "重要", success: "完成", check: "完成", done: "完成",
  question: "问题", help: "问题", faq: "问题", warning: "警告", caution: "警告", attention: "警告", failure: "失败",
  fail: "失败", missing: "缺失", danger: "危险", error: "错误", bug: "缺陷", example: "示例", quote: "引用", cite: "引用",
  abstract: "摘要", summary: "摘要", tldr: "摘要", todo: "待办",
};
const QUERY_LANGS = new Set(["tasks", "pages", "calendar"]);
export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i;

export interface PrintSources {
  /// 全部笔记和附件的路径（解析链接用）
  paths: string[];
  /// 读一篇笔记的内容（嵌入用）；读不到返回 null
  read: (path: string) => Promise<string | null>;
  /// 附件图片的地址（object URL）；读不到返回 null
  image: (path: string) => Promise<string | null>;
  today: string;
}

/// 在代码块外面的部分上做替换（代码块原样保留）
function outsideCode(md: string, fn: (text: string) => string): string {
  const parts = md.split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$)/m);
  return parts.map((p, i) => (i % 2 ? p : fn(p))).join("");
}

const linkText = (target: string, alias?: string) => alias?.trim() || baseName(target.split("#")[0] || target) + (target.includes("#") && !target.includes("#^") ? ` › ${target.split("#")[1]}` : "");

export async function printableMarkdown(md: string, path: string, src: PrintSources, depth = 0): Promise<string> {
  let body = splitFrontmatter(md)[1];
  // 查询块是应用里的动态内容，导出时去掉
  body = body.replace(/^(```|~~~)[ \t]*(\w+)[^\n]*\n[\s\S]*?^\1[ \t]*$\n?/gm, (all, _f, lang: string) => (QUERY_LANGS.has(lang.toLowerCase()) ? "" : all));
  body = outsideCode(body, (t) => t
    .replace(/%%[\s\S]*?%%/g, "")
    .replace(/==([^=\n]+)==/g, "**$1**")
    // 块 ID（^abc123）不显示
    .replace(/[ \t]\^[a-z0-9-]+[ \t]*$/gim, "")
    .replace(/^\^[a-z0-9-]+[ \t]*$/gim, ""));

  // 提示框：> [!type]- 标题 → > **标题**
  body = body.replace(/^(\s*>\s*)\[!(\w+)\][+-]?[ \t]*(.*)$/gm, (_a, q: string, type: string, title: string) =>
    `${q}**${title.trim() || CALLOUT_NAMES[type.toLowerCase()] || type}**`);

  // 整行的 ![[...]]：图片换成图片，笔记展开，别的附件写成文件名
  const embeds = [...body.matchAll(/^[ \t]*!\[\[([^\]|#]+)(#[^\]|]*)?(?:\|([^\]]*))?\]\][ \t]*$/gm)];
  const replaced = new Map<string, string>();
  for (const m of embeds) {
    if (replaced.has(m[0])) continue;
    const target = m[1].trim();
    const hit = resolveLink(target, src.paths, path) ?? src.paths.find((p) => baseName(p) === baseName(target) || p.endsWith("/" + target) || p === target) ?? null;
    let out = `*${linkText(target + (m[2] ?? ""), m[3])}*`;
    if (hit && IMAGE_EXT.test(hit)) {
      const url = await src.image(hit);
      const w = Number(m[3]);
      if (url) out = `![${Number.isFinite(w) && w > 0 ? `w=${w}` : baseName(hit)}](${url})`;
    } else if (hit && isMarkdown(hit) && depth < 1) {
      const text = await src.read(hit);
      const part = text == null ? null : extractSubpath(text, m[2]?.slice(1));
      // 嵌进来的笔记标题降两级（一级标题变三级），不和正文的大标题抢
      if (part != null) out = outsideCode((await printableMarkdown(part, hit, src, depth + 1)).trim(), (t) => t.replace(/^(#{1,6})(?=\s)/gm, (h) => "#".repeat(Math.min(6, h.length + 2))));
    } else if (hit) {
      out = `📎 ${baseName(hit)}`;
    }
    replaced.set(m[0], out);
  }
  for (const [k, v] of replaced) body = body.split(k).join(v);

  body = outsideCode(body, (t) => t
    // 行内的 ![[图片]]（不是整行的）：只写名字
    .replace(/!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_a, target: string, alias?: string) => `*${linkText(target, alias)}*`)
    // [[链接|别名]] → 别名；[[笔记#标题]] → 笔记 › 标题
    .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_a, target: string, alias?: string) => linkText(target, alias)));

  return computeTablesInMarkdown(body, { today: src.today });
}

/// 正文开头没有一级标题时，用文件名当标题
export function withTitle(md: string, path: string): { md: string; title: string } {
  const m = /^\s*#\s+(.+?)\s*#*\s*$/m.exec(md);
  const first = md.trimStart();
  if (m && first.startsWith("#") && !first.startsWith("##")) return { md, title: m[1].replace(/[*_`]/g, "") };
  const title = baseName(path);
  return { md: `# ${title}\n\n${md}`, title };
}
