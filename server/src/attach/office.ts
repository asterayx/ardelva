// docx / xlsx / pptx → Markdown，并取出内嵌图片。逻辑与 iOS 的 OfficeExtractor 一致
// （按 presentation.xml 的顺序排幻灯片、Excel 日期样式、演讲者备注、图片占位）。
// 用一个很小的流式 XML 扫描器，不依赖 DOMParser（Worker 里没有）。
import { readZip, type ZipReader } from "./zip";

export interface OfficeOutput {
  markdown: string;
  images: { name: string; path: string }[];
  summary: string;
}

const MAX_ROWS_PER_SHEET = 2000;

export async function officeToMarkdown(data: Uint8Array, ext: string): Promise<{ out: OfficeOutput; zip: ZipReader }> {
  const zip = readZip(data);
  switch (ext) {
    case "docx": return { out: await docx(zip), zip };
    case "xlsx": return { out: await xlsx(zip), zip };
    case "pptx": return { out: await pptx(zip), zip };
    default: throw new Error(`不支持的 Office 格式：${ext}`);
  }
}

// MARK: - XML 扫描

type Attrs = Record<string, string>;
interface Handlers { start?(name: string, attrs: Attrs): void; end?(name: string): void; text?(s: string): void }

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return m; }
    }
    return ENTITIES[e] ?? m;
  });
}

