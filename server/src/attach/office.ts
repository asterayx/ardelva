// docx / xlsx / pptx → Markdown，并取出内嵌图片。逻辑与 iOS 的 OfficeExtractor 一致
// （按 presentation.xml 的顺序排幻灯片、Excel 日期样式、演讲者备注、图片占位）。
// 用一个很小的流式 XML 扫描器，不依赖 DOMParser（Worker 里没有）。
import type { CaptureDocument, DocumentSheet } from "./document";
import { readZip, type ZipReader } from "./zip";

export interface OfficeOutput {
  markdown: string;
  images: { name: string; path: string }[];
  summary: string;
}

const MAX_ROWS_PER_SHEET = 2000;

export async function officeToMarkdown(data: Uint8Array, ext: string, opts: OfficeOptions = {}): Promise<{ out: OfficeOutput; zip: ZipReader }> {
  const zip = readZip(data);
  switch (ext) {
    case "docx": return { out: await docx(zip, opts), zip };
    case "xlsx": return { out: await xlsx(zip, opts.capture), zip };
    case "pptx": return { out: await pptx(zip, opts.capture), zip };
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

export interface OfficeOptions {
  capture?: CaptureDocument;
  /// Word 里的图片：返回在图片位置插入的文字（导入成笔记时是 ![[附件]] 的占位）；不给时图片不进正文
  image?: (path: string) => string;
}

interface Run { text: string; b: boolean; i: boolean; link: string | null }

/// 相邻同样格式的片段合并后加上 Markdown 标记
function renderRuns(runs: Run[]): string {
  const merged: Run[] = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && last.b === r.b && last.i === r.i && last.link === r.link) last.text += r.text;
    else merged.push({ ...r });
  }
  return merged.map((r) => {
    let t = r.text;
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(t)!;
    if ((r.b || r.i) && m[2] && !m[2].includes("\n")) {
      const mark = r.b && r.i ? "***" : r.b ? "**" : "*";
      t = `${m[1]}${mark}${m[2]}${mark}${m[3]}`;
    }
    if (r.link && t.trim()) t = `[${t.trim()}](${r.link.replace(/[()\s]/g, (c) => encodeURIComponent(c))})`;
    return t;
  }).join("");
}

