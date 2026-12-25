import type {Rectangle} from "../tables/merges";
import { parse, plain, runs as mdRuns, xmlEscape } from "./markdown";
import { coreXML } from "./docx";
import {ExcelStyles} from "./xlsxStyles";
import { ZipWriter,crc32 } from "./zip";

/// 生成 Excel (.xlsx)。单元格可以是数字、布尔、文本或以 = 开头的公式；第一行可作为加粗表头并冻结。
// Workbook exports distinguish literal user text from generated expressions.
export class WorkbookCell {
  constructor(readonly value: string | number | boolean, readonly formula?: string) {}
}
export interface XlsxSheet {
  hidden?:boolean;
  merges?:Rectangle[];
  style?: (row:number,col:number)=>number;
  widths?:number[];
  lists?: {sqref:string;formula:string}[];
  relations?: { col:number; target:string; single:boolean; inverse:number }[];
  name: string;
  rows: unknown[][];
  header?: boolean;
}

class SharedStrings {
  private index = new Map<string, number>();
  private list: string[] = [];
  count = 0;
  add(s: string): number {
    this.count += 1;
    const existing = this.index.get(s);
    if (existing !== undefined) return existing;
    const id = this.list.length;
    this.index.set(s, id);
    this.list.push(s);
    return id;
  }
  get uniqueCount(): number { return this.list.length; }
  render(): string {
    const parts: string[] = [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${this.count}" uniqueCount="${this.list.length}">`,
    ];
    for (const s of this.list) parts.push(`<si><t xml:space="preserve">${xmlEscape(s)}</t></si>`);
    parts.push("</sst>");
    return parts.join("");
  }
}

export function makeXlsx(input: XlsxSheet[], title: string, extra?:{styles:ExcelStyles;archive?:object}): Uint8Array {
  const sheets = uniqueNames(input.length === 0 ? [{ name: "Sheet1", rows: [] }] : input);
  const zip = new ZipWriter();
  const sst = new SharedStrings();
  const parts:Record<string,number>={};
  function add(path:string,xml:string){
    const data=new TextEncoder().encode(xml);
    if(extra?.archive)parts[path]=crc32(data);
    zip.add(path,data);
  }
  const sheetXmls = sheets.map((s) => sheetXML(s, sst));
  const hasShared = sst.uniqueCount > 0;
  const types=contentTypes(sheets.length, hasShared);
  zip.add("[Content_Types].xml",extra?.archive?types.replace("</Types>",'<Override PartName="/ardelva/workbook.json" ContentType="application/json"/></Types>'):types);
  zip.add("_rels/.rels", rootRels);
  zip.add("docProps/core.xml", coreXML(title));
  add("xl/workbook.xml", workbook(sheets));
  add("xl/_rels/workbook.xml.rels", workbookRels(sheets.length, hasShared));
  sheetXmls.forEach((xml, i) => add(`xl/worksheets/sheet${i + 1}.xml`, xml));
  if (hasShared) add("xl/sharedStrings.xml", sst.render());
  add("xl/styles.xml", extra?.styles.render(styles)??styles);
  if(extra?.archive)zip.add("ardelva/workbook.json",JSON.stringify({...extra.archive,parts}));
  return zip.finish();
}

/// 从 Markdown 中取出所有表格，每个表格一个工作表，表名用表格前最近的标题
export function sheetsFromMarkdown(md: string): { name: string; rows: string[][] }[] {
  const out: { name: string; rows: string[][] }[] = [];
  let lastHeading: string | null = null;
  for (const b of parse(md)) {
    if (b.kind === "heading") lastHeading = plain(b.runs);
    else if (b.kind === "table") {
      out.push({ name: lastHeading ?? `表${out.length + 1}`, rows: b.rows.map((r) => r.map((c) => plain(mdRuns(c)))) });
      lastHeading = null;
    }
  }
  return out;
}

