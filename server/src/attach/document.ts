// 仅供分段读取。随消息发送的预览仍受长度和行数限制。
export type DocumentData =
  | { kind: "docx" | "pptx"; parts: string[] }
  | { kind: "pdf"; parts: string[]; pending: number[] }
  | { kind: "xlsx"; sheets: DocumentSheet[] };

export interface DocumentSheet {
  name: string;
  hidden: boolean;
  // XML 可以跳过空行，保留工作表中的实际行号。
  numbers: number[];
  rows: string[][];
}

export type CaptureDocument = (document: DocumentData) => void;

// 解析结果是可重建的派生数据。缺失或无效时从原件重新解析。
export function parseDocument(raw: string): DocumentData | undefined {
  try {
    const value = JSON.parse(raw) as DocumentData;
    if (value.kind === "xlsx" && Array.isArray(value.sheets)) return value;
    if (value.kind === "pdf" && Array.isArray(value.parts) && Array.isArray(value.pending)) return value;
    if ((value.kind === "docx" || value.kind === "pptx") && Array.isArray(value.parts)) return value;
  } catch { /* 从原文件重建 */ }
}
