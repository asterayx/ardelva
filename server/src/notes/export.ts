// Markdown 导出：纯 TS 实现（零外部依赖，兼容 Cloudflare Workers 与 Node.js）
// 1. buildZip：标准 UTF-8 ZIP 打包（兼容 macOS/Windows/Word/readZip）
// 2. markdownToDocx：将 Markdown 转成合法 OOXML Word (.docx) 文档（标题、段落、行内样式、列表、引用、代码块、表格）
// 3. buildMarkdownZip：将 Markdown 笔记及其引用的附件打包成可移植 .zip（附件放入 assets/ 并改写为标准相对链接）
import { splitFrontmatterBlock } from "./properties";
import { parseTable } from "./table";
import { baseName, parseLinksWithPos } from "./paths";
import {
  extractSvgTitle,
  isHtmlCommentBlock,
  isSafeHrTag,
  normalizeSvgSource,
  parseAlignBlock,
  parseDetailsBlock,
  parseFigureImgBlock,
  parseSafeAnchorOpen,
  parseSafeImgTag,
  parseSvgBlock,
  SAFE_INLINE_TAGS,
  safeStyle,
} from "./safeHtml";

export interface ZipEntryInput {
  name: string;
  data: Uint8Array;
}

const enc = new TextEncoder();

// MARK: 1. 标准 ZIP 打包（Store + CRC32 + UTF-8 Flag 0x0800）

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function normalizeZipEntryName(raw: string): string {
  const cleaned = raw.replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\\") || /[\x00-\x1f]/.test(cleaned)) {
    throw new Error(`Invalid ZIP entry name: ${raw}`);
  }
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`Unsafe ZIP entry path: ${raw}`);
  }
  return cleaned;
}

export function buildZip(entries: ZipEntryInput[]): Uint8Array {
  const meta: { nameBytes: Uint8Array; data: Uint8Array; crc: number; offset: number }[] = [];
  let offset = 0;
  let centralSize = 0;

  for (const entry of entries) {
    const safeName = normalizeZipEntryName(entry.name);
    const nameBytes = enc.encode(safeName);
    const data = entry.data;
    const crc = crc32(data);
    meta.push({ nameBytes, data, crc, offset });
    offset += 30 + nameBytes.length + data.byteLength;
    centralSize += 46 + nameBytes.length;
  }

  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let pos = 0;

  // Local File Headers + Data（单次分配目标缓冲区，避免为每个附件再复制一份 local buffer）
  for (const m of meta) {
    const size = m.data.byteLength;
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, 20, true);          // version needed: 2.0
    view.setUint16(pos + 6, 0x0800, true);      // UTF-8 filename flag
    view.setUint16(pos + 8, 0, true);           // method: Store (0)
    view.setUint16(pos + 10, 0, true);          // mod time
    view.setUint16(pos + 12, 0x5421, true);     // mod date
    view.setUint32(pos + 14, m.crc, true);
    view.setUint32(pos + 18, size, true);
    view.setUint32(pos + 22, size, true);
    view.setUint16(pos + 26, m.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);
    out.set(m.nameBytes, pos + 30);
    out.set(m.data, pos + 30 + m.nameBytes.length);
    pos += 30 + m.nameBytes.length + size;
  }

  // Central Directory Headers
  for (const m of meta) {
    const size = m.data.byteLength;
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, 20, true);          // version made by
    view.setUint16(pos + 6, 20, true);          // version needed
    view.setUint16(pos + 8, 0x0800, true);      // UTF-8 flag
    view.setUint16(pos + 10, 0, true);          // method: Store
    view.setUint16(pos + 12, 0, true);
    view.setUint16(pos + 14, 0x5421, true);
    view.setUint32(pos + 16, m.crc, true);
    view.setUint32(pos + 20, size, true);
    view.setUint32(pos + 24, size, true);
    view.setUint16(pos + 28, m.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true);
    view.setUint16(pos + 32, 0, true);
    view.setUint16(pos + 34, 0, true);
    view.setUint16(pos + 36, 0, true);
    view.setUint32(pos + 38, 0, true);
    view.setUint32(pos + 42, m.offset, true);
    out.set(m.nameBytes, pos + 46);
    pos += 46 + m.nameBytes.length;
  }

  // End of Central Directory
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, meta.length, true);
  view.setUint16(pos + 10, meta.length, true);
  view.setUint32(pos + 12, centralSize, true);
  view.setUint32(pos + 16, offset, true);
  view.setUint16(pos + 20, 0, true);

  return out;
}