/// SAX 风格遍历：开始标签、结束标签、文本。自闭合标签会依次触发 start 和 end
export function walkXML(xml: string, h: Handlers) {
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<(\/?)([^\s>\/]+)((?:\s+[^\s=>\/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[1] !== undefined) { h.text?.(m[1]); continue; }
    if (m[6] !== undefined) { h.text?.(decodeEntities(m[6])); continue; }
    const name = m[3];
    if (!name) continue;
    if (m[2] === "/") { h.end?.(name); continue; }
    const attrs: Attrs = {};
    if (m[4]) {
      const ar = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let a: RegExpExecArray | null;
      while ((a = ar.exec(m[4]))) attrs[a[1]] = decodeEntities(a[2] ?? a[3] ?? "");
    }
    h.start?.(name, attrs);
    if (m[5] === "/") h.end?.(name);
  }
}

// MARK: - Word

async function docx(zip: ZipReader): Promise<OfficeOutput> {
  const xml = await zip.text("word/document.xml");
  if (!xml) throw new Error("不是有效的 Word 文档");
  const out: string[] = [];
  let para = "", style = "", isList = false, inText = false;
  let tableDepth = 0;
  let rows: string[][] = [], row: string[] = [], cell = "";
  let paraCount = 0, tableCount = 0;

  walkXML(xml, {
    start(name, attrs) {
      switch (name) {
        case "w:p": para = ""; style = ""; isList = false; break;
        case "w:pStyle": style = attrs["w:val"] ?? ""; break;
        case "w:numPr": isList = true; break;
        case "w:t": inText = true; break;
        case "w:tab": para += "\t"; break;
        case "w:br": case "w:cr": para += "\n"; break;
        case "w:tbl": tableDepth += 1; if (tableDepth === 1) rows = []; break;
        case "w:tr": if (tableDepth === 1) row = []; break;
        case "w:tc": if (tableDepth === 1) cell = ""; break;
      }
    },
    end(name) {
      switch (name) {
        case "w:t": inText = false; break;
        case "w:p": {
          const t = para.trim();
          if (!t) break;
          if (tableDepth > 0) cell += (cell ? " " : "") + t;
          else { paraCount += 1; out.push(headingPrefix(style, isList) + t); }
          break;
        }
        case "w:tc": if (tableDepth === 1) row.push(cell); break;
        case "w:tr": if (tableDepth === 1) rows.push(row); break;
        case "w:tbl":
          if (tableDepth === 1) { tableCount += 1; out.push(markdownTable(rows)); }
          tableDepth -= 1;
          break;
      }
    },
    text(s) { if (inText) para += s; },
  });

  const images = mediaFiles(zip, "word/media/");
  return {
    markdown: out.filter(Boolean).join("\n\n"),
    images,
    summary: `Word · ${paraCount} 段 · ${tableCount} 个表格 · ${images.length} 张图片`,
  };
}

/// Word 样式 → Markdown 标题。英文模板是 Heading1，中文模板常是 "1"、"2"
function headingPrefix(style: string, isList: boolean): string {
  const s = style.toLowerCase();
  if (s === "title") return "# ";
  const digits = s.startsWith("heading") ? s.slice(7) : s;
  const n = /^\d+$/.test(digits) ? Number(digits) : NaN;
  if (n >= 1 && n <= 6) return "#".repeat(Math.min(n + 1, 6)) + " ";
  return isList ? "- " : "";
}

// MARK: - PowerPoint

async function pptx(zip: ZipReader): Promise<OfficeOutput> {
  const slides = await slideOrder(zip);
  if (!slides.length) throw new Error("不是有效的 PowerPoint 文档");
  const out: string[] = [];
  const images: { name: string; path: string }[] = [];

  for (const [i, path] of slides.entries()) {
    const xml = await zip.text(path);
    if (xml == null) continue;
    let section = `## 第 ${i + 1} 页\n` + paragraphs(xml, "a:p", "a:t", "a:br").join("\n");
    const dir = path.slice(0, path.lastIndexOf("/"));
    const relsPath = `${dir}/_rels/${path.slice(path.lastIndexOf("/") + 1)}.rels`;
    let imageIndex = 0;
    for (const rel of await relationships(zip, relsPath)) {
      const target = resolve(dir, rel.target);
      if (rel.type.endsWith("/notesSlide")) {
        const notesXML = await zip.text(target);
        if (notesXML == null) continue;
        const notes = paragraphs(notesXML, "a:p", "a:t", "a:br").filter((t) => !/^\d+$/.test(t)); // 去掉页码占位
        if (notes.length) section += "\n> 备注：" + notes.join(" ");
      } else if (rel.type.endsWith("/image") && zip.has(target)) {
        imageIndex += 1;
        const name = `第${i + 1}页-图${imageIndex}`;
        images.push({ name, path: target });
        section += `\n[图片：${name}]`;
      }
    }
    out.push(section);
  }
  return { markdown: out.join("\n\n"), images, summary: `PPT · ${slides.length} 页 · ${images.length} 张图片` };
}

/// 按 presentation.xml 中的实际顺序排列幻灯片（文件名编号不代表播放顺序）
async function slideOrder(zip: ZipReader): Promise<string[]> {
  const byID = new Map<string, string>();
  for (const r of await relationships(zip, "ppt/_rels/presentation.xml.rels")) byID.set(r.id, resolve("ppt", r.target));
  const ordered: string[] = [];
  const pres = await zip.text("ppt/presentation.xml");
  if (pres) {
    walkXML(pres, {
      start(name, attrs) {
        const p = name === "p:sldId" && attrs["r:id"] ? byID.get(attrs["r:id"]) : undefined;
        if (p) ordered.push(p);
      },
    });
  }
  if (ordered.length) return ordered;
  return zip.names()
    .filter((n) => n.startsWith("ppt/slides/slide") && n.endsWith(".xml"))
    .sort((a, b) => numberIn(a) - numberIn(b));
}

// MARK: - Excel

async function xlsx(zip: ZipReader): Promise<OfficeOutput> {
  const workbook = await zip.text("xl/workbook.xml");
  if (!workbook) throw new Error("不是有效的 Excel 文档");
  const shared = await sharedStrings(zip);
  const dateStyles = await dateStyleIndexes(zip);

  const sheets: { name: string; rid: string; hidden: boolean }[] = [];
  walkXML(workbook, {
    start(name, attrs) {
      if (name === "sheet" && attrs["r:id"]) sheets.push({ name: attrs.name ?? "Sheet", rid: attrs["r:id"], hidden: attrs.state === "hidden" });
    },
  });
  const targets = new Map<string, string>();
  for (const r of await relationships(zip, "xl/_rels/workbook.xml.rels")) targets.set(r.id, resolve("xl", r.target));

  const out: string[] = [];
  for (const sheet of sheets) {
    const path = targets.get(sheet.rid);
    const xml = path ? await zip.text(path) : null;
    if (xml == null) continue;
    const rows = sheetRows(xml, shared, dateStyles);
    const shown = rows.slice(0, MAX_ROWS_PER_SHEET);
    const cols = Math.max(0, ...shown.map((r) => r.length));
    let header = `## 工作表：${sheet.name}（${rows.length} 行 × ${cols} 列`;
    if (sheet.hidden) header += "，隐藏";
    if (rows.length > shown.length) header += `，只显示前 ${shown.length} 行`;
    header += "）";
    out.push(header + "\n" + (shown.length ? markdownTable(shown) : "（空）"));
  }
  return { markdown: out.join("\n\n"), images: mediaFiles(zip, "xl/media/"), summary: `Excel · ${sheets.length} 个工作表` };
}

/// Excel 的每个工作表读成二维文字（导入表格用；日期格式的单元格已转成日期文字）
export async function xlsxSheets(data: Uint8Array): Promise<{ name: string; hidden: boolean; rows: string[][] }[]> {
  const zip = readZip(data);
  const workbook = await zip.text("xl/workbook.xml");
  if (!workbook) throw new Error("不是有效的 Excel 文档");
  const shared = await sharedStrings(zip);
  const dateStyles = await dateStyleIndexes(zip);
  const sheets: { name: string; rid: string; hidden: boolean }[] = [];
  walkXML(workbook, {
    start(name, attrs) {
      if (name === "sheet" && attrs["r:id"]) sheets.push({ name: attrs.name ?? "Sheet", rid: attrs["r:id"], hidden: attrs.state === "hidden" });
    },
  });
  const targets = new Map<string, string>();
  for (const r of await relationships(zip, "xl/_rels/workbook.xml.rels")) targets.set(r.id, resolve("xl", r.target));
  const out: { name: string; hidden: boolean; rows: string[][] }[] = [];
  for (const sheet of sheets) {
    const path = targets.get(sheet.rid);
    const xml = path ? await zip.text(path) : null;
    if (xml != null) out.push({ name: sheet.name, hidden: sheet.hidden, rows: sheetRows(xml, shared, dateStyles) });
  }
  return out;
}

async function sharedStrings(zip: ZipReader): Promise<string[]> {
  const xml = await zip.text("xl/sharedStrings.xml");
  if (!xml) return [];
  const result: string[] = [];
  let cur = "", inT = false, inPhonetic = false;
  walkXML(xml, {
    start(name) {
      if (name === "si") cur = "";
      else if (name === "t") inT = true;
      else if (name === "rPh") inPhonetic = true;
    },
    end(name) {
      if (name === "t") inT = false;
      else if (name === "rPh") inPhonetic = false;
      else if (name === "si") result.push(cur);
    },
    text(s) { if (inT && !inPhonetic) cur += s; },
  });
  return result;
}

/// 找出哪些单元格样式是日期格式（Excel 里日期存成数字，只能靠样式判断）
async function dateStyleIndexes(zip: ZipReader): Promise<Set<number>> {
  const xml = await zip.text("xl/styles.xml");
  if (!xml) return new Set();
  const customDate = new Set<number>();
  const xfFormats: number[] = [];
  let inCellXfs = false;
  walkXML(xml, {
    start(name, attrs) {
      if (name === "numFmt") {
        const id = Number(attrs.numFmtId);
        if (Number.isInteger(id) && attrs.formatCode && isDateFormat(attrs.formatCode)) customDate.add(id);
      } else if (name === "cellXfs") inCellXfs = true;
      else if (name === "xf" && inCellXfs) xfFormats.push(Number(attrs.numFmtId) || 0);
    },
    end(name) { if (name === "cellXfs") inCellXfs = false; },
  });
  const builtin = (n: number) => (n >= 14 && n <= 22) || (n >= 27 && n <= 36) || (n >= 45 && n <= 47) || (n >= 50 && n <= 58);
  const result = new Set<number>();
  xfFormats.forEach((fmt, i) => { if (builtin(fmt) || customDate.has(fmt)) result.add(i); });
  return result;
}

function isDateFormat(code: string): boolean {
  const f = code.toLowerCase().replace(/\[[^\]]*\]/g, "").replace(/"[^"]*"/g, "");
  return /[yd年月日]/.test(f);
}

