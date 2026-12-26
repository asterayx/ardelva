// Markdown 导出：纯 TS 实现（零外部依赖，兼容 Cloudflare Workers 与 Node.js）
// 1. buildZip：标准 UTF-8 ZIP 打包（兼容 macOS/Windows/Word/readZip）
// 2. markdownToDocx：将 Markdown 转成合法 OOXML Word (.docx) 文档（标题、段落、行内样式、列表、引用、代码块、表格）
// 3. buildMarkdownZip：将 Markdown 笔记及其引用的附件打包成可移植 .zip（附件放入 assets/ 并改写为标准相对链接）
import { splitFrontmatterBlock } from "./properties";
import { parseTable } from "./table";
import { baseName } from "./paths";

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

export function buildZip(entries: ZipEntryInput[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name.replace(/^\/+/, ""));
    const data = entry.data;
    const crc = crc32(data);
    const size = data.byteLength;

    // Local File Header (30 bytes + name + data)
    const local = new Uint8Array(30 + nameBytes.length + size);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);          // version needed: 2.0
    lv.setUint16(6, 0x0800, true);      // UTF-8 filename flag
    lv.setUint16(8, 0, true);           // method: Store (0)
    lv.setUint16(10, 0, true);          // mod time
    lv.setUint16(12, 0x5421, true);     // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    // Central Directory Header (46 bytes + name)
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);          // version made by
    cv.setUint16(6, 20, true);          // version needed
    cv.setUint16(8, 0x0800, true);      // UTF-8 flag
    cv.setUint16(10, 0, true);          // method: Store
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.byteLength;
  }

  const centralSize = centrals.reduce((s, c) => s + c.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const total = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const l of locals) { out.set(l, pos); pos += l.byteLength; }
  for (const c of centrals) { out.set(c, pos); pos += c.byteLength; }
  out.set(eocd, pos);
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
  strike?: boolean;
  code?: boolean;
  highlight?: boolean;
  color?: string;
}