async function docx(zip: ZipReader, opts: OfficeOptions = {}): Promise<OfficeOutput> {
  const xml = await zip.text("word/document.xml");
  if (!xml) throw new Error("不是有效的 Word 文档");
  // 关系：图片（包内路径）和超链接（外部地址）
  const rels = new Map<string, { target: string; external: boolean }>();
  const relXML = await zip.text("word/_rels/document.xml.rels");
  if (relXML) walkXML(relXML, {
    start(name, a) {
      if (name === "Relationship" && a.Id && a.Target) {
        const external = a.TargetMode === "External";
        rels.set(a.Id, { target: external ? a.Target : resolve("word", a.Target), external });
      }
    },
  });
  const out: string[] = [];
  let runs: Run[] = [], style = "", isList = false, level = 0, inText = false;
  let inRPr = false, b = false, i = false, link: string | null = null;
  let tableDepth = 0;
  let rows: string[][] = [], row: string[] = [], cell = "";
  let paraCount = 0, tableCount = 0;
  const on = (a: Record<string, string>) => !/^(0|false|off|none)$/i.test(a["w:val"] ?? "");
  const push = (text: string) => runs.push({ text, b, i, link });

  walkXML(xml, {
    start(name, attrs) {
      switch (name) {
        case "w:p": runs = []; style = ""; isList = false; level = 0; break;
        case "w:pStyle": style = attrs["w:val"] ?? ""; break;
        case "w:numPr": isList = true; break;
        case "w:ilvl": level = Math.min(8, Number(attrs["w:val"]) || 0); break;
        case "w:r": b = false; i = false; break;
        case "w:rPr": inRPr = true; break;
        case "w:b": if (inRPr) b = on(attrs); break;
        case "w:i": if (inRPr) i = on(attrs); break;
        case "w:hyperlink": {
          const r = attrs["r:id"] ? rels.get(attrs["r:id"]) : undefined;
          link = r?.external && /^(https?|mailto):/i.test(r.target) ? r.target : null;
          break;
        }
        case "w:t": inText = true; break;
        case "w:tab": push("\t"); break;
        case "w:br": case "w:cr": push("\n"); break;
        case "a:blip": case "v:imagedata": {
          const id = attrs["r:embed"] ?? attrs["r:id"];
          const r = id ? rels.get(id) : undefined;
          if (r && !r.external && opts.image) runs.push({ text: opts.image(r.target), b: false, i: false, link: null });
          break;
        }
        case "w:tbl": tableDepth += 1; if (tableDepth === 1) rows = []; break;
        case "w:tr": if (tableDepth === 1) row = []; break;
        case "w:tc": if (tableDepth === 1) cell = ""; break;
      }
    },
    end(name) {
      switch (name) {
        case "w:t": inText = false; break;
        case "w:rPr": inRPr = false; break;
        case "w:hyperlink": link = null; break;
        case "w:p": {
          const prefix = headingPrefix(style, isList);
          // 整段加粗的标题、表格格子不再加 **（标题和表头本来就是粗体）
          const plain = tableDepth > 0 || prefix.startsWith("#");
          const t = renderRuns(plain ? runs.map((r) => ({ ...r, b: false })) : runs).trim();
          if (!t) break;
          if (tableDepth > 0) cell += (cell ? " " : "") + t;
          else {
            paraCount += 1;
            out.push((prefix === "- " ? "  ".repeat(level) : "") + prefix + t);
          }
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
    text(s) { if (inText) push(s); },
  });

  opts.capture?.({ kind: "docx", parts: out });
  // 连续的列表项之间不空行
  const blocks: string[] = [];
  for (const line of out.filter(Boolean)) {
    const prev = blocks[blocks.length - 1];
    if (prev !== undefined && /^\s*- /.test(line) && /(^|\n)\s*- [^\n]*$/.test(prev)) blocks[blocks.length - 1] = `${prev}\n${line}`;
    else blocks.push(line);
  }
  const images = mediaFiles(zip, "word/media/");
  return {
    markdown: blocks.join("\n\n"),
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

async function pptx(zip: ZipReader, capture?: CaptureDocument): Promise<OfficeOutput> {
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
  capture?.({ kind: "pptx", parts: out });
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

async function xlsx(zip: ZipReader, capture?: CaptureDocument): Promise<OfficeOutput> {
  const workbook = await zip.text("xl/workbook.xml");
  if (!workbook) throw new Error("不是有效的 Excel 文档");
  const shared = await sharedStrings(zip);
  const dateStyles = await dateStyleIndexes(zip);

  const sheets: { name: string; rid: string; hidden: boolean }[] = [];
  walkXML(workbook, {
    start(name, attrs) {
      if (name === "sheet" && attrs["r:id"]) sheets.push({ name: attrs.name ?? "Sheet", rid: attrs["r:id"], hidden: attrs.state === "hidden" || attrs.state === "veryHidden" });
    },
  });
  const targets = new Map<string, string>();
  for (const r of await relationships(zip, "xl/_rels/workbook.xml.rels")) targets.set(r.id, resolve("xl", r.target));

  const out: string[] = [];
  const full: DocumentSheet[] = [];
  for (const sheet of sheets) {
    const path = targets.get(sheet.rid);
    const xml = path ? await zip.text(path) : null;
    if (xml == null) continue;
    const numbers: number[] = [];
    const rows = sheetRows(xml, shared, dateStyles, numbers);
    if (capture) full.push({ name: sheet.name, hidden: sheet.hidden, rows, numbers });
    const shown = rows.slice(0, MAX_ROWS_PER_SHEET);
    const cols = Math.max(0, ...shown.map((r) => r.length));
    let header = `## 工作表：${sheet.name}（${rows.length} 行 × ${cols} 列`;
    if (sheet.hidden) header += "，隐藏";
    if (rows.length > shown.length) header += `，只显示前 ${shown.length} 行`;
    header += "）";
    out.push(header + "\n" + (shown.length ? markdownTable(shown) : "（空）"));
  }
  capture?.({ kind: "xlsx", sheets: full });
  return { markdown: out.join("\n\n"), images: mediaFiles(zip, "xl/media/"), summary: `Excel · ${sheets.length} 个工作表` };
}

/// Excel 的每个工作表读成二维文字（导入表格用；日期格式的单元格已转成日期文字）
type ExcelCellStyle = {paint:import("../tables/paint").Paint;format?:import("../tables/types").NumberFormat};
export interface WorkbookSheet {
  // Physical Excel row numbers and zero-based worksheet column indices.
  merges?:import("../tables/merges").Rectangle[];
  appearance?: {widths:number[];cells:Map<string[],Map<number,ExcelCellStyle>>};
  lists?: {sqref:string;formula:string}[];
  left?: number; // original zero-based column of the first imported field
  relations?: {col:number; target:string; single:boolean; inverse:number}[];
  name: string;
  hidden: boolean;
  rows: string[][];
  numbers: number[];
  formulas: { row: number; col: number; text: string; rowOffset?: number }[];
}

export async function xlsxSheets(data: Uint8Array,parseStyles?:(xml:string)=>ExcelCellStyle[]): Promise<WorkbookSheet[]> {
  const zip = readZip(data);
  const workbook = await zip.text("xl/workbook.xml");
  if (!workbook) throw new Error("不是有效的 Excel 文档");
  const styles=parseStyles?.(await zip.text("xl/styles.xml")??"");
  const shared = await sharedStrings(zip);
  const dateStyles = await dateStyleIndexes(zip);
  const sheets: { name: string; rid: string; hidden: boolean }[] = [];
  walkXML(workbook, {
    start(name, attrs) {
      if (name === "sheet" && attrs["r:id"]) sheets.push({ name: attrs.name ?? "Sheet", rid: attrs["r:id"], hidden: attrs.state === "hidden" || attrs.state === "veryHidden" });
    },
  });
  const targets = new Map<string, string>();
  for (const r of await relationships(zip, "xl/_rels/workbook.xml.rels")) targets.set(r.id, resolve("xl", r.target));
  const out: WorkbookSheet[] = [];
  for (const sheet of sheets) {
    const path = targets.get(sheet.rid);
    const xml = path ? await zip.text(path) : null;
    if (xml != null) {
      const numbers: number[] = [], formulas: WorkbookSheet["formulas"] = [];
      const relations: NonNullable<WorkbookSheet["relations"]> = [];
      const lists:NonNullable<WorkbookSheet["lists"]>=[];
      const appearance:WorkbookSheet["appearance"]=styles?{widths:[],cells:new Map()}:undefined;
      const merges:NonNullable<WorkbookSheet["merges"]>=[];
      const rows = sheetRows(xml, shared, dateStyles, numbers, formulas, relations,lists,appearance,styles,merges);
      // Trim only unused leading margins. Keep physical coordinates for formulas.
      const top=rows.findIndex(r=>r.some(v=>v.trim()));
      if (top>0) {
        rows.splice(0,top);
        numbers.splice(0,top);
        for (const f of formulas) f.row-=top;
      }
      const left=relations.length ? 0 : rows.reduce((min,r)=>{
        const i=r.findIndex(v=>v.trim());
        return i<0 ? min : Math.min(min,i);
      },rows[0]?.length??0);
      if (left) {
        for (const r of rows) r.splice(0,left);
        for (const f of formulas) f.col-=left;
      }
      // Excel can omit every covered cell, even an entire row. Materialize
      // only rows in bounded data regions, preserving physical formula indices.
      if(merges.length && rows.length){
        const byNumber=new Map(numbers.map((n,i)=>[n,rows[i]]));
        const header=numbers[0];
        for(const m of merges){
          if(m.top<=header||m.left<left||m.right-left>=120||m.bottom-header>20000)continue;
          for(let n=m.top;n<=m.bottom;n++)if(!byNumber.has(n))byNumber.set(n,[]);
          while(rows[0].length<=m.right-left)rows[0].push("");
        }
        if(byNumber.size>rows.length){
          const order=[...byNumber.keys()].sort((a,b)=>a-b);
          const positions=new Map(order.map((n,i)=>[n,i]));
          for(const f of formulas)f.row=positions.get(numbers[f.row])??f.row;
          order.forEach((n,i)=>{rows[i]=byNumber.get(n)!;numbers[i]=n});
        }
      }
      out.push({ name: sheet.name, hidden: sheet.hidden, rows, numbers, formulas,...(merges.length?{merges}:{}),...(appearance?{appearance}:{}), ...(lists.length?{lists}:{}), ...(left?{left}:{}), ...(relations.length ? {relations} : {}) });
    }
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

function sheetRows(xml: string, shared: string[], dateStyles: Set<number>, numbers?: number[], formulas?: WorkbookSheet["formulas"], relations?: WorkbookSheet["relations"],lists?:WorkbookSheet["lists"],appearance?:WorkbookSheet["appearance"],styles?:ExcelCellStyle[],merges?:WorkbookSheet["merges"]): string[][] {
  let budget=20000;
  let paint=new Map<number,NonNullable<typeof styles>[number]>();
  let rule:{sqref:string;formula:string}|undefined, part:"sqref"|"formula"|undefined;
  const rows: string[][] = [];
  let cells = new Map<number, string>();
  let ref = "", type = "", style = 0, value = "", formula = "";
  // Shared Excel formulas store the expression only in the first cell.
  const masters = new Map<string, { col: number; number: number; text: string }>();
  let sharedId: string | undefined;
  let inValue = false, inFormula = false, nextCol = 1;
  walkXML(xml, {
    start(name, attrs) {
      switch (name) {
        case "dataValidation": case "x14:dataValidation":
          if (lists && lists.length<256 && attrs.type==="list") rule={sqref:attrs.sqref??"",formula:""};
          break;
        case "formula1": case "x14:formula1": part="formula"; break;
        case "xm:sqref": part="sqref"; break;
        case "ard:relation":
          if (relations && relations.length < 256 && attrs.target)
            relations.push({col:Number(attrs.col), target:attrs.target, single:attrs.single==="1", inverse:Number(attrs.inverse)});
          break;
        case "mergeCell": {
          const a=/^([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(attrs.ref??"");
          if(!a||!merges)break;
          const left=columnIndex(a[1])!-1,right=columnIndex(a[3])!-1,top=+a[2],bottom=+a[4];
          const cells=(right-left+1)*(bottom-top+1);
          if(left<=right&&top<=bottom&&cells>=2&&cells<=budget){
            merges.push({left,right,top,bottom});budget-=cells;
          }
          break;
        }
        case "col":
          if(appearance&&+attrs.width>0)for(let n=Math.max(1,+attrs.min);n<=Math.min(120,+attrs.max);n++)
            appearance.widths[n-1]=Math.min(800,Math.max(60,Math.round(+attrs.width*7)));
          break;
        case "row":
          cells = new Map();
          paint=new Map();
          nextCol = 1;
          numbers?.push(Number(attrs.r) || (numbers.at(-1) ?? 0) + 1);
          break;
        case "c": ref = attrs.r ?? ""; type = attrs.t ?? ""; style = Number(attrs.s) || 0; value = ""; formula = ""; sharedId = undefined; break;
        case "v": case "t": inValue = true; break;
        case "f": inFormula = true; sharedId = attrs.t === "shared" ? attrs.si : undefined; break;
      }
    },
    end(name) {
      switch (name) {
        case "dataValidation": case "x14:dataValidation":
          if (rule) lists?.push(rule);
          rule=undefined;part=undefined;break;
        case "formula1": case "x14:formula1": case "xm:sqref": part=undefined;break;
        case "v": case "t": inValue = false; break;
        case "f": inFormula = false; break;
        case "c": {
          const col = columnIndex(ref) ?? nextCol;
          nextCol = col + 1;
          if(style&&styles?.[style])paint.set(col-1,styles[style]);
          if (formulas && numbers && (formula.trim() || sharedId != null)) {
            const number = numbers[rows.length];
            const master = sharedId == null ? undefined : masters.get(sharedId);
            if (sharedId != null && formula.trim()) masters.set(sharedId, { col, number, text: formula.trim() });
            const inherited = !formula.trim() && master?.col === col ? master : undefined;
            formulas.push({ row: rows.length, col: col - 1, text: inherited?.text ?? formula.trim(),
              rowOffset: inherited ? number - inherited.number : 0 });
          }
          // 只有公式、没存算好的值（我们自己生成的、openpyxl 等写的表）：给出公式本身，别让合计格变成空的
          const text = cellText(value, type, dateStyles.has(style), shared) || (formula.trim() ? "=" + formula.trim() : "");
          if (text || (formulas && sharedId != null)) cells.set(col, text);
          break;
        }
        case "row": {
          const maxCol = Math.max(0, ...cells.keys());
          rows.push(maxCol ? Array.from({ length: maxCol }, (_, i) => cells.get(i + 1) ?? "") : []);
          if(paint.size)appearance?.cells.set(rows.at(-1)!,paint);
          break;
        }
      }
    },
    text(s) { if (rule && part) rule[part]+=s; else if (inValue) value += s; else if (inFormula) formula += s; },
  });
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  if (numbers) numbers.length = rows.length;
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
  const cols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (!cols || !rows.length) return "";
  const clean = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
  const line = (r: string[]) => "| " + Array.from({ length: cols }, (_, i) => clean(r[i] ?? "")).join(" | ") + " |";
  return [line(rows[0]), "| " + Array(cols).fill("---").join(" | ") + " |", ...rows.slice(1).map(line)].join("\n");
}
