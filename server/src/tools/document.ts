import { completePdfPages, MAX_OCR_PAGES, type SandboxDeps } from "../attach";
import type { DocumentData, DocumentSheet } from "../attach/document";
import { markdownTable } from "../attach/office";
import { columnName } from "../export/xlsx";
import { extractSubpath } from "../notes/structure";
import { Schema, ToolError, argString } from "../tool";
import { pagedText } from "./pagination";

type Args = Record<string, unknown>;
export const searchParams = {
  query: Schema.string("在全文或指定范围内查找关键词（字面匹配，忽略大小写），返回位置和上下文。去掉 query 再按位置读原文"),
};
export const pageRangeParams = {
  pages: Schema.string("PDF 或 PPT 页码，从 1 开始，如 5 或 5-10"),
};
export const documentParams = {
  ...searchParams,
  ...pageRangeParams,
  paragraphs: Schema.string("Word 正文段落编号，从 1 开始，如 3 或 3-8。标题、列表项、整张表各计一段"),
  sheet: Schema.string("Excel 工作表名称，省略则读取全部工作表"),
  rows: Schema.string("Excel 行号，如 2001 或 2001-2050"),
  columns: Schema.string("Excel 列，如 B 或 B:AD"),
};

function param(args: Args, key: string) {
  return argString(args, key)?.trim() || "";
}

function range(value: string, name: string): [number, number] {
  if (!value) return [1, Number.MAX_SAFE_INTEGER];
  const m = /^(\d+)(?:\s*[-:–]\s*(\d+))?$/.exec(value);
  const start = Number(m?.[1]), end = Number(m?.[2] ?? start);
  if (!Number.isSafeInteger(end) || !(start >= 1 && start <= end)) throw new ToolError(`${name}应为正整数或连续范围，例如 3-8`);
  return [start, end];
}

export async function preparePages(doc: DocumentData, args: Args, load: () => Promise<Uint8Array | null>, deps?: SandboxDeps) {
  const pages = param(args, "pages");
  if (!pages || !deps || doc.kind !== "pdf" || !doc.pending.length || Number(args.offset) > 0) return false;
  const [start, end] = range(pages, "页码");
  return completePdfPages(doc, start, end, load, deps);
}

function columns(value: string): [number, number] {
  if (!value) return [1, 16384];
  const m = /^([A-Z]{1,3})(?:\s*[:-]\s*([A-Z]{1,3}))?$/.exec(value.toUpperCase());
  const index = (s: string) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  if (m) {
    const start = index(m[1]), end = index(m[2] ?? m[1]);
    if (start <= end && end <= 16384) return [start, end];
  }
  throw new ToolError("Excel 列应在 A 到 XFD 之间，例如 B:D");
}

// 每个匹配的段落、页面或单元格显示一次，带上可直接用于下一次调用的位置。
function hit(text: string, query: string, location: string): string {
  const at = text.toLowerCase().indexOf(query);
  if (at < 0) return "";
  const start = Math.max(0, at - 80), end = at + query.length + 100;
  return `${location} ｜ ${start ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`;
}