function makeRun(text: string, style: RunStyle = {}): string {
  const rpr: string[] = [];
  if (style.bold) rpr.push("<w:b/>");
  if (style.italic) rpr.push("<w:i/>");
  if (style.strike) rpr.push("<w:strike/>");
  if (style.code) rpr.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>');
  if (style.highlight) rpr.push('<w:highlight w:val="yellow"/>');
  if (style.color) rpr.push(`<w:color w:val="${style.color}"/>`);
  const rprXml = rpr.length ? `<w:rPr>${rpr.join("")}</w:rPr>` : "";
  const lines = text.split("\n");
  if (lines.length === 1) return `<w:r>${rprXml}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
  return `<w:r>${rprXml}${lines.map((l, i) => `${i > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${xmlEsc(l)}</w:t>`).join("")}</w:r>`;
}

function inlineRuns(text: string, base: RunStyle = {}): string {
  const re = /(`[^`]+`)|(\*\*|__)(.+?)\2|(~~)(.+?)~~|(==)(.+?)==|(?<![*\w])([*_])([^*_]+?)\8(?![*\w])|(!?)\[\[([^\[\]]+?)\]\]|\[([^\]]+)\]\(([^)\s]+)\)|<br\s*\/?>/g;
  let out = "";
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) out += makeRun(text.slice(last, idx), base);
    last = idx + m[0].length;
    if (m[1]) out += makeRun(m[1].slice(1, -1), { ...base, code: true });
    else if (m[2]) out += inlineRuns(m[3], { ...base, bold: true });
    else if (m[4]) out += inlineRuns(m[5], { ...base, strike: true });
    else if (m[6]) out += inlineRuns(m[7], { ...base, highlight: true });
    else if (m[8]) out += inlineRuns(m[9], { ...base, italic: true });
    else if (m[11] !== undefined) {
      const [raw, alias] = m[11].split("|", 2);
      const label = (alias && !/^\d+(?:x\d+)?$/i.test(alias.trim()) ? alias : raw).replace(/#\^?/g, " › ").trim();
      out += makeRun(label, { ...base, color: "2563EB" });
    } else if (m[12] !== undefined) {
      out += makeRun(m[12], { ...base, color: "2563EB" });
    } else {
      out += "<w:r><w:br/></w:r>";
    }
  }
  if (last < text.length) out += makeRun(text.slice(last), base);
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

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    // 围栏代码块
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) {
        codeLines.push(lines[i]);
        i++;
      }
      const pPr = '<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/><w:ind w:left="240" w:right="240"/><w:spacing w:before="80" w:after="120"/>';
      blocksXml.push(makePara(makeRun(codeLines.join("\n"), { code: true }), pPr));
      continue;
    }

    // 标题
    const hm = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) {
      const level = Math.min(6, hm[1].length);
      blocksXml.push(makePara(inlineRuns(hm[2], { bold: true }), `<w:pStyle w:val="Heading${level}"/>`));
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
      const pPr = '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="9CA3AF"/></w:pBdr><w:ind w:left="360"/><w:spacing w:before="60" w:after="100"/>';
      blocksXml.push(makePara(inlineRuns(quoteLines.join("\n"), { color: "4B5563" }), pPr));
      continue;
    }

    // 列表 / 待办项
    const lm = /^([ \t]*)([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
    if (lm) {
      const indent = Math.floor(lm[1].replace(/\t/g, "  ").length / 2);
      const prefix = lm[3] !== undefined ? (lm[3].toLowerCase() === "x" ? "☑ " : "☐ ") : /^[-*+]$/.test(lm[2]) ? "• " : `${lm[2]} `;
      const left = 360 + indent * 360;
      blocksXml.push(makePara(makeRun(prefix) + inlineRuns(lm[4]), `<w:ind w:left="${left}" w:hanging="240"/><w:spacing w:after="60"/>`));
      continue;
    }

    // 普通段落（合并连续非空普通行）
    const paraLines = [line];
    while (
      i + 1 < lines.length &&
      lines[i + 1].trim() !== "" &&
      !/^(?:#{1,6}\s|\s*(?:`{3,}|~{3,})|\s*>|\s*(?:[-*+]|\d+[.)])\s|\s*\|.*\|\s*$|\s*(?:---+|\*\*\*+|___+)\s*$)/.test(lines[i + 1])
    ) {
      i++;
      paraLines.push(lines[i]);
    }
    blocksXml.push(makePara(inlineRuns(paraLines.join("\n")), '<w:spacing w:after="120"/>'));
  }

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

export function buildMarkdownZip(md: string, notePath: string, attachments: ExportAttachment[]): Uint8Array {
  const byTarget = new Map<string, string>();
  for (const att of attachments) {
    for (const t of att.originalTargets) byTarget.set(t.toLowerCase(), att.assetName);
  }
  const rewritten = attachments.length
    ? md.replace(/(!?)\[\[([^\[\]\n]+?)\]\]/g, (all, bang: string, inner: string) => {
        const pipe = inner.indexOf("|");
        const raw = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
        const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() : "";
        const target = raw.split("#")[0].trim();
        const asset = byTarget.get(target.toLowerCase()) ?? byTarget.get(baseName(target).toLowerCase());
        if (!asset) return all;
        const encoded = `assets/${encodeURIComponent(asset)}`;
        const label = alias && !/^\d+(?:x\d+)?$/i.test(alias) ? alias : asset;
        return bang ? `![${alias}](${encoded})` : `[${label}](${encoded})`;
      })
    : md;

  const mdName = `${baseName(notePath).replace(/\.md$/i, "") || "note"}.md`;
  const entries: ZipEntryInput[] = [{ name: mdName, data: enc.encode(rewritten) }];
  for (const att of attachments) {
    entries.push({ name: `assets/${att.assetName}`, data: att.data });
  }
  return buildZip(entries);
}
