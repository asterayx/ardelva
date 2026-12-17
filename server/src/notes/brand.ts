// 公司品牌：用户设置里的 settings.brand（BrandConfig，各设备同步）。导出 PDF（服务器 pdf.ts、网页排版页 web/ui/PrintNote.tsx、
// iOS 本机导出 Ardelva/Notes/NotePDF.swift）和「品牌」技能（skills/index.ts）都从这里取颜色、字体、Logo、页眉页脚。
// Logo 是上传到用户 R2 空间的文件（server/src/brandlogo.ts），设置里只记 LogoRef（内容哈希、类型、原文件名）。
// 知识库的「品牌规范」页面只用来一次性导入（设置 → 品牌 →「从品牌规范页导入」，importBrandPage），导出时不再读它。
// 不引用 cloudflare:workers：网页和 Node 单元测试都能用。

import { baseName, resolveLink, splitFrontmatter } from "./paths";

export const BRAND_SLOTS = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"] as const;
export type BrandSlot = (typeof BRAND_SLOTS)[number];

export interface BrandFont { latin?: string; cjk?: string }

/// 品牌规范页面解析的结果（只给导入用）
export interface Brand {
  /// 槽位 → 6 位十六进制（大写，不带 #）；只有页面里写了的槽位
  colors: Partial<Record<BrandSlot, string>>;
  /// 页面里单独写了「主色」时的值（和设置页的字段同名的写法）；没写时导入用 accent1
  primary?: string;
  fonts: { heading?: BrandFont; body?: BrandFont };
  /// logos 的第一个（附件路径）
  logo: string | null;
  /// Logo 一节里的全部图片（附件路径），按优先顺序（完整 Logo 在前、独立图标其次、名字写明深色背景用的放最后）
  logos: string[];
  /// logos 各自的类别：0 完整 Logo、1 独立图标、2 名字写明深色背景用的（和 logos 一一对应）。导入时只用来预先猜一下，由用户确认
  logoRanks: number[];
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
/// 名字写明是深色背景用的 Logo（白色、反白版）：导入时猜它是深色背景用的，排在最后。
/// 不看 light / dark：有的品牌包里 Light 指“浅色背景用”（彩色版），有的指“浅色的 Logo”（白色版），由用户在导入时确认
const DARK_BG_LOGO = /white|反白|白色|reverse|negative|inverse|on[-_ ]?dark|dark[-_ ]?(bg|background)/i;
/// 独立图标（没有字标）：完整 Logo 优先
const ICON_LOGO = /icon|图标|symbol|mark(?!et)|favicon/i;
/// 括号里的模板提示（（把 Logo 拖到这里）、（填写）、（例如…））
const HINT = /拖到|拖进|填写|例如|比如|可以不填|没有可不填|e\.g\.|drag|fill in|optional|if any|leave blank/i;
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
  if (!s || s === "待填写" || /^[-—–/]+$/.test(s)) return null;
  // 整个值套在括号里：模板提示是没填，真正的内容（有人保留了模板的括号）去掉括号照用
  const p = /^[（(](.*)[）)]$/.exec(s);
  if (p) {
    if (HINT.test(p[1])) return null;
    s = p[1].trim();
  }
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

/// 一段文字里的全部颜色（6 位十六进制，带不带 # 都行；3 位的要带 #），按出现的顺序
function hexList(text: string): string[] {
  return [...text.replace(/[`*]/g, "").matchAll(/(?<![0-9a-z#])(?:#?[0-9a-f]{6}|#[0-9a-f]{3})(?![0-9a-z])/gi)].map((m) => hexColor(m[0])).filter((x): x is string => !!x);
}

/// 和设置页的字段同名、一行一项的写法：「主色 185BC7」「- 标题颜色：#185BC7」「标题西文 Noto Sans」。
/// 冒号可以不写（助理整理的页面常常只用空格隔开）；名字后面括号里的说明不算。返回名字后面的值
function labeled(lines: string[], label: RegExp): string | null {
  const re = new RegExp(`^\\s*(?:[-*+]\\s+)?\\**(?:${label.source})\\**(?:\\s*[（(][^（）()]*[）)])?\\**(?:\\s*[:：]\\s*|\\s+)(.+)$`, "i");
  for (const line of lines) {
    if (line.trim().startsWith("|")) continue;
    const v = re.exec(line)?.[1].trim();
    if (v) return v;
  }
  return null;
}

/**
 * 解析品牌规范页面。paths 是全部笔记和附件的路径（Logo 解析成附件路径用），from 是页面自己的路径。
 * 还是模板、或者颜色字体 Logo 页脚都没有时返回 null。
 */
export function parseBrand(md: string, paths: string[] = [], from?: string, opts: { allowTemplate?: boolean } = {}): Brand | null {
  const body = splitFrontmatter(md)[1];
  if (!opts.allowTemplate && TEMPLATE_LINE.test(body)) return null;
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
    const k = c[0].replace(/[*`]/g, "").trim();
    const which = /^(标题|headings?|titles?|display)$/i.test(k) ? "heading" : /^(正文|body|text|body text)$/i.test(k) ? "body" : null;
    // 表头行：第一格不是 标题 / 正文（字体名里的「CJK」不能把数据行当成表头，例如 Noto Sans CJK SC）
    if (!which) {
      const lat = c.findIndex((x, i) => i > 0 && /西文|英文|latin|western|english/i.test(x));
      const cjk = c.findIndex((x, i) => i > 0 && /中文|cjk|chinese|东亚|east asian/i.test(x));
      if (lat > 0) latinCol = lat;
      if (cjk > 0) cjkCol = cjk;
      continue;
    }
    if (fonts[which]) continue;
    const f: BrandFont = {};
    const latin = fontName(c[latinCol]), han = fontName(c[cjkCol]);
    if (latin) f.latin = latin;
    if (han) f.cjk = han;
    if (f.latin || f.cjk) fonts[which] = f;
  }

  // 全员空间的初始规范使用「主色 / 辅色」和「标题 / 正文字体」两行。
  const pair = setting(all, /^主色\s*\/\s*辅色(?:[（(]HEX[）)])?$/i);
  if (pair) {
    const [primary, secondary] = pair.split(/[、,，/]/);
    const a = hexColor(primary), b = secondary && hexColor(secondary);
    if (a) colors.accent1 ??= a;
    if (b) colors.accent2 ??= b;
  }
  const faces = setting(all, /^标题\s*\/\s*正文字体$/);
  if (faces) {
    const [heading, body] = faces.split(/[、,，/]/).map(fontName);
    if (heading) fonts.heading ??= {latin:heading};
    if (body) fonts.body ??= {latin:body};
  }

  // 和设置页字段同名的一行一项写法（主色 / 标题颜色 / 正文颜色 / 链接颜色 / 浅色底纹 / 强调色，标题西文 / 标题中文 / 正文西文 / 正文中文）：
  // 表格里已经有的槽位不覆盖
  const one = (label: RegExp) => { const v = labeled(all, label); return v ? hexList(v)[0] : undefined; };
  const primary = one(/主色调?|品牌主色|主要?颜色|primary(?: colou?r)?/);
  const named: [BrandSlot, RegExp][] = [
    ["dk2", /标题(?:颜色|色)|heading colou?r/], ["dk1", /正文(?:颜色|色)|(?:text|body) colou?r/],
    ["hlink", /链接(?:颜色|色)|link colou?r/], ["lt2", /浅色底纹|底纹(?:颜色|色)?|tint(?: colou?r)?/],
  ];
  for (const [slot, label] of named) { const v = one(label); if (v) colors[slot] ??= v; }
  const accentLine = labeled(all, /强调色|辅助色|accents?(?: colou?rs?)?/);
  if (accentLine) hexList(accentLine).slice(0, 6).forEach((x, i) => { colors[`accent${i + 1}` as BrandSlot] ??= x; });
  if (primary) colors.accent1 ??= primary;
  const face = (which: "heading" | "body", k: "latin" | "cjk", label: RegExp) => {
    const v = fontName(labeled(fontLines.length ? fontLines : all, label) ?? undefined);
    if (v && !fonts[which]?.[k]) fonts[which] = { ...fonts[which], [k]: v };
  };
  face("heading", "latin", /标题(?:西文|英文)(?:字体)?|heading (?:latin|western|english)(?: font)?/);
  face("heading", "cjk", /标题中文(?:字体)?|heading (?:cjk|chinese)(?: font)?/);
  face("body", "latin", /正文(?:西文|英文)(?:字体)?|body (?:latin|western|english)(?: font)?/);
  face("body", "cjk", /正文中文(?:字体)?|body (?:cjk|chinese)(?: font)?/);

  // Logo：「Logo」一节里的图片附件；没有时看全文里名字带 logo 的图片。优先浅色背景用的（名字里没有 white、反白…）
  let logo: string | null = null;
  const logoLines = sec(/logo|标志|标识|徽标/i).join("\n");
  let imgs = imageTargets(logoLines);
  // 这一节里只写了文件名（`logo.svg`，没有做成链接）：也按名字在附件里找
  if (!imgs.length) imgs = [...logoLines.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim()).filter((t) => IMAGE.test(t) && !/^[a-z][a-z0-9+.-]*:/i.test(t));
  if (!imgs.length) imgs = imageTargets(all.join("\n")).filter((t) => /logo|标志|标识|徽标/i.test(baseName(t)));
  const files = paths.filter((p) => IMAGE.test(p));
  const resolved = imgs.map((t) => resolveLink(t, files, from) ?? files.find((p) => p === t || p.endsWith("/" + t)) ?? null).filter((p): p is string => !!p);
  const rank = (p: string) => (DARK_BG_LOGO.test(baseName(p)) ? 2 : ICON_LOGO.test(baseName(p)) ? 1 : 0);
  const sorted = [...new Set(resolved)].map((p, i) => ({ p, i, r: rank(p) })).sort((a, b) => a.r - b.r || a.i - b.i);
  const logos = sorted.map((x) => x.p), logoRanks = sorted.map((x) => x.r);
  logo = logos[0] ?? null;

  const other = sec(/其他|其它|other|misc/i);
  const lines = other.length ? other : all;
  const footer = setting(lines, /^(页脚文字|页脚|footer( text)?)$/i);
  const company = setting(lines, /^(公司全称|公司名称|公司|company( name)?|legal name)$/i);

  if (!Object.keys(colors).length && !fonts.heading && !fonts.body && !logo && !footer) return null;
  return { colors, ...(primary ? { primary } : {}), fonts, logo, logos, logoRanks, footer, company };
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

// MARK: 设置里的品牌（settings.brand）

/// 页眉左右两格各放什么：Logo、标题、导出日期、「标题 · 日期」、自定义文字、不放
export type HeaderSlot = "logo" | "title" | "date" | "title+date" | "text" | "none";
export const HEADER_SLOTS: readonly HeaderSlot[] = ["logo", "title", "date", "title+date", "text", "none"];

/// Logo 能用的格式 → 扩展名
export const LOGO_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg" } as const;
export type LogoMime = keyof typeof LOGO_TYPES;
/// Logo 文件大小上限（不需要配置：Logo 通常几十 KB）
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const MAX_TEXT = 120;
const MAX_ACCENTS = 6;

/// 上传的 Logo 文件：内容的 SHA-256（文件在 R2 里按它存，客户端按它缓存、判断要不要重新下载）、类型、原文件名、字节数
export interface LogoRef { hash: string; mime: LogoMime; name: string; size: number }

export interface BrandColors {
  /// 主色：标题下面的线、表头下边线、引用的左边线
  primary?: string;
  heading?: string;
  text?: string;
  link?: string;
  /// 浅色底纹：表头、引用的底色
  tint?: string;
  /// 图表等用的强调色，按顺序（最多 6 个；对应 PPT 主题的 accent1–accent6）
  accents?: string[];
}

export interface BrandHeader {
  left: HeaderSlot;
  right: HeaderSlot;
  /// 选了「自定义文字」的格子显示的文字
  text?: string;
  /// 第一页也显示页眉（默认不显示：第一页标题上面放大 Logo）
  firstPage: boolean;
}

export interface BrandFooter { text?: string; showFolder: boolean; showPageNumber: boolean }

export interface BrandConfig {
  /// 导出 PDF 时套用品牌（技能不看这个开关，有资料就用）
  enabled: boolean;
  /// 颜色都是 6 位十六进制，大写、不带 #
  colors: BrandColors;
  fonts: { heading?: BrandFont; body?: BrandFont };
  /// light：浅色背景用（印在 PDF 白纸上）；dark：深色背景用（技能做 PPT 深色封面等）
  logo: { light?: LogoRef; dark?: LogoRef };
  header: BrandHeader;
  footer: BrandFooter;
  /// 公司全称
  company?: string;
}

/// 默认字体（公司字体规范）：品牌设置里哪一格空着就用这里的，配置里的字体不会是空的
export const DEFAULT_BRAND_FONTS: { heading: Required<BrandFont>; body: Required<BrandFont> } = {
  heading: { latin: "Georgia", cjk: "Noto Sans CJK SC" },
  body: { latin: "Calibri", cjk: "Noto Sans CJK SC" },
};

/// 字体补齐：缺的格子填默认字体
export function withDefaultFonts(f: { heading?: BrandFont; body?: BrandFont } | undefined): { heading: Required<BrandFont>; body: Required<BrandFont> } {
  const d = DEFAULT_BRAND_FONTS;
  return {
    heading: { latin: f?.heading?.latin || d.heading.latin, cjk: f?.heading?.cjk || d.heading.cjk },
    body: { latin: f?.body?.latin || d.body.latin, cjk: f?.body?.cjk || d.body.cjk },
  };
}

/// 默认值：页眉左边标题、右边日期（从第二页起），页脚左边文件夹、右边页码，和没有品牌时一样
export function defaultBrand(): BrandConfig {
  return {
    enabled: false, colors: {}, fonts: withDefaultFonts(undefined), logo: {},
    header: { left: "title", right: "date", firstPage: false },
    footer: { showFolder: true, showPageNumber: true },
  };
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null);

/// 一行文字：去掉控制字符、换行合成空格、限制长度；空的为 undefined
function cleanText(v: unknown, max = MAX_TEXT): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
  return s || undefined;
}

/// 字体名只留常见字符（会写进 CSS）
function cleanFontName(v: unknown): string | undefined {
  return cleanText(typeof v === "string" ? v.replace(/[;{}<>"'\\]/g, "") : v, 60);
}

function cleanFont(v: unknown): BrandFont | undefined {
  const o = obj(v);
  if (!o) return undefined;
  const f: BrandFont = {};
  const latin = cleanFontName(o.latin), cjk = cleanFontName(o.cjk);
  if (latin) f.latin = latin;
  if (cjk) f.cjk = cjk;
  return f.latin || f.cjk ? f : undefined;
}

function cleanLogo(v: unknown): LogoRef | undefined {
  const o = obj(v);
  if (!o || typeof o.hash !== "string" || !/^[0-9a-f]{64}$/i.test(o.hash)) return undefined;
  if (typeof o.mime !== "string" || !(o.mime in LOGO_TYPES)) return undefined;
  const mime = o.mime as LogoMime;
  const name = cleanText(typeof o.name === "string" ? o.name.replace(/[\\/]/g, "_") : undefined) ?? `logo.${LOGO_TYPES[mime]}`;
  const size = typeof o.size === "number" && Number.isFinite(o.size) ? Math.max(0, Math.min(MAX_LOGO_BYTES, Math.round(o.size))) : 0;
  return { hash: o.hash.toLowerCase(), mime, name, size };
}

const slot = (v: unknown, fallback: HeaderSlot): HeaderSlot => ((HEADER_SLOTS as readonly unknown[]).includes(v) ? v as HeaderSlot : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

/**
 * 设置里的品牌整理成规范的样子（客户端提交的、存着的都过一遍）：颜色转成 6 位大写十六进制（不是颜色的去掉），
 * 页眉的选项不认识的用默认值，文字去掉换行、限制长度，Logo 引用格式不对的去掉。不是对象时是默认值。
 */
export function normalizeBrand(raw: unknown): BrandConfig {
  const b = defaultBrand();
  const o = obj(raw);
  if (!o) return b;
  b.enabled = bool(o.enabled, false);
  const c = obj(o.colors) ?? {};
  for (const k of ["primary", "heading", "text", "link", "tint"] as const) {
    const h = typeof c[k] === "string" ? hexColor(c[k] as string) : null;
    if (h) b.colors[k] = h;
  }
  if (Array.isArray(c.accents)) {
    const accents = c.accents.map((x) => (typeof x === "string" ? hexColor(x) : null)).filter((x): x is string => !!x).slice(0, MAX_ACCENTS);
    if (accents.length) b.colors.accents = accents;
  }
  const f = obj(o.fonts) ?? {};
  b.fonts = withDefaultFonts({ heading: cleanFont(f.heading), body: cleanFont(f.body) });
  const l = obj(o.logo) ?? {};
  const light = cleanLogo(l.light), dark = cleanLogo(l.dark);
  if (light) b.logo.light = light;
  if (dark) b.logo.dark = dark;
  const h = obj(o.header) ?? {};
  b.header = { left: slot(h.left, "title"), right: slot(h.right, "date"), firstPage: bool(h.firstPage, false) };
  const ht = cleanText(h.text);
  if (ht) b.header.text = ht;
  const ft = obj(o.footer) ?? {};
  b.footer = { showFolder: bool(ft.showFolder, true), showPageNumber: bool(ft.showPageNumber, true) };
  const ftext = cleanText(ft.text);
  if (ftext) b.footer.text = ftext;
  const company = cleanText(o.company);
  if (company) b.company = company;
  return b;
}

/// 用户设置里的品牌（没设置过时为 null）
export function brandOf(settings: { brand?: unknown } | null | undefined): BrandConfig | null {
  return settings?.brand ? normalizeBrand(settings.brand) : null;
}

const sameFonts = (a: BrandConfig["fonts"], b: BrandConfig["fonts"]) => JSON.stringify(withDefaultFonts(a)) === JSON.stringify(withDefaultFonts(b));

/// 有没有填任何品牌资料（技能据此决定要不要附上「设置里的品牌」）
export function brandHasContent(b: BrandConfig | null | undefined): b is BrandConfig {
  if (!b) return false;
  const c = b.colors;
  return !!(c.primary || c.heading || c.text || c.link || c.tint || c.accents?.length || !sameFonts(b.fonts, DEFAULT_BRAND_FONTS) || b.logo.light || b.logo.dark || b.company || b.footer.text);
}

/// 品牌技能用的 PPT / Excel 主题（pptx、xlsx 技能 apply_theme 的 THEME）：只写设置里有的，缺的由技能按说明补齐
export function brandTheme(b: BrandConfig): Record<string, unknown> {
  const c = b.colors;
  const colors: Partial<Record<BrandSlot, string>> = {};
  if (c.text) colors.dk1 = c.text;
  if (c.heading) colors.dk2 = c.heading;
  if (c.tint) colors.lt2 = c.tint;
  const accents = c.accents?.length ? c.accents : c.primary ? [c.primary] : [];
  if (Object.keys(colors).length || accents.length) colors.lt1 = "FFFFFF";
  accents.slice(0, 6).forEach((x, i) => { colors[`accent${i + 1}` as BrandSlot] = x; });
  if (c.link) colors.hlink = c.link;
  const theme: Record<string, unknown> = {};
  if (b.company) theme.name = b.company;
  if (b.fonts.heading?.latin) theme.headFontFace = b.fonts.heading.latin;
  if (b.fonts.body?.latin) theme.bodyFontFace = b.fonts.body.latin;
  if (b.fonts.heading?.cjk) theme.headFontEa = b.fonts.heading.cjk;
  if (b.fonts.body?.cjk) theme.bodyFontEa = b.fonts.body.cjk;
  theme.colors = colors;
  return theme;
}

/// 排版页用的品牌（PrintJob.brand）：设置里的品牌，Logo 换成排版页能打开的地址（浅色背景用的那个）
export interface PrintBrand {
  colors: BrandColors;
  fonts: { heading?: BrandFont; body?: BrandFont };
  logo: string | null;
  header: BrandHeader;
  footer: BrandFooter;
  company?: string;
}

export function printBrand(b: BrandConfig, logo: string | null): PrintBrand {
  return { colors: b.colors, fonts: b.fonts, logo, header: b.header, footer: b.footer, ...(b.company ? { company: b.company } : {}) };
}

// MARK: 从品牌规范页导入

/// 导入的结果：只用来填设置页的表单，由用户确认后保存。logos 是页面里的图片附件，guess 是按文件名猜的用途
export interface BrandImport {
  colors: BrandColors;
  fonts: { heading?: BrandFont; body?: BrandFont };
  footer?: string;
  company?: string;
  logos: { path: string; guess: "light" | "dark" | null }[];
  /// 页面开头还有「这是模板」那一行：读到的可能是示例值，提醒用户核对
  template?: boolean;
}

/// 品牌规范页面 → 设置的字段：dk1 → 正文、dk2 → 标题、accent1 → 主色、hlink → 链接、lt2 → 底纹、accent1–6 → 强调色。
/// Logo 名字写明深色背景用的（white、反白…）猜作深色背景用，排在最前的另一个猜作浅色背景用。还是模板、什么都没填时为 null
export function importBrandPage(md: string, paths: string[] = [], from?: string): BrandImport | null {
  // 用户点了导入：开头还留着「这是模板」那一行也照样读（填进表单后由用户核对），只在结果里标出来
  const b = parseBrand(md, paths, from, { allowTemplate: true });
  if (!b) return null;
  const c = b.colors;
  const colors: BrandColors = {};
  if (b.primary ?? c.accent1) colors.primary = b.primary ?? c.accent1;
  if (c.dk2) colors.heading = c.dk2;
  if (c.dk1) colors.text = c.dk1;
  if (c.hlink) colors.link = c.hlink;
  if (c.lt2) colors.tint = c.lt2;
  const accents = (["accent1", "accent2", "accent3", "accent4", "accent5", "accent6"] as const).map((k) => c[k]).filter((x): x is string => !!x);
  if (accents.length) colors.accents = accents;
  const light = b.logoRanks.findIndex((r) => r < 2), dark = b.logoRanks.findIndex((r) => r === 2);
  const logos = b.logos.map((path, i) => ({ path, guess: i === light ? "light" as const : i === dark ? "dark" as const : null }));
  const footer = cleanText(b.footer), company = cleanText(b.company);
  const template = TEMPLATE_LINE.test(splitFrontmatter(md)[1]);
  return { colors, fonts: b.fonts, logos, ...(footer ? { footer } : {}), ...(company ? { company } : {}), ...(template ? { template } : {}) };
}

// MARK: Logo 文件

const NOT_IMAGE = "只支持 PNG、JPEG、WebP、SVG 格式的 Logo";

/// 检查上传的 Logo：按文件内容认格式（不信请求里写的类型），限制大小；SVG 里有脚本、事件属性、外部实体的不收。
/// 返回认出的类型，或者出错的原因（中文，出口再翻译）
export function checkLogo(data: Uint8Array): { mime: LogoMime } | { error: string } {
  if (!data.byteLength) return { error: "Logo 文件是空的" };
  if (data.byteLength > MAX_LOGO_BYTES) return { error: "Logo 文件太大（不能超过 2 MB）" };
  const b = data;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: "image/png" };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg" };
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return { mime: "image/webp" };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b); } catch { return { error: NOT_IMAGE }; }
  if (!/<svg[\s>]/i.test(text)) return { error: NOT_IMAGE };
  // 只当图片用（<img> 里脚本本来就不会运行），这里再挡一道：直接打开文件地址时也不会有脚本
  if (/<script[\s>]|<foreignObject[\s>]|<!ENTITY|javascript:|<[^>]*\son[a-z]+\s*=/i.test(text)) {
    return { error: "这个 SVG 里有脚本或外部内容，不能用作 Logo（请导出成普通的 SVG，或者用 PNG）" };
  }
  return { mime: "image/svg+xml" };
}
