// Markdown 内联/块级安全 HTML 白名单与 SVG 隔离解析（编辑器实时预览、阅读器、PDF/DOCX 导出共用）。
// 安全原则：
// 1. 仅放行显式白名单标签与属性，丢弃所有事件属性（on*）与危险协议（javascript:/vbscript:/data:text/html 等）。
// 2. <svg> 绝不直接注入宿主 DOM，仅规范化源码供 <img src="blob:..."> 或 <img src="data:image/svg+xml;base64,..."> 安全渲染。

export type SafeAlign = "left" | "center" | "right";

export interface SafeImgSpec {
  src: string;
  alt: string;
  width: number | null;
  height: number | null;
  align: SafeAlign | null;
}

export interface SafeSvgBlock {
  svg: string;
  title: string;
  caption: string;
  align: SafeAlign | null;
}

export interface SafeFigureImgBlock {
  img: SafeImgSpec;
  caption: string;
  align: SafeAlign | null;
}

export interface SafeDetailsBlock {
  open: boolean;
  summary: string;
  body: string;
}

export interface SafeAlignBlock {
  tag: "div" | "p";
  align: SafeAlign;
  body: string;
}

export interface SvgDimensions {
  width: number | null;
  height: number | null;
  viewBoxWidth: number | null;
  viewBoxHeight: number | null;
  /** 没有显式像素宽或使用百分比宽（如 width="100%" / 仅有 viewBox） */
  fluid: boolean;
}

const MAX_SVG_BYTES = 2 * 1024 * 1024;

// MARK: 1. 行内样式白名单（<span style="…">）

const ALLOWED_CSS_PROPS = new Set([
  "color", "background", "background-color", "border", "border-color", "border-width", "border-style", "border-radius",
  "display", "width", "height", "vertical-align", "font-weight", "font-style", "font-size", "font-family",
  "text-decoration", "text-decoration-color", "padding", "padding-left", "padding-right", "margin-left", "margin-right",
  "letter-spacing", "opacity",
]);

/// 净化后的 style；一条可用的都没有时返回 null
export function safeStyle(css: string): string | null {
  const out: string[] = [];
  for (const decl of css.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (!ALLOWED_CSS_PROPS.has(prop) || !value || value.length > 200) continue;
    // 不允许引用外部资源或脚本
    if (/url\s*\(|expression\s*\(|javascript:|[<>\\]|@import/i.test(value)) continue;
    if (prop === "display" && !/^(inline|inline-block)$/i.test(value)) continue;
    out.push(`${prop}:${value}`);
  }
  return out.length ? out.join(";") : null;
}

/// 一行里的 <span style="…">文字</span>（不嵌套）
export const SPAN_RE = /<span\s+style\s*=\s*(["'])([^"'<>]*)\1\s*>([^<]*)<\/span>/gi;

/// 纯语义行内 HTML 标签白名单（渲染时剥离所有属性）
export const SAFE_INLINE_TAGS = new Set([
  "sup", "sub", "kbd", "u", "mark", "del", "ins", "small", "strong", "b", "em", "i", "s", "code",
]);

const SAFE_ALIGN = new Set<SafeAlign>(["left", "center", "right"]);

// MARK: 2. HTML 实体、属性与 URL 校验

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
};

export function decodeHtmlEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (all, ent: string) => {
    if (ent[0] === "#") {
      const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return all; }
      }
      return all;
    }
    return NAMED_ENTITIES[ent.toLowerCase()] ?? all;
  });
}

export function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

/// 解析开标签的属性列表（忽略 on* 事件属性）
export function parseHtmlAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrText)) !== null) {
    const name = m[1].toLowerCase();
    if (name.startsWith("on")) continue;
    const raw = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[name] = decodeHtmlEntities(raw);
  }
  return attrs;
}

/// 剥离首尾空白与控制字符后的协议校验（防 javascript: / vbscript: / data: 注入）
function stripControlChars(s: string): string {
  return s.replace(/[\x00-\x20\x7f]+/g, "");
}

