import { ToolError } from "../tool";
import { makeDocx } from "./docx";
import { htmlPage } from "./html";
import { makePptx, slidesFromMarkdown } from "./pptx";
import { makeXlsx, numberText, sheetsFromMarkdown } from "./xlsx";

export type ExportFormat = "docx" | "xlsx" | "pptx" | "pdf" | "md" | "html" | "csv" | "txt" | "json";

export const exportFormats: ExportFormat[] = ["docx", "xlsx", "pptx", "pdf", "md", "html", "csv", "txt", "json"];

/// 文档字体（设置 → 品牌里的字体，空着的格子已补默认字体规范）；不传时 Word / PPT 用 Calibri + 微软雅黑
export interface DocFonts { latin?: string; cjk?: string; headLatin?: string; headCjk?: string }

export interface Sheet { name: string; rows: unknown[][] }
export interface Slide { title: string; subtitle?: string; bullets: string[] }

/// PDF 由手机端用系统排版引擎生成，服务端不支持
export class PdfNotSupported extends Error {
  constructor() { super("PDF 需要在手机端生成"); }
}

export const mimeTypes: Record<ExportFormat, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
};

const encoder = new TextEncoder();

/// 把模型给出的内容（Markdown / 表格 / 幻灯片）生成各种格式的文件
export function makeFile(
  format: ExportFormat,
  opts: { title: string; content: string; sheets?: Sheet[]; slides?: Slide[]; fonts?: DocFonts },
): { bytes: Uint8Array; mimeType: string } {
  const { title, content, sheets, slides, fonts } = opts;
  const out = (bytes: Uint8Array) => ({ bytes, mimeType: mimeTypes[format] });
  switch (format) {
    case "docx":
      return out(makeDocx(content, title, fonts));
    case "xlsx": {
      const s: Sheet[] = sheets && sheets.length > 0 ? sheets : sheetsFromMarkdown(content);
      if (s.length === 0) throw new ToolError("生成 Excel 需要 sheets 参数，或者 content 中包含 Markdown 表格。");
      return out(makeXlsx(s, title));
    }
    case "pptx": {
      const s = slides && slides.length > 0 ? slides : slidesFromMarkdown(content, title);
      return out(makePptx(s, title, fonts));
    }
    case "pdf":
      throw new PdfNotSupported();
    case "html":
      return out(encoder.encode(htmlPage(content, title)));
    case "csv": {
      let rows: string[][];
      const first = sheets?.[0];
      if (first) {
        rows = first.rows.map((r) => (Array.isArray(r) ? r : []).map((v) =>
          typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? numberText(v) : ""));
      } else {
        const t = sheetsFromMarkdown(content)[0];
        if (!t) return out(encoder.encode("﻿" + content));
        rows = t.rows;
      }
      // 带 BOM，Excel 打开中文不乱码
      return out(encoder.encode("﻿" + rows.map((r) => r.map(csvField).join(",")).join("\r\n")));
    }
    case "md":
    case "txt":
    case "json":
      return out(encoder.encode(content));
  }
}

const csvField = (s: string): string =>
  /[,"\n\r]/.test(s) ? "\"" + s.replace(/"/g, "\"\"") + "\"" : s;