function sheetRows(xml: string, shared: string[], dateStyles: Set<number>): string[][] {
  const rows: string[][] = [];
  let cells = new Map<number, string>();
  let ref = "", type = "", style = 0, value = "";
  let inValue = false, nextCol = 1;
  walkXML(xml, {
    start(name, attrs) {
      switch (name) {
        case "row": cells = new Map(); nextCol = 1; break;
        case "c": ref = attrs.r ?? ""; type = attrs.t ?? ""; style = Number(attrs.s) || 0; value = ""; break;
        case "v": case "t": inValue = true; break;
      }
    },
    end(name) {
      switch (name) {
        case "v": case "t": inValue = false; break;
        case "c": {
          const col = columnIndex(ref) ?? nextCol;
          nextCol = col + 1;
          const text = cellText(value, type, dateStyles.has(style), shared);
          if (text) cells.set(col, text);
          break;
        }
        case "row": {
          const maxCol = Math.max(0, ...cells.keys());
          rows.push(maxCol ? Array.from({ length: maxCol }, (_, i) => cells.get(i + 1) ?? "") : []);
          break;
        }
      }
    },
    text(s) { if (inValue) value += s; },
  });
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  return rows;
}

function cellText(v: string, type: string, isDate: boolean, shared: string[]): string {
  switch (type) {
    case "s": {
      const i = Number(v);
      return Number.isInteger(i) && i >= 0 && i < shared.length ? shared[i] : v;
    }
    case "b": return v === "1" ? "TRUE" : "FALSE";
    case "inlineStr": case "str": case "e": return v;
    default: {
      if (v.trim() === "") return v;
      const n = Number(v);
      if (!Number.isFinite(n)) return v;
      if (isDate) return excelDate(n);
      if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
      return String(Number(n.toPrecision(10)));
    }
  }
}

