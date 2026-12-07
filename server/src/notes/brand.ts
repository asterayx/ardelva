// 知识库的「品牌规范」页面（模板见 skills/builtin/brand/starter/）解析成导出 PDF 用的品牌资料：颜色、字体、Logo、页脚文字。
// 服务器导出（pdf.ts）和网页排版页（web/ui/PrintNote.tsx）共用；iOS 本机导出有一份同样规则的 Swift 版（Ardelva/Notes/NoteBrand.swift）。
// 页面还是模板（开头有「这是模板」那一行）或者什么都没填时返回 null，导出时不加品牌。

import { baseName, resolveLink, splitFrontmatter } from "./paths";

export const BRAND_SLOTS = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"] as const;
export type BrandSlot = (typeof BRAND_SLOTS)[number];

export interface BrandFont { latin?: string; cjk?: string }

export interface Brand {
  /// 槽位 → 6 位十六进制（大写，不带 #）；只有页面里写了的槽位
  colors: Partial<Record<BrandSlot, string>>;
  fonts: { heading?: BrandFont; body?: BrandFont };
  /// 浅色背景用的 Logo：parseBrand 返回附件路径，PrintJob 里是排版页能打开的地址
  logo: string | null;
  footer: string | null;
  company: string | null;
}

/// 品牌规范页面的名字（中文、英文模板），和品牌技能里的 [[品牌规范]] 一样按文件名找，在哪个文件夹都行
export const BRAND_PAGE_NAMES = ["品牌规范", "Brand Guidelines"];

/// 在全部笔记路径里找品牌规范页面
export function findBrandPage(paths: string[]): string | null {
  const md = paths.filter((p) => /\.(md|markdown)$/i.test(p));
  for (const n of BRAND_PAGE_NAMES) {
    const hit = resolveLink(n, md);
    if (hit) return hit;
  }
  return null;
}

const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
/// 深色背景用的 Logo（白色、反白版）：导出的页面是白底，不用它们
const DARK_BG_LOGO = /white|light|反白|白色|dark[-_ ]?(bg|background)/i;
const TEMPLATE_LINE = /^\s*>\s*(这是模板|this is a template)/im;
const SLOT_KEYS = new Map(BRAND_SLOTS.map((s) => [s.toLowerCase(), s]));

const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const isDivider = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

/// 「#1e3a5f」「1E3A5F」「#abc」→ 1E3A5F；不是颜色返回 null
export function hexColor(raw: string): string | null {
  const s = raw.replace(/[`*\s]/g, "").replace(/^#/, "");
  if (/^[0-9a-f]{6}$/i.test(s)) return s.toUpperCase();
  if (/^[0-9a-f]{3}$/i.test(s)) return [...s].map((c) => c + c).join("").toUpperCase();
  return null;
}

/// 还没填的占位（（填写）、(e.g. …)、例如…）、空值返回 null；去掉外面的引号
function filled(raw: string | undefined): string | null {
  let s = (raw ?? "").replace(/[*_`]/g, "").trim();
  if (!s || /^[-—–/]+$/.test(s)) return null;
  if (/^[（(].*[）)]$/.test(s)) return null;
  if (/^(例如|比如|如：|填写|e\.g\.|eg\b|for example|fill in|optional|可选)/i.test(s)) return null;
  const q = /^[「“"'『](.*)[」”"'』]$/.exec(s);
  if (q) s = q[1].trim();
  return s || null;
}

/// 字体名只留常见字符（会写进 CSS）
function fontName(raw: string | undefined): string | undefined {
  const s = filled(raw)?.replace(/[;{}<>"'\\]/g, "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, 60) : undefined;
}

/// 按标题切成小节：小节标题 → 内容行
function sections(body: string): { title: string; lines: string[] }[] {
  const out: { title: string; lines: string[] }[] = [{ title: "", lines: [] }];
  let fence = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) out.push({ title: h[1], lines: [] });
    else out[out.length - 1].lines.push(line);
  }
  return out;
}

