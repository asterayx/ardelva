// 服务端 Open Graph 卡片 PNG 生成与 HTML 元标签注入（纯 TypeScript，零原生依赖，兼容 workerd / Node 22）。
// 浏览器端创建/发布公开分享时还会生成带完整中文字体（Noto Serif SC / Sans SC）的 1200x630 PNG；
// 通过纯 API 创建或实时笔记标题变更时，由本模块兜底动态生成标准 1200x630 PNG。

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;
export const MAX_OG_CARD_BYTES = 512 * 1024;
export const MAX_OG_COVER_BYTES = 5 * 1024 * 1024;

export interface OgMeta {
  title: string;
  description: string;
  url: string;
  image?: string;
  imageWidth?: number;
  imageHeight?: number;
  author?: string | null;
  article?: boolean;
}

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return null;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** 按文件头魔数识别图片类型（仅允许主流社媒兼容的 PNG / JPEG / WebP / GIF）。 */
export function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  if (parsePngDimensions(bytes)) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  return null;
}

export function decodeBase64Bytes(raw: unknown, maxBytes: number): Uint8Array | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/^data:image\/png;base64,/i, "").trim();
  if (!clean || clean.length > Math.ceil(maxBytes * 4 / 3) + 16) return null;
  if (!/^[A-Za-z0-9+/]+=*$/.test(clean)) return null;
  try {
    const bin = atob(clean);
    if (bin.length === 0 || bin.length > maxBytes) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n]+/g, " ");
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** 把 Open Graph 与 Twitter Cards 元标签注入 index.html 的 <head>。 */
export function injectOgMeta(html: string, meta: OgMeta): string {
  const title = meta.title.trim() || "Ardelva";
  const fullTitle = title === "Ardelva" ? "Ardelva" : `${title} — Ardelva`;
  const desc = meta.description.trim();
  const tags: string[] = [
    `<meta property="og:site_name" content="Ardelva" />`,
    `<meta property="og:type" content="${meta.article ? "article" : "website"}" />`,
    `<meta property="og:title" content="${escapeHtmlAttr(title)}" />`,
    `<meta property="og:url" content="${escapeHtmlAttr(meta.url)}" />`,
    `<meta name="twitter:card" content="${meta.image ? "summary_large_image" : "summary"}" />`,
    `<meta name="twitter:title" content="${escapeHtmlAttr(title)}" />`,
  ];
  if (desc) {
    tags.push(`<meta name="description" content="${escapeHtmlAttr(desc)}" />`);
    tags.push(`<meta property="og:description" content="${escapeHtmlAttr(desc)}" />`);
    tags.push(`<meta name="twitter:description" content="${escapeHtmlAttr(desc)}" />`);
  }
  if (meta.author) {
    tags.push(`<meta name="author" content="${escapeHtmlAttr(meta.author)}" />`);
  }
  if (meta.image) {
    tags.push(`<meta property="og:image" content="${escapeHtmlAttr(meta.image)}" />`);
    if (meta.imageWidth && meta.imageHeight) {
      tags.push(`<meta property="og:image:width" content="${meta.imageWidth}" />`);
      tags.push(`<meta property="og:image:height" content="${meta.imageHeight}" />`);
    }
    tags.push(`<meta name="twitter:image" content="${escapeHtmlAttr(meta.image)}" />`);
  }
  const block = "\n    " + tags.join("\n    ") + "\n  ";
  const withTitle = /<title>[\s\S]*?<\/title>/i.test(html)
    ? html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlText(fullTitle)}</title>`)
    : html.replace(/<\/head>/i, `  <title>${escapeHtmlText(fullTitle)}</title>\n</head>`);
  return /<\/head>/i.test(withTitle)
    ? withTitle.replace(/<\/head>/i, `${block}</head>`)
    : withTitle + block;
}

// MARK: 服务端兜底动态 PNG 卡片渲染（1200x630 RGB PNG）

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

async function zlibDeflate(raw: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(raw as BodyInit).body!.pipeThrough(new CompressionStream("deflate"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

// 简洁的 5x7 ASCII 点阵字模（用于服务端无浏览器画布时的兜底卡片渲染）
const FONT5X7: Record<string, string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  a: ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
  b: ["10000", "10000", "11110", "10001", "10001", "10001", "11110"],
  c: ["00000", "00000", "01110", "10000", "10000", "10001", "01110"],
  d: ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
  e: ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
  f: ["00110", "01001", "01000", "11100", "01000", "01000", "01000"],
  g: ["00000", "01111", "10001", "10001", "01111", "00001", "01110"],
  h: ["10000", "10000", "11110", "10001", "10001", "10001", "10001"],
  i: ["00100", "00000", "01100", "00100", "00100", "00100", "01110"],
  j: ["00010", "00000", "00110", "00010", "00010", "10010", "01100"],
  k: ["10000", "10000", "10010", "10100", "11000", "10100", "10010"],
  l: ["01100", "00100", "00100", "00100", "00100", "00100", "01110"],
  m: ["00000", "00000", "11010", "10101", "10101", "10001", "10001"],
  n: ["00000", "00000", "11110", "10001", "10001", "10001", "10001"],
  o: ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
  p: ["00000", "11110", "10001", "10001", "11110", "10000", "10000"],
  q: ["00000", "01111", "10001", "10001", "01111", "00001", "00001"],
  r: ["00000", "00000", "10110", "11001", "10000", "10000", "10000"],
  s: ["00000", "00000", "01111", "10000", "01110", "00001", "11110"],
  t: ["01000", "01000", "11100", "01000", "01000", "01001", "00110"],
  u: ["00000", "00000", "10001", "10001", "10001", "10011", "01101"],
  v: ["00000", "00000", "10001", "10001", "10001", "01010", "00100"],
  w: ["00000", "00000", "10001", "10001", "10101", "10101", "01010"],
  x: ["00000", "00000", "10001", "01010", "00100", "01010", "10001"],
  y: ["00000", "10001", "10001", "10001", "01111", "00001", "01110"],
  z: ["00000", "00000", "11111", "00010", "00100", "01000", "11111"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ",": ["00000", "00000", "00000", "00000", "00100", "00100", "01000"],
  ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
  "?": ["01110", "10001", "00001", "00110", "00100", "00000", "00100"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "&": ["01100", "10010", "10100", "01000", "10101", "10010", "01101"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "'": ["00100", "00100", "01000", "00000", "00000", "00000", "00000"],
  "\"": ["01010", "01010", "00000", "00000", "00000", "00000", "00000"],
  "·": ["00000", "00000", "00000", "00100", "00000", "00000", "00000"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

type RGB = readonly [number, number, number];

function fillRect(buf: Uint8Array, w: number, h: number, x0: number, y0: number, rw: number, rh: number, color: RGB) {
  const xStart = Math.max(0, Math.floor(x0));
  const yStart = Math.max(0, Math.floor(y0));
  const xEnd = Math.min(w, Math.floor(x0 + rw));
  const yEnd = Math.min(h, Math.floor(y0 + rh));
  const stride = w * 3 + 1;
  const [r, g, b] = color;
  for (let y = yStart; y < yEnd; y++) {
    let idx = y * stride + 1 + xStart * 3;
    for (let x = xStart; x < xEnd; x++) {
      buf[idx++] = r;
      buf[idx++] = g;
      buf[idx++] = b;
    }
  }
}

function fillCircle(buf: Uint8Array, w: number, h: number, cx: number, cy: number, radius: number, color: RGB) {
  const r2 = radius * radius;
  const xStart = Math.max(0, Math.floor(cx - radius));
  const xEnd = Math.min(w - 1, Math.ceil(cx + radius));
  const yStart = Math.max(0, Math.floor(cy - radius));
  const yEnd = Math.min(h - 1, Math.ceil(cy + radius));
  const stride = w * 3 + 1;
  const [r, g, b] = color;
  for (let y = yStart; y <= yEnd; y++) {
    const dy = y - cy;
    for (let x = xStart; x <= xEnd; x++) {
      const dx = x - cx;
      if (dx * dx + dy * dy <= r2) {
        const idx = y * stride + 1 + x * 3;
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
      }
    }
  }
}

function drawAsciiLine(buf: Uint8Array, w: number, h: number, text: string, x: number, y: number, scale: number, color: RGB, maxWidth: number) {
  let cursor = x;
  const step = 6 * scale;
  for (const ch of text) {
    if (cursor + 5 * scale > x + maxWidth) break;
    const glyph = FONT5X7[ch] ?? FONT5X7[ch.toUpperCase()];
    if (!glyph) {
      cursor += Math.round(step * 0.6);
      continue;
    }
    for (let row = 0; row < 7; row++) {
      const line = glyph[row];
      for (let col = 0; col < 5; col++) {
        if (line[col] === "1") {
          fillRect(buf, w, h, cursor + col * scale, y + row * scale, scale, scale, color);
        }
      }
    }
    cursor += step;
  }
}

function wrapAscii(text: string, maxChars: number, maxLines: number): string[] {
  const ascii = text.replace(/[^\x20-\x7e·]/g, " ").replace(/\s+/g, " ").trim();
  if (!ascii) return [];
  const words = ascii.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length <= maxChars) {
      current = next;
    } else {
      if (current) lines.push(current);
      if (lines.length >= maxLines) break;
      current = word.slice(0, maxChars);
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

/** 服务端纯 TS 兜底生成 1200x630 标准 PNG 卡片。 */
export async function renderServerOgCardPng(input: {
  title: string;
  excerpt?: string;
  author?: string | null;
  host?: string;
}): Promise<Uint8Array> {
  const w = OG_WIDTH;
  const h = OG_HEIGHT;
  const stride = w * 3 + 1;
  const raw = new Uint8Array(h * stride);
  // Warm paper background (#FBFAF7)
  const bg: RGB = [251, 250, 247];
  const card: RGB = [255, 255, 255];
  const hairline: RGB = [230, 226, 218];
  const accent: RGB = [26, 127, 114];
  const accentSoft: RGB = [232, 244, 241];
  const ink: RGB = [26, 33, 38];
  const ink2: RGB = [98, 108, 116];

  fillRect(raw, w, h, 0, 0, w, h, bg);
  // Outer card frame + inner white paper
  fillRect(raw, w, h, 54, 44, w - 108, h - 88, hairline);
  fillRect(raw, w, h, 56, 46, w - 112, h - 92, card);
  // Top accent bar inside card
  fillRect(raw, w, h, 56, 46, w - 112, 10, accent);
  // Decorative soft editorial badge at top-right
  fillCircle(raw, w, h, w - 150, 148, 42, accentSoft);
  fillCircle(raw, w, h, w - 150, 148, 18, accent);

  // Brand header
  fillRect(raw, w, h, 108, 112, 16, 42, accent);
  drawAsciiLine(raw, w, h, "ARDELVA", 140, 116, 5, ink, 420);

  // Title lines (ASCII when present; clean editorial fallback header for non-ASCII)
  const titleLines = wrapAscii(input.title, 28, 3);
  const displayTitle = titleLines.length ? titleLines : ["Shared Article on Ardelva"];
  let y = 216;
  for (const line of displayTitle) {
    drawAsciiLine(raw, w, h, line, 108, y, 6, ink, w - 240);
    y += 62;
  }

  // Excerpt lines
  const excerptLines = wrapAscii(input.excerpt ?? "", 52, 2);
  let ey = Math.max(y + 20, 392);
  for (const line of excerptLines) {
    drawAsciiLine(raw, w, h, line, 108, ey, 3, ink2, w - 240);
    ey += 34;
  }

  // Footer divider + author/host
  fillRect(raw, w, h, 108, h - 134, w - 216, 2, hairline);
  const footerParts = [input.author?.trim() || "", input.host?.trim() || "ardelva.com"].filter(Boolean);
  const footerText = footerParts.join(" · ").replace(/[^\x20-\x7e·]/g, "").trim() || "Ardelva";
  drawAsciiLine(raw, w, h, footerText, 108, h - 108, 3, ink2, w - 240);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, w, false);
  ihdrView.setUint32(4, h, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idatData = await zlibDeflate(raw);
  const chunks = [PNG_SIG, pngChunk("IHDR", ihdr), pngChunk("IDAT", idatData), pngChunk("IEND", new Uint8Array(0))];
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    png.set(c, offset);
    offset += c.length;
  }
  return png;
}