// MARK: 2. Markdown → Word (.docx)

function xmlEsc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
}

interface RunStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  highlight?: boolean;
  sup?: boolean;
  sub?: boolean;
  small?: boolean;
  color?: string;
}

function makeRun(text: string, style: RunStyle = {}): string {
  const rpr: string[] = [];
  if (style.bold) rpr.push("<w:b/>");
  if (style.italic) rpr.push("<w:i/>");
  if (style.underline) rpr.push('<w:u w:val="single"/>');
  if (style.strike) rpr.push("<w:strike/>");
  if (style.code) rpr.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>');
  if (style.highlight) rpr.push('<w:highlight w:val="yellow"/>');
  if (style.sup) rpr.push('<w:vertAlign w:val="superscript"/>');
  if (style.sub) rpr.push('<w:vertAlign w:val="subscript"/>');
  if (style.small) rpr.push('<w:sz w:val="18"/><w:szCs w:val="18"/>');
  if (style.color) rpr.push(`<w:color w:val="${style.color}"/>`);
  const rprXml = rpr.length ? `<w:rPr>${rpr.join("")}</w:rPr>` : "";
  const lines = text.split("\n");
  if (lines.length === 1) return `<w:r>${rprXml}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
  return `<w:r>${rprXml}${lines.map((l, i) => `${i > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${xmlEsc(l)}</w:t>`).join("")}</w:r>`;
}

function findClosingInlineCode(text: string, from: number, tickLen: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let n = 1;
      while (i + n < text.length && text[i + n] === "`") n++;
      if (n === tickLen) return i;
      i += n;
      continue;
    }
    i++;
  }
  return -1;
}