/// 一段文字里的图片附件链接（![[x.png]]、[[x.png]]、![](x.png)、[x](x.png)），按出现的顺序
function imageTargets(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/!?\[\[([^\]|#\n]+)[^\]\n]*\]\]|!?\[[^\]\n]*\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    let t = (m[1] ?? m[2] ?? "").trim();
    if (!t || /^[a-z][a-z0-9+.-]*:/i.test(t)) continue; // 外部网址不用（导出容器不联网）
    try { t = decodeURIComponent(t); } catch { /* 原样 */ }
    t = t.replace(/^\.\//, "");
    if (IMAGE.test(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

/// 「页脚文字：…」「Footer text: …」这类一行一项的设置
function setting(lines: string[], keys: RegExp): string | null {
  for (const line of lines) {
    const m = /^\s*(?:[-*+]\s+)?(?:\*\*)?([^:：]{1,24}?)(?:\*\*)?\s*[:：]\s*(?:\*\*)?(.*)$/.exec(line);
    if (m && keys.test(m[1].trim())) return filled(m[2].replace(/\*\*$/, ""));
  }
  return null;
}

/**
 * 解析品牌规范页面。paths 是全部笔记和附件的路径（Logo 解析成附件路径用），from 是页面自己的路径。
 * 还是模板、或者颜色字体 Logo 页脚都没有时返回 null。
 */
export function parseBrand(md: string, paths: string[] = [], from?: string): Brand | null {
  const body = splitFrontmatter(md)[1];
  if (TEMPLATE_LINE.test(body)) return null;
  const secs = sections(body);
  const all = secs.flatMap((s) => s.lines);
  const sec = (re: RegExp) => secs.filter((s) => re.test(s.title)).flatMap((s) => s.lines);

  // 颜色：表格里第一格是槽位名的行，取这一行最后一个像颜色的格子（在哪一节都认，槽位名够独特）
  const colors: Brand["colors"] = {};
  for (const line of all) {
    if (!line.trim().startsWith("|") || isDivider(line)) continue;
    const c = cells(line);
    const slot = SLOT_KEYS.get(c[0].replace(/[`*]/g, "").trim().toLowerCase());
    if (!slot || colors[slot]) continue;
    const hex = c.slice(1).map(hexColor).filter((x): x is string => !!x).pop();
    if (hex) colors[slot] = hex;
  }

  // 字体：「字体」一节（没有这一节时看全文）里第一格是 标题 / 正文 的行；列按表头的 西文 / 中文 找，没有表头按顺序
  const fonts: Brand["fonts"] = {};
  const fontLines = sec(/字体|fonts?|typograph/i);
  let latinCol = 1, cjkCol = 2;
  for (const line of fontLines.length ? fontLines : all) {
    if (!line.trim().startsWith("|") || isDivider(line)) continue;
    const c = cells(line);
    const lat = c.findIndex((x, i) => i > 0 && /西文|英文|latin|western|english/i.test(x));
    const cjk = c.findIndex((x, i) => i > 0 && /中文|cjk|chinese|东亚|east asian/i.test(x));
    if (lat > 0 || cjk > 0) { if (lat > 0) latinCol = lat; if (cjk > 0) cjkCol = cjk; continue; }
    const k = c[0].replace(/[*`]/g, "").trim();
    const which = /^(标题|headings?|titles?|display)$/i.test(k) ? "heading" : /^(正文|body|text|body text)$/i.test(k) ? "body" : null;
    if (!which || fonts[which]) continue;
    const f: BrandFont = {};
    const latin = fontName(c[latinCol]), han = fontName(c[cjkCol]);
    if (latin) f.latin = latin;
    if (han) f.cjk = han;
    if (f.latin || f.cjk) fonts[which] = f;
  }

  // Logo：「Logo」一节里的图片附件；没有时看全文里名字带 logo 的图片。优先浅色背景用的（名字里没有 white、反白…）
  let logo: string | null = null;
  const logoLines = sec(/logo|标志|标识|徽标/i).join("\n");
  let imgs = imageTargets(logoLines);
  if (!imgs.length) imgs = imageTargets(all.join("\n")).filter((t) => /logo|标志|标识|徽标/i.test(baseName(t)));
  const files = paths.filter((p) => IMAGE.test(p));
  const resolved = imgs.map((t) => resolveLink(t, files, from) ?? files.find((p) => p === t || p.endsWith("/" + t)) ?? null).filter((p): p is string => !!p);
  logo = resolved.find((p) => !DARK_BG_LOGO.test(baseName(p))) ?? resolved[0] ?? null;

  const other = sec(/其他|其它|other|misc/i);
  const lines = other.length ? other : all;
  const footer = setting(lines, /^(页脚文字|页脚|footer( text)?)$/i);
  const company = setting(lines, /^(公司全称|公司名称|公司|company( name)?|legal name)$/i);

  if (!Object.keys(colors).length && !fonts.heading && !fonts.body && !logo && !footer) return null;
  return { colors, fonts, logo, footer, company };
}

/// 品牌字体名的常见别名（中文名 → 系统里的英文名），排版时一起写进 font-family
const FONT_ALIASES: Record<string, string[]> = {
  "微软雅黑": ["Microsoft YaHei"], "宋体": ["SimSun"], "黑体": ["SimHei"], "楷体": ["KaiTi"], "仿宋": ["FangSong"],
  "苹方": ["PingFang SC"], "思源黑体": ["Source Han Sans SC", "Noto Sans CJK SC"], "思源宋体": ["Source Han Serif SC", "Noto Serif CJK SC"],
  "microsoft yahei": ["微软雅黑"],
};

/// 一组品牌字体写成 CSS 的 font-family 开头部分（带引号，逗号分隔）；没有时是空串
export function brandFontStack(f: BrandFont | undefined): string {
  const names: string[] = [];
  for (const n of [f?.latin, f?.cjk]) {
    if (!n) continue;
    for (const x of [n, ...(FONT_ALIASES[n.toLowerCase()] ?? [])]) if (!names.includes(x)) names.push(x);
  }
  return names.map((n) => `'${n}'`).join(", ");
}

/// 品牌字体看起来是衬线体（宋体、Georgia…）：备用字体也选衬线的
export function brandFontIsSerif(f: BrandFont | undefined): boolean {
  const s = `${f?.latin ?? ""} ${f?.cjk ?? ""}`;
  if (/sans|黑|雅黑|苹方|pingfang|gothic|圆/i.test(s)) return false;
  return /serif|宋|明朝|mincho|仿宋|楷|georgia|times|garamond|baskerville|palatino|cambria|caslon|didot|bodoni|merriweather|playfair|minion/i.test(s);
}

/// 排版页用的品牌资料：找到品牌规范页面、解析，Logo 换成 image() 给的地址（服务器导出和网页排版页共用）
export async function loadBrand(paths: string[], read: (path: string) => Promise<string | null>, image: (path: string) => Promise<string | null>): Promise<Brand | null> {
  const page = findBrandPage(paths);
  const md = page ? await read(page) : null;
  const brand = md == null ? null : parseBrand(md, paths, page ?? undefined);
  if (!brand) return null;
  const logo = brand.logo ? await image(brand.logo) : null;
  return { ...brand, logo };
}