function excelDate(serial: number): string {
  const d = new Date(Math.round((serial - 25569) * 86400) * 1000);
  const iso = d.toISOString();
  return Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

/// "AB12" → 28
function columnIndex(ref: string): number | null {
  let n = 0;
  for (const ch of ref.toUpperCase()) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n > 0 ? n : null;
}

// MARK: - 通用

interface Relationship { id: string; type: string; target: string }

async function relationships(zip: ZipReader, path: string): Promise<Relationship[]> {
  const xml = await zip.text(path);
  if (!xml) return [];
  const result: Relationship[] = [];
  walkXML(xml, {
    start(name, a) {
      if (name === "Relationship" && a.Id && a.Target && a.TargetMode !== "External") result.push({ id: a.Id, type: a.Type ?? "", target: a.Target });
    },
  });
  return result;
}

/// 把关系文件里的相对路径解析成包内路径："ppt/slides" + "../media/a.png" → "ppt/media/a.png"
function resolve(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").filter(Boolean);
  for (const comp of target.split("/")) {
    if (comp === "..") parts.pop();
    else if (comp && comp !== ".") parts.push(comp);
  }
  return parts.join("/");
}

function paragraphs(xml: string, tag: string, textTag: string, breakTag: string): string[] {
  const lines: string[] = [];
  let para = "", inText = false;
  walkXML(xml, {
    start(name) {
      if (name === tag) para = "";
      else if (name === textTag) inText = true;
      else if (name === breakTag) para += "\n";
    },
    end(name) {
      if (name === textTag) inText = false;
      else if (name === tag) { const t = para.trim(); if (t) lines.push(t); }
    },
    text(s) { if (inText) para += s; },
  });
  return lines;
}

function mediaFiles(zip: ZipReader, prefix: string): { name: string; path: string }[] {
  return zip.names()
    .filter((n) => n.startsWith(prefix) && !n.endsWith("/"))
    .sort((a, b) => numberIn(a) - numberIn(b))
    .map((path) => ({ name: path.slice(path.lastIndexOf("/") + 1), path }));
}

function numberIn(s: string): number {
  const m = s.match(/\d+/g);
  return m ? Number(m[m.length - 1]) : 0;
}

export function markdownTable(rows: string[][]): string {
  const cols = Math.max(0, ...rows.map((r) => r.length));
  if (!cols || !rows.length) return "";
  const clean = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
  const line = (r: string[]) => "| " + Array.from({ length: cols }, (_, i) => clean(r[i] ?? "")).join(" | ") + " |";
  return [line(rows[0]), "| " + Array(cols).fill("---").join(" | ") + " |", ...rows.slice(1).map(line)].join("\n");
}
