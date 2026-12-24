// 导入前的预览和整理方案：表头在哪一行、跳过哪些行（标题、空行、合计）、每列叫什么、什么类型、要不要。
// 方案只描述结构，数据本身由这里按方案确定地处理；助理（模型）只负责提出方案，提出的方案先校验再用。
import { inferType } from "./csv";
import type { Column, ColumnType } from "./types";

export interface ImportColumnPlan {
  /// 文件里的第几列（从 0 开始）
  source: number;
  name: string;
  type: ColumnType;
  keep: boolean;
  /// 日期带时间
  time?: boolean;
}

export interface ImportPlan {
  /// 表名
  name: string;
  /// 表头在第几行（从 0 开始）；它上面的行都不要
  headerRow: number;
  /// 另外要跳过的行（文件里的行号，从 0 开始）
  skipRows: number[];
  /// 某一格正好是这些文字的行不要（「合计」「小计」之类）
  skipWhen: string[];
  columns: ImportColumnPlan[];
  /// 助理对方案的说明
  note?: string;
}

export interface ImportPreview {
  archive?:{names:string[];rows:number};
  workbook?: { sheets: string[]; linked: number; staticCells: number };
  /// 文件里的前几行和最后几行（原样），附行号
  sample: { index: number; cells: string[] }[];
  totalRows: number;
  width: number;
  plan: ImportPlan;
}

/// 导入能建的列类型（关联、公式要建好表后再加）
export const IMPORT_TYPES: ColumnType[] = ["text", "number", "date", "select", "multi", "checkbox"];

const HEAD = 25;
const TAIL = 5;

const nonEmpty = (r: string[] | undefined) => (r ?? []).filter((c) => (c ?? "").trim() !== "").length;

/// 文件的宽度：包括文件后面才出现的非空列
export function widthOf(rows: string[][]): number {
  let w = 0;
  for (const r of rows) {
    for (let i = r.length - 1; i >= 0; i--) if ((r[i] ?? "").trim()) { w = Math.max(w, i + 1); break; }
  }
  return w;
}

/// 默认方案：表头是前几行里第一个「格子差不多填满」的行（跳过上面的标题、说明），类型按内容推断
export function defaultPlan(name: string, rows: string[][], colWord = "列"): ImportPlan {
  const width = widthOf(rows);
  const max = Math.max(0, ...rows.slice(0, 20).map(nonEmpty));
  let headerRow = 0;
  for (let i = 0; i < Math.min(10, rows.length); i++) if (nonEmpty(rows[i]) >= Math.max(1, Math.ceil(max * 0.6))) { headerRow = i; break; }
  return { name, headerRow, skipRows: [], skipWhen: [], columns: inferColumns(rows, headerRow, width, colWord) };
}

function inferColumns(rows: string[][], headerRow: number, width: number, colWord: string): ImportColumnPlan[] {
  const header = rows[headerRow] ?? [];
  const body = bodyRows(rows, headerRow, [], []);
  const seen = new Set<string>();
  const cols: ImportColumnPlan[] = [];
  for (let i = 0; i < width; i++) {
    const base = (header[i] ?? "").trim().replace(/[{}]/g, "").slice(0, 100) || `${colWord} ${i + 1}`;
    let name = base;
    for (let n = 2; seen.has(name.toLowerCase()); n++) name = `${base} ${n}`;
    seen.add(name.toLowerCase());
    const sample = body.slice(0, 500).map((r) => r[i] ?? "");
    const inf = i === 0 ? { type: "text" as ColumnType } : inferType(sample);
    const empty = sample.every((v) => !v.trim());
    cols.push({ source: i, name, type: inf.type, keep: !(empty && !(header[i] ?? "").trim()), ...("time" in inf && inf.time ? { time: true } : {}) });
  }
  // 第一列是名字：整列都是数字、日期时才按数字、日期存
  if (cols[0]) {
    const first = inferType(body.slice(0, 500).map((r) => r[0] ?? ""));
    if (first.type === "number" || first.type === "date") Object.assign(cols[0], { type: first.type, ...(first.time ? { time: true } : {}) });
  }
  return cols;
}

export function bodyRows(rows: string[][], headerRow: number, skipRows: number[], skipWhen: string[], keepBlank?:Set<string[]>): string[][] {
  const skip = new Set(skipRows);
  const words = new Set(skipWhen.map((w) => w.trim()).filter(Boolean));
  const out: string[][] = [];
  for (let i = headerRow + 1; i < rows.length; i++) {
    const r = rows[i];
    if (skip.has(i) || (!nonEmpty(r)&&!keepBlank?.has(r))) continue;
    if (words.size && r.some((c) => words.has((c ?? "").trim()))) continue;
    out.push(r);
  }
  return out;
}

export function previewOf(name: string, rows: string[][], colWord = "列"): ImportPreview {
  const width = widthOf(rows);
  const cut = (r: string[]) => Array.from({ length: width }, (_, i) => String(r[i] ?? "").slice(0, 200));
  const head = rows.slice(0, HEAD).map((r, i) => ({ index: i, cells: cut(r) }));
  const tail = rows.length > HEAD ? rows.slice(Math.max(HEAD, rows.length - TAIL)).map((r, j) => ({ index: Math.max(HEAD, rows.length - TAIL) + j, cells: cut(r) })) : [];
  return { sample: [...head, ...tail], totalRows: rows.length, width, plan: defaultPlan(name, rows, colWord) };
}

