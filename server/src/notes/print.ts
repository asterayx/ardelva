import { expandViewBlocks } from "../views/export";
import type { ViewSpecV1, ViewResultV1 } from "../views/protocol";
// 导出 PDF 前把笔记的 Markdown 整理成通用的 Markdown（网页 ui/PrintNote.tsx 和服务器导出 PDF 共用）：
// 去掉属性和 %%注释%%、[[双链]] 换成文字、![[图片]] 换成图片、![[笔记]] 嵌入展开（一层）、
// 提示框 > [!note] 换成带标题的引用、查询块（tasks / pages / calendar）去掉。

import { baseName, isMarkdown, resolveLink, splitFrontmatter } from "./paths";
import { extractSubpath } from "./structure";

const CALLOUT_NAMES: Record<string, string> = {
  note: "注意", info: "信息", tip: "提示", hint: "提示", important: "重要", success: "完成", check: "完成", done: "完成",
  question: "问题", help: "问题", faq: "问题", warning: "警告", caution: "警告", attention: "警告", failure: "失败",
  fail: "失败", missing: "缺失", danger: "危险", error: "错误", bug: "缺陷", example: "示例", quote: "引用", cite: "引用",
  abstract: "摘要", summary: "摘要", tldr: "摘要", todo: "待办",
};
export type QueryBlockLang = "tasks" | "pages" | "calendar";
const QUERY_LANGS = new Set<string>(["tasks", "pages", "calendar"]);
const QUERY_FALLBACK: Record<QueryBlockLang, string> = {
  tasks: "（待办查询块未展开，请在应用内查看实时结果）",
  pages: "（页面查询块未展开，请在应用内查看实时结果）",
  calendar: "（日程查询块仅在应用内实时展示）",
};
export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i;

export interface PrintSources {
  view?: (spec: ViewSpecV1) => Promise<ViewResultV1>;
  /// 展开动态查询块（tasks / pages / calendar）；返回 Markdown 或 null（回退为提示）
  query?: (lang: QueryBlockLang, body: string) => Promise<string | null> | string | null;
  /// 全部笔记和附件的路径（解析链接用）
  paths: string[];
  /// 读一篇笔记的内容（嵌入用）；读不到返回 null
  read: (path: string) => Promise<string | null>;
  /// 附件图片的地址（object URL）；读不到返回 null
  image: (path: string) => Promise<string | null>;
  today: string;
}

/// 在代码块与内联 <svg> 外面的部分上做替换（代码块与 SVG 源码原样保留）
function outsideCode(md: string, fn: (text: string) => string): string {
  const parts = md.split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$|<svg\b[\s\S]*?<\/svg>)/gim);
  return parts.map((p, i) => (i % 2 ? p : fn(p))).join("");
}

const linkText = (target: string, alias?: string) => alias?.trim() || baseName(target.split("#")[0] || target) + (target.includes("#") && !target.includes("#^") ? ` › ${target.split("#")[1]}` : "");