function findClosingDelim(text: string, from: number, ch: string, len: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "\\") { i += 2; continue; }
    if (text[i] === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const end = findClosingInlineCode(text, i + ticks, ticks);
      if (end >= 0) { i = end + ticks; continue; }
      i += ticks;
      continue;
    }
    if (text[i] === ch) {
      let run = 1;
      while (i + run < text.length && text[i + run] === ch) run++;
      const before = i > 0 ? text[i - 1] : "";
      const after = i + run < text.length ? text[i + run] : "";
      const nonSpaceBefore = before !== "" && !/\s/.test(before);
      const wordOk = ch !== "_" || !/[A-Za-z0-9]/.test(after);
      if (nonSpaceBefore && wordOk && run >= len) {
        // 对于 **bold *inner***，末尾 *** 的后两个 * 闭合外层 **，第一个 * 留给内层 *inner*
        if (len === 2 && run >= 3) return i + run - 2;
        if (len === 1 && run === 1) return i;
        if (len === 2 && run === 2) return i;
        if (len === 3 && run >= 3) return i + run - 3;
      }
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function inlineRuns(text: string, base: RunStyle = {}, depth = 0): string {
  if (!text) return makeRun("", base);
  if (depth > 8) return makeRun(text, base);

  let out = "";
  let buf = "";
  const flush = () => {
    if (buf) { out += makeRun(buf, base); buf = ""; }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // 反斜杠转义
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~=|<>]/.test(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // 安全行内 HTML 标签（<br>、<!-- -->、<svg>、<img>、<span style>、<a>、<sup><sub><kbd><u><mark><del><ins><small> 等）
    if (ch === "<") {
      const slice = text.slice(i);
      const comment = /^<!--[\s\S]*?-->/.exec(slice);
      if (comment) {
        flush();
        i += comment[0].length;
        continue;
      }
      const br = /^<br\s*\/?>/i.exec(slice);
      if (br) {
        flush();
        out += "<w:r><w:br/></w:r>";
        i += br[0].length;
        continue;
      }
      const inlineSvg = /^<svg\b[\s\S]*?<\/svg>/i.exec(slice);
      if (inlineSvg) {
        const norm = normalizeSvgSource(inlineSvg[0]);
        if (norm) {
          flush();
          const label = extractSvgTitle(norm);
          out += makeRun(label ? `[SVG 图：${label}]` : "[SVG 图]", { ...base, italic: true, color: "6B7280" });
          i += inlineSvg[0].length;
          continue;
        }
      }
      const imgTag = /^<img\b[^>]*?\/?>/i.exec(slice);
      if (imgTag) {
        const img = parseSafeImgTag(imgTag[0]);
        if (img) {
          flush();
          out += makeRun(`[图片：${img.alt || baseName(img.src)}]`, { ...base, italic: true, color: "6B7280" });
          i += imgTag[0].length;
          continue;
        }
      }
      const span = /^<span\s+style\s*=\s*(["'])([^"'<>]*)\1\s*>([^<]*)<\/span>/i.exec(slice);
      if (span) {
        const st = safeStyle(span[2]);
        if (st !== null) {
          flush();
          const next: RunStyle = { ...base };
          const hex = /(?:^|;)color:#([0-9a-f]{6})(?:$|;)/i.exec(st);
          if (hex) next.color = hex[1].toUpperCase();
          if (/(?:^|;)font-weight:(?:bold|[6-9]00)(?:$|;)/i.test(st)) next.bold = true;
          if (/(?:^|;)font-style:italic(?:$|;)/i.test(st)) next.italic = true;
          if (span[3]) out += inlineRuns(span[3], next, depth + 1);
          i += span[0].length;
          continue;
        }
      }
      const anchor = /^<a\b([^>]*)>([\s\S]*?)<\/a\s*>/i.exec(slice);
      if (anchor) {
        const parsed = parseSafeAnchorOpen(`<a${anchor[1]}>`);
        if (parsed) {
          flush();
          out += inlineRuns(anchor[2], { ...base, color: "2563EB", underline: true }, depth + 1);
          i += anchor[0].length;
          continue;
        }
      }
      const sem = /^<([a-z][a-z0-9]*)\b[^>]*>([\s\S]*?)<\/\1\s*>/i.exec(slice);
      if (sem && SAFE_INLINE_TAGS.has(sem[1].toLowerCase())) {
        const tag = sem[1].toLowerCase();
        const next: RunStyle = { ...base };
        if (tag === "strong" || tag === "b") next.bold = true;
        else if (tag === "em" || tag === "i") next.italic = true;
        else if (tag === "u" || tag === "ins") next.underline = true;
        else if (tag === "del" || tag === "s") next.strike = true;
        else if (tag === "mark") next.highlight = true;
        else if (tag === "code" || tag === "kbd") next.code = true;
        else if (tag === "sup") next.sup = true;
        else if (tag === "sub") next.sub = true;
        else if (tag === "small") next.small = true;
        flush();
        out += inlineRuns(sem[2], next, depth + 1);
        i += sem[0].length;
        continue;
      }
    }

    // 行内代码
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const close = findClosingInlineCode(text, i + ticks, ticks);
      if (close > i + ticks) {
        flush();
        out += makeRun(text.slice(i + ticks, close), { ...base, code: true });
        i = close + ticks;
        continue;
      }
    }

    // 删除线 ~~text~~
    if (ch === "~" && text[i + 1] === "~" && text[i + 2] && !/\s/.test(text[i + 2])) {
      const close = findClosingDelim(text, i + 2, "~", 2);
      if (close > i + 2) {
        flush();
        out += inlineRuns(text.slice(i + 2, close), { ...base, strike: true }, depth + 1);
        i = close + 2;
        continue;
      }
    }

    // 高亮 ==text==
    if (ch === "=" && text[i + 1] === "=" && text[i + 2] && !/\s/.test(text[i + 2])) {
      const close = findClosingDelim(text, i + 2, "=", 2);
      if (close > i + 2) {
        flush();
        out += inlineRuns(text.slice(i + 2, close), { ...base, highlight: true }, depth + 1);
        i = close + 2;
        continue;
      }
    }

    // 粗斜体 / 粗体 / 斜体 (* 或 _)
    if (ch === "*" || ch === "_") {
      const prev = i > 0 ? text[i - 1] : "";
      if (ch === "_" && /[A-Za-z0-9]/.test(prev)) {
        buf += ch;
        i++;
        continue;
      }
      let run = 1;
      while (i + run < text.length && text[i + run] === ch) run++;
      if (run >= 3 && text[i + 3] && !/\s/.test(text[i + 3])) {
        const close3 = findClosingDelim(text, i + 3, ch, 3);
        if (close3 > i + 3) {
          flush();
          out += inlineRuns(text.slice(i + 3, close3), { ...base, bold: true, italic: true }, depth + 1);
          i = close3 + 3;
          continue;
        }
      }
      if (run >= 2 && text[i + 2] && !/\s/.test(text[i + 2])) {
        const close2 = findClosingDelim(text, i + 2, ch, 2);
        if (close2 > i + 2) {
          flush();
          out += inlineRuns(text.slice(i + 2, close2), { ...base, bold: true }, depth + 1);
          i = close2 + 2;
          continue;
        }
      }
      if (run === 1 && text[i + 1] && !/\s/.test(text[i + 1])) {
        const close1 = findClosingDelim(text, i + 1, ch, 1);
        if (close1 > i + 1) {
          flush();
          out += inlineRuns(text.slice(i + 1, close1), { ...base, italic: true }, depth + 1);
          i = close1 + 1;
          continue;
        }
      }
    }

    // 双链 [[...]] / ![[...]]
    if ((ch === "!" && text[i + 1] === "[" && text[i + 2] === "[") || (ch === "[" && text[i + 1] === "[")) {
      const m = /^(!?)\[\[([^\[\]\n]+?)\]\]/.exec(text.slice(i));
      if (m) {
        flush();
        const [raw, alias] = m[2].split("|", 2);
        const label = (alias && !/^\d+(?:x\d+)?$/i.test(alias.trim()) ? alias : raw).replace(/#\^?/g, " › ").trim();
        out += makeRun(label, { ...base, color: "2563EB" });
        i += m[0].length;
        continue;
      }
    }

    // 普通 Markdown 链接 [label](url)
    if (ch === "[") {
      const m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(text.slice(i));
      if (m) {
        flush();
        out += inlineRuns(m[1], { ...base, color: "2563EB" }, depth + 1);
        i += m[0].length;
        continue;
      }
    }

    buf += ch;
    i++;
  }

  flush();
  return out || makeRun("", base);
}

function makePara(runsXml: string, pPr = ""): string {
  return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${runsXml}</w:p>`;
}

function makeTableXml(mdLines: string[]): string {
  const tbl = parseTable(mdLines.join("\n"));
  const colCount = Math.max(tbl.aligns.length, 1);
  const colWidth = Math.floor(9000 / colCount);
  const borders =
    '<w:tblBorders>' +
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>' +
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>' +
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>' +
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>' +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>' +
    "</w:tblBorders>";
  const grid = `<w:tblGrid>${Array.from({ length: colCount }, () => `<w:gridCol w:w="${colWidth}"/>`).join("")}</w:tblGrid>`;
  const rowsXml = tbl.rows.map((row, rIdx) => {
    const isHead = rIdx === 0;
    const cellsXml = row.map((cell, cIdx) => {
      const align = tbl.aligns[cIdx];
      const jc = align === "center" ? '<w:jc w:val="center"/>' : align === "right" ? '<w:jc w:val="right"/>' : "";
      const shd = isHead ? '<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>' : "";
      const tcPr = `<w:tcPr><w:tcW w:w="${colWidth}" w:type="dxa"/>${shd}</w:tcPr>`;
      return `<w:tc>${tcPr}${makePara(inlineRuns(cell, isHead ? { bold: true } : {}), jc)}</w:tc>`;
    }).join("");
    return `<w:tr>${cellsXml}</w:tr>`;
  }).join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/>${borders}</w:tblPr>${grid}${rowsXml}</w:tbl>`;
}

function findClosingTagIndex(lines: string[], start: number, tag: string): number {
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
  const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    const opens = (lines[i].match(openRe) ?? []).length;
    const closes = (lines[i].match(closeRe) ?? []).length;
    depth += opens - closes;
    if (depth <= 0 && closes > 0) return i;
  }
  return -1;
}

function appendDocxBlocks(lines: string[], blocksXml: string[], defaultJc = "") {
  const jcXml = defaultJc ? `<w:jc w:val="${defaultJc}"/>` : "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    // 围栏代码块（严格匹配围栏字符与长度）
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      const fenceCh = fence[1][0];
      const fenceLen = fence[1].length;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
        if (close && close[1][0] === fenceCh && close[1].length >= fenceLen) break;
        codeLines.push(lines[i]);
        i++;
      }
      const pPr = '<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/><w:ind w:left="240" w:right="240"/><w:spacing w:before="80" w:after="120"/>';
      blocksXml.push(makePara(makeRun(codeLines.join("\n"), { code: true }), pPr));
      continue;
    }

    // HTML 注释 <!-- ... -->
    if (trimmed.startsWith("<!--")) {
      if (isHtmlCommentBlock(trimmed)) continue;
      let end = i + 1;
      while (end < lines.length && !lines[end].includes("-->")) end++;
      if (end < lines.length && isHtmlCommentBlock(lines.slice(i, end + 1).join("\n"))) {
        i = end;
        continue;
      }
    }

    // <hr> / <hr/>
    if (trimmed.startsWith("<") && isSafeHrTag(trimmed)) {
      blocksXml.push(makePara("", '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D1D5DB"/></w:pBdr>'));
      continue;
    }

    // <figure>…</figure>（包裹 <svg> 或 <img>）
    if (/^<figure\b/i.test(trimmed)) {
      const end = findClosingTagIndex(lines, i, "figure");
      if (end >= i) {
        const raw = lines.slice(i, end + 1).join("\n");
        const svgBlock = parseSvgBlock(raw);
        if (svgBlock) {
          const label = svgBlock.caption || svgBlock.title;
          blocksXml.push(makePara(makeRun(label ? `[SVG 图：${label}]` : "[SVG 图]", { italic: true, color: "6B7280" }), `${jcXml || '<w:jc w:val="center"/>'}<w:spacing w:before="60" w:after="120"/>`));
          i = end;
          continue;
        }
        const figImg = parseFigureImgBlock(raw);
        if (figImg) {
          const label = figImg.caption || figImg.img.alt || baseName(figImg.img.src);
          blocksXml.push(makePara(makeRun(`[图片：${label}]`, { italic: true, color: "6B7280" }), `${jcXml || '<w:jc w:val="center"/>'}<w:spacing w:before="60" w:after="120"/>`));
          i = end;
          continue;
        }
      }
    }

    // 独立 <svg>…</svg>
    if (/^(?:<\?xml[\s\S]*?\?>\s*)?<svg\b/i.test(trimmed)) {
      const end = findClosingTagIndex(lines, i, "svg");
      if (end >= i) {
        const raw = lines.slice(i, end + 1).join("\n");
        const svgBlock = parseSvgBlock(raw);
        if (svgBlock) {
          const label = svgBlock.title;
          blocksXml.push(makePara(makeRun(label ? `[SVG 图：${label}]` : "[SVG 图]", { italic: true, color: "6B7280" }), `${jcXml || '<w:jc w:val="center"/>'}<w:spacing w:before="60" w:after="120"/>`));
          i = end;
          continue;
        }
      }
    }

    // <details>…</details>
    if (/^<details\b/i.test(trimmed)) {
      const end = findClosingTagIndex(lines, i, "details");
      if (end >= i) {
        const raw = lines.slice(i, end + 1).join("\n");
        const det = parseDetailsBlock(raw);
        if (det) {
          if (det.summary) blocksXml.push(makePara(makeRun(`▸ ${det.summary}`, { bold: true }), `${jcXml}<w:spacing w:before="80" w:after="60"/>`));
          if (det.body) appendDocxBlocks(det.body.split("\n"), blocksXml, defaultJc);
          i = end;
          continue;
        }
      }
    }

    // <div align="…">…</div> 或 <p align="…">…</p>
    const alignHead = /^<(div|p)\b[^>]*>/i.exec(trimmed);
    if (alignHead && (/\balign\s*=/i.test(alignHead[0]) || /\btext-align\s*:/i.test(alignHead[0]))) {
      const tag = alignHead[1].toLowerCase();
      const end = findClosingTagIndex(lines, i, tag);
      if (end >= i) {
        const raw = lines.slice(i, end + 1).join("\n");
        const aligned = parseAlignBlock(raw);
        if (aligned) {
          appendDocxBlocks(aligned.body.split("\n"), blocksXml, aligned.align);
          i = end;
          continue;
        }
      }
    }

    // 标题
    const hm = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) {
      const level = Math.min(6, hm[1].length);
      blocksXml.push(makePara(inlineRuns(hm[2], { bold: true }), `<w:pStyle w:val="Heading${level}"/>${jcXml}`));
      continue;
    }

    // 分隔线
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocksXml.push(makePara("", '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D1D5DB"/></w:pBdr>'));
      continue;
    }

    // GFM 表格
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      const tblLines = [line];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) {
        i++;
        tblLines.push(lines[i]);
      }
      blocksXml.push(makeTableXml(tblLines));
      continue;
    }

    // 引用块
    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [line.replace(/^\s*>\s?/, "")];
      while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1])) {
        i++;
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
      }
      const pPr = `<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="9CA3AF"/></w:pBdr><w:ind w:left="360"/>${jcXml}<w:spacing w:before="60" w:after="100"/>`;
      blocksXml.push(makePara(inlineRuns(quoteLines.join("\n"), { color: "4B5563" }), pPr));
      continue;
    }

    // 列表 / 待办项
    const lm = /^([ \t]*)([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
    if (lm) {
      const indent = Math.floor(lm[1].replace(/\t/g, "  ").length / 2);
      const prefix = lm[3] !== undefined ? (lm[3].toLowerCase() === "x" ? "☑ " : "☐ ") : /^[-*+]$/.test(lm[2]) ? "• " : `${lm[2]} `;
      const left = 360 + indent * 360;
      blocksXml.push(makePara(makeRun(prefix) + inlineRuns(lm[4]), `<w:ind w:left="${left}" w:hanging="240"/>${jcXml}<w:spacing w:after="60"/>`));
      continue;
    }

    // 普通段落（合并连续非空普通行）
    const paraLines = [line];
    while (
      i + 1 < lines.length &&
      lines[i + 1].trim() !== "" &&
      !/^(?:#{1,6}\s|\s*(?:`{3,}|~{3,})|\s*>|\s*(?:[-*+]|\d+[.)])\s|\s*\|.*\|\s*$|\s*(?:---+|\*\*\*+|___+)\s*$|\s*<(?:figure|svg|details|hr|!--|(?:div|p)\b[^>]*\b(?:align|text-align)\b))/i.test(lines[i + 1])
    ) {
      i++;
      paraLines.push(lines[i]);
    }
    blocksXml.push(makePara(inlineRuns(paraLines.join("\n")), `${jcXml}<w:spacing w:after="120"/>`));
  }
}

export function markdownToDocx(md: string, title = ""): Uint8Array {
  const fm = splitFrontmatterBlock(md);
  const body = (fm ? md.slice(fm.end) : md).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = body.split("\n");
  const blocksXml: string[] = [];

  // 若正文开头没有 H1 且提供了文档标题，则补上标题
  const firstNonEmpty = lines.find((l) => l.trim() !== "") ?? "";
  if (title && !/^#\s+/.test(firstNonEmpty)) {
    blocksXml.push(makePara(makeRun(title, { bold: true }), '<w:pStyle w:val="Heading1"/>'));
  }

  appendDocxBlocks(lines, blocksXml);

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    "</Types>";

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>";

  const docRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    "</Relationships>";

  const headingStyle = (level: number, sz: number) =>
    `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr></w:style>`;

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="PingFang SC"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>' +
    headingStyle(1, 36) + headingStyle(2, 30) + headingStyle(3, 26) + headingStyle(4, 24) + headingStyle(5, 22) + headingStyle(6, 22) +
    "</w:styles>";

  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${blocksXml.join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body>` +
    "</w:document>";

  return buildZip([
    { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
    { name: "_rels/.rels", data: enc.encode(rootRels) },
    { name: "word/_rels/document.xml.rels", data: enc.encode(docRels) },
    { name: "word/styles.xml", data: enc.encode(stylesXml) },
    { name: "word/document.xml", data: enc.encode(documentXml) },
  ]);
}

// MARK: 3. Markdown + 附件打包 (.zip)

export interface ExportAttachment {
  /** 在 Markdown 中匹配到的原始路径或文件名 */
  originalTargets: string[];
  /** 放入 assets/ 的唯一文件名 */
  assetName: string;
  data: Uint8Array;
}

export interface ExportLinkRewrite {
  from: number;
  to: number;
  assetName: string;
  embed: boolean;
  alias?: string;
}

export function formatExportedAssetLink(assetName: string, embed: boolean, alias?: string): string {
  const encoded = `assets/${encodeURIComponent(assetName)}`;
  const cleanAlias = alias?.trim() ?? "";
  const label = cleanAlias && !/^\d+(?:x\d+)?$/i.test(cleanAlias) ? cleanAlias : assetName;
  return embed ? `![${cleanAlias}](${encoded})` : `[${label}](${encoded})`;
}

export function buildMarkdownZip(
  md: string,
  notePath: string,
  attachments: ExportAttachment[],
  rewrites?: ExportLinkRewrite[],
): Uint8Array {
  let rewritten = md;
  if (rewrites && rewrites.length) {
    // 按精确原文区间倒序改写：绝不误改代码块、注释、属性区，也不会发生同名附件互相覆盖
    const sorted = [...rewrites].sort((a, b) => b.from - a.from);
    for (const r of sorted) {
      rewritten = rewritten.slice(0, r.from) + formatExportedAssetLink(r.assetName, r.embed, r.alias) + rewritten.slice(r.to);
    }
  } else if (attachments.length) {
    // 直接调用 buildMarkdownZip 时同样仅改写有效 Markdown 引用区间，并优先精确目标匹配
    const exactMap = new Map<string, string>();
    const baseCounts = new Map<string, number>();
    const baseMap = new Map<string, string>();
    for (const att of attachments) {
      for (const t of att.originalTargets) exactMap.set(t.toLowerCase(), att.assetName);
      const b = baseName(att.originalTargets[0] ?? att.assetName).toLowerCase();
      baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
      baseMap.set(b, att.assetName);
    }
    const links = parseLinksWithPos(md, { maskFrontmatter: true }).filter((l) => l.raw.startsWith("[[") || l.raw.startsWith("![["));
    for (let i = links.length - 1; i >= 0; i--) {
      const l = links[i];
      const key = l.target.toLowerCase();
      const bKey = baseName(l.target).toLowerCase();
      const asset = exactMap.get(key) ?? (baseCounts.get(bKey) === 1 ? baseMap.get(bKey) : undefined);
      if (!asset) continue;
      rewritten = rewritten.slice(0, l.from) + formatExportedAssetLink(asset, l.embed, l.alias) + rewritten.slice(l.to);
    }
  }

  const mdName = `${baseName(notePath).replace(/\.md$/i, "") || "note"}.md`;
  const entries: ZipEntryInput[] = [{ name: mdName, data: enc.encode(rewritten) }];
  for (const att of attachments) {
    entries.push({ name: `assets/${att.assetName}`, data: att.data });
  }
  return buildZip(entries);
}
