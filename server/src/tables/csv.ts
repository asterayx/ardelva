// CSV 读写和导入时推断列类型
import { normalizeDate, parseNumber, splitList } from "./engine";
import type { ColumnType } from "./types";

/// 解析 CSV / TSV（自动认出分隔符；支持引号里的逗号、换行和两个引号转义）
export function parseCSV(text: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.slice(0, src.indexOf("\n") < 0 ? src.length : src.indexOf("\n"));
  const sep = (firstLine.match(/\t/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? "\t"
    : (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === "") { quoted = true; continue; }
    if (ch === sep) { row.push(cell); cell = ""; continue; }
    if (ch === "\r") continue;
    if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; continue; }
    cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export function csvFormulaSafe(s: string): string {
  if (/^\s*-?\d+(?:\.\d+)?\s*$/.test(s)) return s;
  return /^[ \t\r\n]*[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

export function toCSV(rows: string[][]): string {
  const esc = (raw: string) => {
    const s = csvFormulaSafe(raw);
    return /[",\n\r]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // 带 BOM：Excel 直接打开不乱码
  return "﻿" + rows.map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n";
}

/// 按一列的样本猜类型：全是数字 → 数字；全是日期 → 日期；是否 → 勾选；重复多的短文字 → 单选；否则文本
export function inferType(values: string[]): { type: ColumnType; time?: boolean } {
  const vals = values.map((v) => v.trim()).filter(Boolean);
  if (!vals.length) return { type: "text" };
  if (vals.every((v) => /^(true|false|yes|no|是|否|✓|✔|√|x)$/i.test(v)) && new Set(vals.map((v) => v.toLowerCase())).size <= 2) return { type: "checkbox" };
  if (vals.every((v) => parseNumber(v) !== null && !/^0\d/.test(v.replace(/^-/, "")))) return { type: "number" };
  if (vals.every((v) => normalizeDate(v, true) !== null)) return { type: "date", time: vals.some((v) => /\d{1,2}:\d{2}/.test(v)) };
  const distinct = new Set(vals);
  if (vals.length >= 6 && distinct.size <= Math.max(2, Math.min(20, vals.length / 2)) && [...distinct].every((v) => v.length <= 30)) {
    // 有分隔符而且拆开后的值重复很多：多选
    const parts = vals.flatMap((v) => splitList(v));
    if (vals.some((v) => /[,，、;；]/.test(v)) && new Set(parts).size < distinct.size) return { type: "multi" };
    return { type: "select" };
  }
  return { type: "text" };
}