export function columnName(index: number): string {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/// 去掉首尾的 ' 和空白（含换行）
const trimName = (s: string) => s.replace(/^[' \s]+|[' \s]+$/g, "");
const prefixChars = (s: string, n: number) => Array.from(s).slice(0, Math.max(0, n)).join("");

export function uniqueNames(sheets: XlsxSheet[]): Required<XlsxSheet>[] {
  const used = new Set<string>();
  return sheets.map((s, i) => {
    let name = trimName(s.name.replace(/[[\]:*?/\\]/g, ""));
    if (name === "") name = `Sheet${i + 1}`;
    name = prefixChars(name, 31);
    let candidate = name;
    let k = 2;
    while (used.has(candidate.toLowerCase())) {
      const suffix = ` (${k})`;
      candidate = prefixChars(name, 31 - suffix.length) + suffix;
      k += 1;
    }
    used.add(candidate.toLowerCase());
    return {hidden:s.hidden??false,merges:s.merges??[],style:s.style??(()=>0), widths:s.widths??[], name: candidate, rows: s.rows, lists:s.lists??[], relations: s.relations ?? [], header: s.header ?? true };
  });
}

/// 估算显示宽度：中日韩字符算 2
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += ch.codePointAt(0)! > 0x2e80 ? 2 : 1;
  return w;
}

/// 紧凑 JSON，键排序（同 iOS 的 JSONText.string：顶层不是数组/对象时给 "{}"）
function jsonText(v: unknown): string {
  const sortKeys = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sortKeys);
    if (x && typeof x === "object") {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(x as object).sort()) o[k] = sortKeys((x as Record<string, unknown>)[k]);
      return o;
    }
    return x;
  };
  if (!v || typeof v !== "object") return "{}";
  try {
    return JSON.stringify(sortKeys(v)).replace(/\//g, "\\/");
  } catch {
    return "{}";
  }
}

/// 数字的文本形式（同 NSNumber.stringValue；布尔是 1/0）
export function numberText(v: number | boolean): string {
  if (typeof v === "boolean") return v ? "1" : "0";
  return String(v);
}

function text(v: unknown): string | null {
  if (v instanceof WorkbookCell) return String(v.value);
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return numberText(v);
  return jsonText(v);
}

const numberPattern = /^-?(0|[1-9][0-9]{0,14})(\.[0-9]+)?$/;

function cell(v: unknown, ref: string, style: number, sst: SharedStrings): string {
  const s = style > 0 ? ` s="${style}"` : "";
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return `<c r="${ref}" t="b"${s}><v>${v ? 1 : 0}</v></c>`;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return "";
    return `<c r="${ref}"${s}><v>${numberText(v)}</v></c>`;
  }
  if (v instanceof WorkbookCell) {
    const x = v.value;
    if (v.formula) {
      const type = typeof x === "number" ? "" : typeof x === "boolean" ? ' t="b"' : ' t="str"';
      return `<c r="${ref}"${type}${s}><f>${xmlEscape(v.formula)}</f><v>${xmlEscape(typeof x === "boolean" ? String(+x) : String(x))}</v></c>`;
    }
    if (typeof x !== "string") return cell(x, ref, style, sst);
    return `<c r="${ref}" t="s"${s}><v>${sst.add(x)}</v></c>`;
  }
  const str = text(v);
  if (str === null || str === "") return "";
  if (str.startsWith("=") && Array.from(str).length > 1) {
    return `<c r="${ref}"${s}><f>${xmlEscape(str.slice(1))}</f></c>`;
  }
  if (numberPattern.test(str)) return `<c r="${ref}"${s}><v>${str}</v></c>`;
  return `<c r="${ref}" t="s"${s}><v>${sst.add(str)}</v></c>`;
}