function excel(sheets: DocumentSheet[], args: Args, query: string): string {
  const name = param(args, "sheet");
  const selected = name ? sheets.filter(s => s.name.toLowerCase() === name.toLowerCase()) : sheets;
  if (!selected.length) throw new ToolError(`找不到工作表「${name}」，可用工作表：${sheets.map(s => s.name).join("、").slice(0, 1000)}`);
  const [first, last] = range(param(args, "rows"), "行号");
  const [left, right] = columns(param(args, "columns"));
  const out: string[] = [];
  for (const sheet of selected) {
    const { numbers, rows } = sheet;
    const cols = rows.reduce((max, r) => Math.max(max, r.length), 0);
    const header = `## 工作表：${sheet.name}（${rows.length} 行 × ${cols} 列${sheet.hidden ? "，隐藏" : ""}）`;
    // 大表和稀疏表用单元格地址，避免为了对齐列补出大量空格。
    if (!query && !param(args, "rows") && !param(args, "columns") &&
        rows.length * cols <= 100_000 && numbers.every((n, i) => n === i + 1)) {
      out.push(header + "\n" + (rows.length ? markdownTable(rows) : "（空）"));
      continue;
    }
    const lines: string[] = [];
    rows.forEach((row, i) => {
      const n = numbers[i];
      if (n < first || n > last) return;
      const cells: string[] = [];
      for (let c = left; c <= Math.min(right, row.length); c++) {
        const value = row[c - 1];
        if (!value) continue;
        const address = columnName(c - 1) + n;
        if (query) {
          const result = hit(value, query, `${sheet.name}!${address}`);
          if (result) out.push(result);
        } else cells.push(`${address}=${value}`);
      }
      if (cells.length) lines.push(cells.join(" | "));
    });
    if (!query) out.push(header + "\n" + (lines.join("\n") || "（范围内没有数据）"));
  }
  return out.join(query ? "\n" : "\n\n");
}

export function readDocument(header: string, doc: DocumentData | string, args: Args, section?: string): string {
  const kind = typeof doc === "string" ? "text" : doc.kind;
  const query = param(args, "query").toLowerCase();
  if (param(args, "pages") && kind !== "pdf" && kind !== "pptx") throw new ToolError("pages 只适用于 PDF 和 PPT");
  if (param(args, "paragraphs") && kind !== "docx") throw new ToolError("paragraphs 只适用于 Word");
  if (["sheet", "rows", "columns"].some(k => param(args, k)) && kind !== "xlsx") throw new ToolError("sheet、rows、columns 只适用于 Excel");
  if (section && kind !== "docx") throw new ToolError("附件中只有 Word 支持 #标题");
  let content: string;
  if (typeof doc === "string") {
    content = query ? doc.split("\n").map((line, i) => hit(line, query, `第 ${i + 1} 行`)).filter(Boolean).join("\n") : doc;
  } else if (doc.kind === "xlsx") {
    content = excel(doc.sheets, args, query);
  } else {
    const word = doc.kind === "docx";
    const key = word ? "paragraphs" : "pages";
    const [start, end] = range(param(args, key), word ? "段落编号" : "页码");
    if (start > doc.parts.length && param(args, key)) throw new ToolError(`超出范围，共 ${doc.parts.length} ${word ? "段" : "页"}`);
    if (section && param(args, key)) throw new ToolError("请分别使用 #标题 或 paragraphs 定位 Word 正文");
    const parts = doc.parts.slice(start - 1, end);
    if (doc.kind === "pdf") {
      const missing = doc.pending.filter(n => n >= start && n <= end);
      if (missing.length) header = `注意：第 ${missing.slice(0, 15).join("、")}${missing.length > 15 ? " 等" : ""} 页文字很少或未完成 OCR，可能遗漏图片中的文字。${missing.length > MAX_OCR_PAGES || !param(args, "pages") ? `可用 pages 指定不超过 ${MAX_OCR_PAGES} 页的范围分批补识别。` : ""}\n` + header;
    }
    if (section) {
      const part = extractSubpath(parts.join("\n\n"), section);
      if (part === null) throw new ToolError(`找不到 Word 章节「${section}」`);
      content = query ? part.split("\n").map((line, i) => hit(line, query, `${section} 第 ${i + 1} 行`)).filter(Boolean).join("\n") : part;
    } else if (query) {
      content = parts.map((part, i) => hit(part, query, `${key}=${start + i}`)).filter(Boolean).join("\n");
    } else content = parts.join("\n\n");
  }
  if (query) content = content ? `「${query}」的匹配位置（每处显示首个匹配片段）：\n${content}` : `可提取的文字中未找到「${query}」。`;
  return pagedText(header, content, args);
}