export function safeLinkHref(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const compact = stripControlChars(trimmed);
  const colon = compact.indexOf(":");
  if (colon >= 0) {
    const slash = compact.indexOf("/");
    const hash = compact.indexOf("#");
    const query = compact.indexOf("?");
    const firstSep = [slash, hash, query].filter((n) => n >= 0).sort((a, b) => a - b)[0];
    if (firstSep === undefined || colon < firstSep) {
      const scheme = compact.slice(0, colon).toLowerCase();
      if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") return null;
    }
  }
  if (/^\/\//.test(trimmed)) return null;
  return trimmed;
}

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i;

export function safeMediaHref(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const compact = stripControlChars(trimmed);
  if (/^data:/i.test(compact)) {
    return SAFE_DATA_IMAGE_RE.test(trimmed) ? trimmed : null;
  }
  const colon = compact.indexOf(":");
  if (colon >= 0) {
    const slash = compact.indexOf("/");
    const hash = compact.indexOf("#");
    const query = compact.indexOf("?");
    const firstSep = [slash, hash, query].filter((n) => n >= 0).sort((a, b) => a - b)[0];
    if (firstSep === undefined || colon < firstSep) {
      const scheme = compact.slice(0, colon).toLowerCase();
      if (scheme !== "http" && scheme !== "https" && scheme !== "blob") return null;
    }
  }
  if (/^\/\//.test(trimmed)) return null;
  return trimmed;
}

export function parseSafeDimension(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /^\s*(\d{1,4})(?:\.\d+)?\s*(?:px)?\s*$/i.exec(raw);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 16) return null;
  return Math.min(2400, Math.round(n));
}

export function parseSafeAlign(attrs: Record<string, string>): SafeAlign | null {
  const direct = attrs.align?.trim().toLowerCase() as SafeAlign | undefined;
  if (direct && SAFE_ALIGN.has(direct)) return direct;
  if (attrs.style) {
    for (const decl of attrs.style.split(";")) {
      const i = decl.indexOf(":");
      if (i < 0) continue;
      if (decl.slice(0, i).trim().toLowerCase() !== "text-align") continue;
      const v = decl.slice(i + 1).trim().toLowerCase() as SafeAlign;
      if (SAFE_ALIGN.has(v)) return v;
    }
  }
  return null;
}

export function parseSafeImgTag(tag: string): SafeImgSpec | null {
  const m = /^<img\b([^>]*?)\/?>$/i.exec(tag.trim());
  if (!m) return null;
  const attrs = parseHtmlAttrs(m[1]);
  const src = safeMediaHref(attrs.src);
  if (!src) return null;
  let width = parseSafeDimension(attrs.width);
  let height = parseSafeDimension(attrs.height);
  if ((!width || !height) && attrs.style) {
    for (const decl of attrs.style.split(";")) {
      const i = decl.indexOf(":");
      if (i < 0) continue;
      const p = decl.slice(0, i).trim().toLowerCase();
      const v = decl.slice(i + 1).trim();
      if (p === "width" && !width) width = parseSafeDimension(v);
      if (p === "height" && !height) height = parseSafeDimension(v);
    }
  }
  return {
    src,
    alt: attrs.alt ?? "",
    width,
    height,
    align: parseSafeAlign(attrs),
  };
}

export function parseSafeAnchorOpen(tag: string): { href: string; title?: string } | null {
  const m = /^<a\b([^>]*)>$/i.exec(tag.trim());
  if (!m) return null;
  const attrs = parseHtmlAttrs(m[1]);
  const href = safeLinkHref(attrs.href);
  if (!href) return null;
  return attrs.title ? { href, title: attrs.title } : { href };
}

export function isSafeHrTag(raw: string): boolean {
  return /^<hr\b[^>]*\/?>$/i.test(raw.trim());
}

export function isHtmlCommentBlock(raw: string): boolean {
  const s = raw.trim();
  return s.startsWith("<!--") && s.endsWith("-->") && s.length >= 7 && s.indexOf("-->", 4) === s.length - 3;
}

// MARK: 3. SVG 源码提取、规范化与 Data URL 编码

/// 规范化 SVG 源码：剥离外围 XML 声明/注释、补齐 xmlns，确保 <img> 加载不报错
export function normalizeSvgSource(raw: string): string | null {
  if (!raw || raw.length > MAX_SVG_BYTES) return null;
  const stripped = raw
    .trim()
    .replace(/^\s*(?:<\?xml[\s\S]*?\?>\s*)?/i, "")
    .replace(/^(?:<!--[\s\S]*?-->\s*)+/, "")
    .replace(/(?:\s*<!--[\s\S]*?-->)+$/, "")
    .trim();
  const open = /^<svg\b([^>]*)>/i.exec(stripped);
  if (!open || !/<\/svg>\s*$/i.test(stripped)) return null;
  let head = open[0];
  if (!/\bxmlns\s*=/i.test(head)) {
    head = head.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (/\bxlink:href\s*=/i.test(stripped) && !/\bxmlns:xlink\s*=/i.test(head)) {
    head = head.replace(/^<svg\b/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
  }
  return head + stripped.slice(open[0].length);
}

/// 跨环境（浏览器 + Cloudflare Worker + Node）UTF-8 → Base64 SVG Data URL
export function svgToDataUrl(svg: string): string {
  const normalized = normalizeSvgSource(svg) ?? svg;
  const bytes = new TextEncoder().encode(normalized);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:image/svg+xml;base64,${btoa(bin)}`;
}

/// 将 Mermaid 渲染出的 SVG 规范化为可安全放进 <img src="data:image/svg+xml;base64,..."> 的独立矢量图：
/// 1. 依据 viewBox 写入显式数值 width/height（替换 width="100%"），保证 Safari / Chromium / paged.js 在 max-height 下按准确比例缩放；
/// 2. 去掉根元素上的 inline max-width，由打印 CSS 统一控制单页缩放；
/// 3. 自闭合偶发的 HTML 风格 <br> / <hr>，防止独立 SVG XML 解析失败。
export function prepareMermaidPrintSvg(raw: string): string | null {
  const normalized = normalizeSvgSource(raw);
  if (!normalized) return null;
  const open = /^<svg\b([^>]*)>/i.exec(normalized);
  if (!open) return null;
  let attrs = open[1];
  const dims = extractSvgDimensions(normalized);
  const w = dims.viewBoxWidth ?? dims.width;
  const h = dims.viewBoxHeight ?? dims.height;
  if (w && h) {
    attrs = attrs
      .replace(/\s+width\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, "")
      .replace(/\s+height\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, "");
    attrs += ` width="${Math.ceil(w)}" height="${Math.ceil(h)}"`;
  }
  attrs = attrs.replace(/\s+style\s*=\s*(["'])([^"']*)\1/i, (_all, q: string, s: string) => {
    const cleaned = s
      .split(";")
      .map((x) => x.trim())
      .filter((x) => x && !/^max-width\s*:/i.test(x))
      .join("; ");
    return cleaned ? ` style=${q}${cleaned}${q}` : "";
  });
  const body = normalized
    .slice(open[0].length)
    .replace(/<(br|hr)(\s[^<>]*?)?(?<!\/)>/gi, "<$1$2/>");
  return `<svg${attrs}>${body}`;
}

export function extractSvgTitle(svg: string): string {
  const open = /<svg\b([^>]*)>/i.exec(svg);
  if (open) {
    const attrs = parseHtmlAttrs(open[1]);
    if (attrs["aria-label"]?.trim()) return attrs["aria-label"].trim();
  }
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(svg);
  if (title) {
    const t = stripHtmlTags(title[1]);
    if (t) return t;
  }
  return "";
}

export function extractSvgDimensions(svg: string): SvgDimensions {
  const open = /<svg\b([^>]*)>/i.exec(svg);
  if (!open) return { width: null, height: null, viewBoxWidth: null, viewBoxHeight: null, fluid: true };
  const attrs = parseHtmlAttrs(open[1]);
  const wRaw = attrs.width?.trim() ?? "";
  const hRaw = attrs.height?.trim() ?? "";
  const pxNum = (s: string): number | null => {
    const m = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(s);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const width = pxNum(wRaw);
  const height = pxNum(hRaw);
  let viewBoxWidth: number | null = null;
  let viewBoxHeight: number | null = null;
  if (attrs.viewbox) {
    const parts = attrs.viewbox.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      viewBoxWidth = parts[2];
      viewBoxHeight = parts[3];
    }
  }
  const fluid = width === null || /%$/.test(wRaw);
  return { width, height, viewBoxWidth, viewBoxHeight, fluid };
}

// MARK: 4. 块级 HTML 解析（<svg>、<figure>、<details>、align 块）

function extractCaption(inner: string): { caption: string; rest: string } {
  let caption = "";
  const rest = inner.replace(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/gi, (_, c: string) => {
    if (!caption) caption = stripHtmlTags(c);
    return "";
  });
  return { caption, rest };
}

/// 解析独立的 <svg>…</svg> 或 <figure>…<svg>…</svg>…</figure>（允许包裹 <figcaption>）
export function parseSvgBlock(raw: string): SafeSvgBlock | null {
  const s = raw.trim();
  if (!s) return null;

  // 情况 1：直接是 <svg>…</svg>
  const direct = normalizeSvgSource(s);
  if (direct) {
    return { svg: direct, title: extractSvgTitle(direct), caption: "", align: null };
  }

  // 情况 2：<figure ...> ... <svg ...>...</svg> ... </figure>
  const fig = /^<figure\b([^>]*)>([\s\S]*?)<\/figure>$/i.exec(s);
  if (!fig) return null;
  const figAttrs = parseHtmlAttrs(fig[1]);
  const align = parseSafeAlign(figAttrs);
  const { caption, rest } = extractCaption(fig[2]);
  const svg = normalizeSvgSource(rest);
  if (!svg) return null;
  return { svg, title: extractSvgTitle(svg) || caption, caption, align };
}

/// 解析 <figure>…<img …>…</figure>（含可选 <figcaption>）
export function parseFigureImgBlock(raw: string): SafeFigureImgBlock | null {
  const s = raw.trim();
  const fig = /^<figure\b([^>]*)>([\s\S]*?)<\/figure>$/i.exec(s);
  if (!fig) return null;
  const figAttrs = parseHtmlAttrs(fig[1]);
  const align = parseSafeAlign(figAttrs);
  const { caption, rest } = extractCaption(fig[2]);
  const cleaned = rest.replace(/<!--[\s\S]*?-->/g, "").trim();
  const img = parseSafeImgTag(cleaned);
  if (!img) return null;
  return { img, caption, align: align ?? img.align };
}

/// 解析 <details [open]>…<summary>…</summary>…</details>
export function parseDetailsBlock(raw: string): SafeDetailsBlock | null {
  const s = raw.trim();
  const m = /^<details\b([^>]*)>([\s\S]*?)<\/details>$/i.exec(s);
  if (!m) return null;
  const attrs = parseHtmlAttrs(m[1]);
  const open = "open" in attrs && attrs.open.toLowerCase() !== "false";
  let body = m[2];
  let summary = "";
  const sm = /^\s*<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(body);
  if (sm) {
    summary = stripHtmlTags(sm[1]);
    body = body.slice(sm[0].length);
  }
  return { open, summary, body: body.replace(/^\s*\n/, "").replace(/\n\s*$/, "") };
}

/// 解析 <div align="…">…</div> 或 <p align="…">…</p>
export function parseAlignBlock(raw: string): SafeAlignBlock | null {
  const s = raw.trim();
  const m = /^<(div|p)\b([^>]*)>([\s\S]*?)<\/\1>$/i.exec(s);
  if (!m) return null;
  const tag = m[1].toLowerCase() as "div" | "p";
  const attrs = parseHtmlAttrs(m[2]);
  const align = parseSafeAlign(attrs);
  if (!align) return null;
  return { tag, align, body: m[3].replace(/^\s*\n/, "").replace(/\n\s*$/, "") };
}

export type SafeHtmlBlockItem =
  | { kind: "html-comment"; startLine: number; endLine: number; lines: number }
  | { kind: "html-hr"; startLine: number; endLine: number }
  | { kind: "html-svg"; startLine: number; endLine: number; svg: string; title: string; caption: string; align: SafeAlign | null }
  | { kind: "html-figure-img"; startLine: number; endLine: number; img: SafeImgSpec; caption: string; align: SafeAlign | null }
  | { kind: "html-details"; startLine: number; endLine: number; summary: string; body: string; open: boolean }
  | { kind: "html-align"; startLine: number; endLine: number; align: SafeAlign; body: string };

/// 从第 start 行（1-indexed）起查找匹配的成对闭合标签行号（支持嵌套）
export function findClosingTagLine(lineCount: number, lineText: (ln: number) => string, start: number, tag: string): number {
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
  const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
  let depth = 0;
  for (let i = start; i <= lineCount; i++) {
    const text = lineText(i);
    const opens = (text.match(openRe) ?? []).length;
    const closes = (text.match(closeRe) ?? []).length;
    depth += opens - closes;
    if (depth <= 0 && closes > 0) return i;
  }
  return -1;
}

/// 尝试从第 ln 行（1-indexed）起识别一个安全 HTML 块（用于编辑器实时预览与纯函数单测）
export function matchSafeHtmlBlockAt(
  lineCount: number,
  lineText: (ln: number) => string,
  sliceLines: (startLn: number, endLn: number) => string,
  ln: number,
): SafeHtmlBlockItem | null {
  const trimmed = lineText(ln).trim();
  if (!trimmed.startsWith("<")) return null;

  // <!-- 多行 HTML 注释 -->
  if (trimmed.startsWith("<!--") && !trimmed.includes("-->")) {
    let end = ln + 1;
    while (end <= lineCount && !lineText(end).includes("-->")) end++;
    if (end <= lineCount && isHtmlCommentBlock(sliceLines(ln, end))) {
      return { kind: "html-comment", startLine: ln, endLine: end, lines: end - ln + 1 };
    }
    return null;
  }

  // 独立成行的 <hr> / <hr/>
  if (isSafeHrTag(trimmed)) {
    return { kind: "html-hr", startLine: ln, endLine: ln };
  }

  // <figure>…</figure>（包裹 <svg> 或 <img> + 可选 <figcaption>）
  if (/^<figure\b/i.test(trimmed)) {
    const end = findClosingTagLine(lineCount, lineText, ln, "figure");
    if (end >= ln) {
      const raw = sliceLines(ln, end);
      const svgBlock = parseSvgBlock(raw);
      if (svgBlock) {
        return { kind: "html-svg", startLine: ln, endLine: end, svg: svgBlock.svg, title: svgBlock.title, caption: svgBlock.caption, align: svgBlock.align };
      }
      const figImg = parseFigureImgBlock(raw);
      if (figImg) {
        return { kind: "html-figure-img", startLine: ln, endLine: end, img: figImg.img, caption: figImg.caption, align: figImg.align };
      }
    }
    return null;
  }

  // 独立的 <svg>…</svg>（允许前面带 <?xml …?>）
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?<svg\b/i.test(trimmed)) {
    const end = findClosingTagLine(lineCount, lineText, ln, "svg");
    if (end >= ln) {
      const svgBlock = parseSvgBlock(sliceLines(ln, end));
      if (svgBlock) {
        return { kind: "html-svg", startLine: ln, endLine: end, svg: svgBlock.svg, title: svgBlock.title, caption: svgBlock.caption, align: svgBlock.align };
      }
    }
    return null;
  }

  // <details [open]>…</details>
  if (/^<details\b/i.test(trimmed)) {
    const end = findClosingTagLine(lineCount, lineText, ln, "details");
    if (end >= ln) {
      const det = parseDetailsBlock(sliceLines(ln, end));
      if (det) {
        return { kind: "html-details", startLine: ln, endLine: end, summary: det.summary, body: det.body, open: det.open };
      }
    }
    return null;
  }

  // <div align="…">…</div> 或 <p align="…">…</p>
  const alignHead = /^<(div|p)\b[^>]*>/i.exec(trimmed);
  if (alignHead && (/\balign\s*=/i.test(alignHead[0]) || /\btext-align\s*:/i.test(alignHead[0]))) {
    const tag = alignHead[1].toLowerCase();
    const end = findClosingTagLine(lineCount, lineText, ln, tag);
    if (end >= ln) {
      const aligned = parseAlignBlock(sliceLines(ln, end));
      if (aligned) {
        return { kind: "html-align", startLine: ln, endLine: end, align: aligned.align, body: aligned.body };
      }
    }
  }
  return null;
}

/// 扫描整篇 Markdown 中的安全 HTML 块（自动跳过 YAML frontmatter、围栏代码块与 $$ 公式块）
export function scanSafeHtmlBlocksInMarkdown(md: string): SafeHtmlBlockItem[] {
  const lines = md.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const lineCount = lines.length;
  const lineText = (ln: number) => lines[ln - 1] ?? "";
  const sliceLines = (a: number, b: number) => lines.slice(a - 1, b).join("\n");
  const out: SafeHtmlBlockItem[] = [];
  let ln = 1;
  if (lineCount > 1 && lineText(1) === "---") {
    for (let i = 2; i <= lineCount; i++) if (lineText(i).trim() === "---") { ln = i + 1; break; }
  }
  while (ln <= lineCount) {
    const t = lineText(ln);
    const fence = /^\s*(```|~~~)\s*([\w+#.-]*)/.exec(t);
    if (fence) {
      let end = ln + 1;
      while (end <= lineCount && !lineText(end).trimStart().startsWith(fence[1])) end++;
      ln = end + 1;
      continue;
    }
    if (/^\s*\$\$/.test(t) && !/^\s*\$\$(.+)\$\$\s*$/.test(t)) {
      let end = ln + 1;
      while (end <= lineCount && !lineText(end).includes("$$")) end++;
      ln = end <= lineCount ? end + 1 : ln + 1;
      continue;
    }
    const hit = matchSafeHtmlBlockAt(lineCount, lineText, sliceLines, ln);
    if (hit) {
      out.push(hit);
      ln = hit.endLine + 1;
      continue;
    }
    ln++;
  }
  return out;
}