export async function printableMarkdown(md: string, path: string, src: PrintSources, depth = 0): Promise<string> {
  let body = splitFrontmatter(md)[1];
  // 展开查询块（tasks / pages / calendar）；未提供查询器或无法求值时给出温和提示，不默默留空标题
  const queryRe = /^(```|~~~)[ \t]*(\w+)[^\n]*\n([\s\S]*?)^\1[ \t]*$\n?/gm;
  let expanded = "";
  let lastIdx = 0;
  for (const m of body.matchAll(queryRe)) {
    const lang = m[2].toLowerCase();
    if (!QUERY_LANGS.has(lang)) continue;
    const at = m.index!;
    expanded += body.slice(lastIdx, at);
    const qLang = lang as QueryBlockLang;
    const result = src.query ? await src.query(qLang, m[3]) : null;
    if (result != null) {
      const trimmed = result.trimEnd();
      expanded += trimmed ? trimmed + "\n\n" : "";
    } else {
      expanded += `> *${QUERY_FALLBACK[qLang]}*\n\n`;
    }
    lastIdx = at + m[0].length;
  }
  if (lastIdx > 0) body = expanded + body.slice(lastIdx);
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

  // 行内的 ![[图片]]（和文字写在同一行，编辑器里照样显示成图片）：也换成图片；不是图片的只写名字
  const inline = new Map<string, string>();
  for (const part of body.split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$)/m).filter((_, i) => i % 2 === 0)) {
    for (const m of part.matchAll(/!\[\[([^\]|#]+)(?:\|([^\]]*))?\]\]/g)) {
      if (inline.has(m[0])) continue;
      const target = m[1].trim();
      const hit = IMAGE_EXT.test(target) ? resolveLink(target, src.paths, path) ?? src.paths.find((p) => baseName(p) === baseName(target) || p.endsWith("/" + target) || p === target) ?? null : null;
      const url = hit && IMAGE_EXT.test(hit) ? await src.image(hit) : null;
      const w = Number(m[2]);
      if (url) inline.set(m[0], `![${Number.isFinite(w) && w > 0 ? `w=${w}` : baseName(hit!)}](${url})`);
    }
  }

  body = outsideCode(body, (t) => t
    .replace(/!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (all, target: string, alias?: string) => inline.get(all) ?? `*${linkText(target, alias)}*`)
    // [[链接|别名]] → 别名；[[笔记#标题]] → 笔记 › 标题
    .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_a, target: string, alias?: string) => linkText(target, alias)));

  return listLines(await expandViewBlocks(body, src.view));
}

const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+\S/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/// 段落以外的块：标题、分隔线、引用、表格、HTML
const OTHER_BLOCK = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|\||<)/;
const TASK_ITEM = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[(.)\](?:[ \t\u00a0]+(.*))?$/;
const indentWidth = (ws: string) => [...ws].reduce((w, c) => w + (c === "\t" ? 4 - (w % 4) : 1), 0);
/// 去掉行首 n 列缩进（tab 按 4 列算）
function dedent(line: string, n: number): string {
  let w = 0, i = 0;
  while (i < line.length && w < n && (line[i] === " " || line[i] === "\t")) { w += line[i] === "\t" ? 4 - (w % 4) : 1; i++; }
  return " ".repeat(Math.max(0, w - n)) + line.slice(i);
}

/// 列表、待办按编辑器里看到的那样一行一项（编辑器、iOS 都是逐行显示的，CommonMark 不是）：
/// - 紧跟在段落后面、缩进了（Tab 或 4 个空格）的列表行会被当成段落的续行，几个待办挤成一行；
///   开头缩进 4 列以上、前面是空行或标题时又会变成代码块。不在列表里时，列表前面补空行，整段列表去掉多余的缩进。
/// - 段落后面从 2. 开始的有序列表不能打断段落：同样补空行。
/// - Obsidian Tasks 的其他状态：[-] 取消写成划掉的已完成，[/] 进行中等写成未完成；只有 [ ] 的空待办和
///   [ ] 后面是不换行空格的也认成待办。
export function listLines(md: string): string {
  const out: string[] = [];
  let fence: string | null = null, math = false;
  let prev: "blank" | "para" | "list" | "other" = "blank";
  let inList = false, shift = 0;
  for (const raw of md.split("\n")) {
    let line = raw;
    const f = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      out.push(shift ? dedent(line, shift) : line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length).trim()) fence = null;
      continue;
    }
    if (math) { out.push(line); if (line.trim().endsWith("$$")) math = false; continue; }
    if (!line.trim()) { out.push(line); prev = "blank"; continue; }
    const m = RULE.test(line) ? null : LIST_ITEM.exec(line);
    if (m) {
      if (!inList) {
        if (prev === "para") out.push("");
        inList = true;
        shift = indentWidth(m[1]);
      }
      if (shift) line = dedent(line, shift);
      const t = TASK_ITEM.exec(line);
      if (t) {
        const [, head, st] = t, text = t[3] ?? "";
        if (st === "-") line = `${head}[x] ${text.trim() ? `~~${text.trim()}~~` : "\u00a0"}`;
        else line = `${head}[${st === "x" || st === "X" ? "x" : " "}] ${text || "\u00a0"}`;
      }
      out.push(line);
      prev = "list";
      continue;
    }
    if (inList) {
      // 列表里的续行（缩进的，或者紧跟着的「懒」续行）；空行后面顶格写的才算列表结束
      const deeper = indentWidth(/^[ \t]*/.exec(line)![0]) > shift;
      if (deeper || (prev !== "blank" && !OTHER_BLOCK.test(dedent(line, shift)) && !RULE.test(dedent(line, shift)))) {
        line = shift ? dedent(line, shift) : line;
        if (f) fence = f[1];
        out.push(line);
        prev = "list";
        continue;
      }
      inList = false;
      shift = 0;
    }
    out.push(line);
    const t = line.trim();
    if (f) { fence = f[1]; prev = "other"; }
    else if (t.startsWith("$$") && !(t.length > 4 && t.endsWith("$$"))) { math = true; prev = "other"; }
    else prev = OTHER_BLOCK.test(line) || RULE.test(line) ? "other" : "para";
  }
  return out.join("\n");
}

/// 正文开头没有一级标题时，用文件名当标题
export function withTitle(md: string, path: string): { md: string; title: string } {
  const m = /^\s*#\s+(.+?)\s*#*\s*$/m.exec(md);
  const first = md.trimStart();
  if (m && first.startsWith("#") && !first.startsWith("##")) return { md, title: m[1].replace(/[*_`]/g, "") };
  const title = baseName(path);
  return { md: `# ${title}\n\n${md}`, title };
}