function sheetXML(sheet: Required<XlsxSheet>, sst: SharedStrings): string {
  const rows = sheet.rows.slice(0, 100_000).map((r) => (Array.isArray(r) ? r : []));
  const cols = Math.min(rows.reduce((m, r) => Math.max(m, r.length), 0), 16384);
  const widths: number[] = new Array(cols).fill(8);
  for (const row of rows.slice(0, 500)) {
    row.slice(0, cols).forEach((v, c) => {
      const t = text(v);
      if (t !== null) widths[c] = Math.max(widths[c], Math.min(60, displayWidth(t) + 2));
    });
  }

  const out: string[] = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
  ];
  if (sheet.header && rows.length > 1) {
    out.push(`<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`);
  } else {
    out.push(`<sheetViews><sheetView workbookViewId="0"/></sheetViews>`);
  }
  out.push(`<sheetFormatPr defaultRowHeight="16"/>`);
  if (cols > 0) {
    out.push("<cols>");
    widths.forEach((w, i) => { out.push(`<col min="${i + 1}" max="${i + 1}" width="${sheet.widths[i] || w}" customWidth="1"/>`); });
    out.push("</cols>");
  }
  const colNames = Array.from({ length: cols }, (_, c) => columnName(c));
  out.push("<sheetData>");
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const rowNum = r + 1;
    out.push(`<row r="${rowNum}">`);
    const style = sheet.header && r === 0 ? 1 : 0;
    const limit = Math.min(row.length, cols);
    for (let c = 0; c < limit; c++) {
      const xml = cell(row[c], `${colNames[c]}${rowNum}`, style || sheet.style(r - 1, c), sst);
      if (xml) out.push(xml);
    }
    out.push("</row>");
  }
  out.push("</sheetData>");
  if (sheet.merges.length) {
    const offset = sheet.header ? 2 : 1;
    out.push(`<mergeCells count="${sheet.merges.length}">`);
    for (const { top, left, bottom, right } of sheet.merges)
      out.push(`<mergeCell ref="${columnName(left)}${top + offset}:${columnName(right)}${bottom + offset}"/>`);
    out.push("</mergeCells>");
  }
  out.push(`<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>`);
  if (sheet.lists.length || sheet.relations.length) out.push("<extLst>");
  if (sheet.lists.length) {
    out.push('<ext uri="{CCE6A557-97BC-4B89-ADB6-D9C93CAAB3DF}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main">');
    out.push('<x14:dataValidations xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main" count="' + sheet.lists.length + '">');
    for (const rule of sheet.lists)
      out.push(`<x14:dataValidation type="list" allowBlank="1" showErrorMessage="1"><x14:formula1><xm:f>${xmlEscape(rule.formula)}</xm:f></x14:formula1><xm:sqref>${xmlEscape(rule.sqref)}</xm:sqref></x14:dataValidation>`);
    out.push("</x14:dataValidations></ext>");
  }
  if (sheet.relations.length) {
    out.push('<ext uri="{043355A0-33CF-477C-AC30-6F11AC28CDF3}" xmlns:ard="urn:ardelva:workbook:v1">');
    for (const r of sheet.relations) out.push(`<ard:relation col="${r.col}" target="${xmlEscape(r.target)}" single="${+r.single}" inverse="${r.inverse}"/>`);
    out.push("</ext>");
  }
  if (sheet.lists.length || sheet.relations.length) out.push("</extLst>");
  out.push("</worksheet>");
  return out.join("");
}

function contentTypes(n: number, hasShared: boolean): string {
  let s = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`;
  if (hasShared) {
    s += `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>`;
  }
  for (let i = 1; i <= n; i++) {
    s += `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
  }
  return s + "</Types>";
}

const rootRels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties\" Target=\"docProps/core.xml\"/></Relationships>";

function workbook(sheets: Required<XlsxSheet>[]): string {
  let s = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>`;
  sheets.forEach((sh, i) => { s += `<sheet name="${xmlEscape(sh.name)}" sheetId="${i + 1}"${sh.hidden?' state="veryHidden"':""} r:id="rId${i + 1}"/>`; });
  return s + `</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`;
}

function workbookRels(n: number, hasShared: boolean): string {
  let s = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`;
  for (let i = 1; i <= n; i++) {
    s += `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i}.xml"/>`;
  }
  s += `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
  if (hasShared) {
    s += `<Relationship Id="rId${n + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`;
  }
  return s + "</Relationships>";
}

const styles = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<styleSheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><fonts count=\"2\"><font><sz val=\"11\"/><name val=\"Calibri\"/><family val=\"2\"/></font><font><b/><sz val=\"11\"/><name val=\"Calibri\"/><family val=\"2\"/></font></fonts><fills count=\"3\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill><fill><patternFill patternType=\"solid\"><fgColor rgb=\"FFEDEFF3\"/><bgColor indexed=\"64\"/></patternFill></fill></fills><borders count=\"1\"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs><cellXfs count=\"2\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/><xf numFmtId=\"0\" fontId=\"1\" fillId=\"2\" borderId=\"0\" xfId=\"0\" applyFont=\"1\" applyFill=\"1\"/></cellXfs><cellStyles count=\"1\"><cellStyle name=\"Normal\" xfId=\"0\" builtinId=\"0\"/></cellStyles></styleSheet>";