/// 检查方案（尤其是模型给的）：行号、列号在范围内，类型能导入，列名不重复，至少留一列。出错时抛 Error（中文说明）
export function checkPlan(raw: unknown, totalRows: number, width: number): ImportPlan {
  if (!raw || typeof raw !== "object") throw new Error("方案不是对象");
  const p = raw as Record<string, unknown>;
  const int = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < max ? v : null);
  const headerRow = int(p.headerRow, Math.min(totalRows, 50));
  if (headerRow === null) throw new Error(`headerRow 要是 0 到 ${Math.min(totalRows, 50) - 1} 之间的整数`);
  const skipRows = Array.isArray(p.skipRows) ? [...new Set(p.skipRows.map((x) => int(x, totalRows)).filter((x): x is number => x !== null))] : [];
  const skipWhen = Array.isArray(p.skipWhen) ? p.skipWhen.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().slice(0, 50)).slice(0, 20) : [];
  if (!Array.isArray(p.columns) || !p.columns.length) throw new Error("columns 要列出每一列");
  const used = new Set<number>(), names = new Set<string>();
  const columns: ImportColumnPlan[] = [];
  for (const c of p.columns as Record<string, unknown>[]) {
    const source = int(c?.source, width);
    if (source === null) throw new Error(`列的 source 要是 0 到 ${width - 1} 之间的整数`);
    if (used.has(source)) throw new Error(`第 ${source} 列出现了两次`);
    used.add(source);
    const type = IMPORT_TYPES.includes(c.type as ColumnType) ? c.type as ColumnType : "text";
    const keep = c.keep !== false;
    let name = String(c.name ?? "").trim().replace(/[{}]/g, "").slice(0, 100) || `列 ${source + 1}`;
    if (keep) {
      const base = name;
      for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base} ${n}`;
      names.add(name.toLowerCase());
    }
    columns.push({ source, name, type, keep, ...(type === "date" && c.time ? { time: true } : {}) });
  }
  if (!columns.some((c) => c.keep)) throw new Error("至少要留一列");
  return {
    name: String(p.name ?? "").trim().slice(0, 100),
    headerRow, skipRows, skipWhen, columns,
    ...(typeof p.note === "string" && p.note.trim() ? { note: p.note.trim().slice(0, 500) } : {}),
  };
}

/// 按方案把文件内容变成「列定义 + 表头 + 数据行」（表头用方案里的列名，交给 appendMatrix 按名字对应）
export function applyPlan(rows: string[][], plan: ImportPlan, keepBlank?:Set<string[]>): { columns: Partial<Column>[]; matrix: string[][] } {
  const kept = plan.columns.filter((c) => c.keep);
  const body = bodyRows(rows, plan.headerRow, plan.skipRows, plan.skipWhen,keepBlank);
  const columns: Partial<Column>[] = kept.map((c) => ({
    name: c.name, type: c.type,
    ...(c.type === "date" && c.time ? { time: true } : {}),
    ...(c.type === "select" || c.type === "multi" ? { choices: [] } : {}),
  }));
  const matrix = [kept.map((c) => c.name), ...body.map((r) => kept.map((c) => String(r[c.source] ?? "")))];
  return { columns, matrix };
}

/// 给模型看的预览：带行号的前几行、最后几行，和默认方案
export function planPrompt(preview: { sample: { index: number; cells: string[] }[]; totalRows: number; width: number; plan: ImportPlan }): string {
  const lines = preview.sample.map((r) => `${r.index}: ${r.cells.map((c) => c.replace(/\s+/g, " ").slice(0, 60)).join(" | ")}`);
  return [
    `文件共 ${preview.totalRows} 行、${preview.width} 列。下面是带行号（从 0 开始）的前几行和最后几行，格子用 | 分隔：`,
    lines.join("\n"),
    `程序猜的方案：${JSON.stringify(preview.plan)}`,
  ].join("\n\n");
}

export const PLAN_SYSTEM = [
  "你帮用户把一个 CSV / Excel 文件整理成一张干净的表格。只输出一个 JSON 对象（导入方案），不要别的文字：",
  '{"name": "表名", "headerRow": 表头所在行号, "skipRows": [要跳过的行号], "skipWhen": ["某格正好是这些文字的行跳过，如 合计"], "columns": [{"source": 文件里的列号, "name": "列名", "type": "text|number|date|select|multi|checkbox", "keep": true, "time": false}], "note": "一两句话说明你做了什么调整"}',
  "要点：表头上面的标题、说明行不要（headerRow 指向真正的表头）；合计、小计、备注、重复的表头行放进 skipRows 或 skipWhen；",
  "列名取简短清楚的名字，原表头是缩写、乱码或空的要起个名字；全空或没用的列 keep=false；",
  "类型按内容选：金额、数量是 number（带货币符号、千分位也算），日期是 date（有时间时 time=true），取值只有几种的是 select，一格里用逗号分隔多个值的是 multi，是/否是 checkbox，编号（尤其是有前导 0 的）、电话号码用 text；",
  "第一列（keep 的第一列）是每行的名字，选最能代表一行的列放第一个（columns 的顺序就是表里列的顺序）。",
  "每一列都要出现在 columns 里（不要的写 keep=false）。不要改数据本身。",
].join("\n");
