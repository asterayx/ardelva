// rehype 插件：给 Markdown 表格的每一列定宽度的规矩，免得宽表格在窄屏上被挤成一字一行、短内容（日期、金额、地区）被折成两行。
// 按一列里最长的那一格分三种：
//   nw   都是短内容（日期、数字、几个字的名称）：不折行
//   mid  一句话以内：内容多宽就至少留多宽（最多 14 个字宽），再长才折行
//   wide 长文字：折行，宽度有上下限
// 表头一律不折行。整列都是数字（没写对齐）时右对齐（num）。列多（四列以上）时把第一列固定在左边（表格的 sticky）：这一列限宽，放不下的换行（pin），全文都看得到；第一列是长文字的不固定，免得半个屏幕都被它占住。
// 行数写在表格上（dataRows），行多时界面先只显示前面一部分（见 Markdown.tsx 的 MdTable）。
import type { Element, ElementContent, Root, RootContent } from "hast";

/// 显示宽度：汉字等全角字符算 2，其余算 1
export function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return w;
}

export const isNumeric = (s: string) => /^[-+−]?[¥$€£]?\d[\d,]*(\.\d+)?\s?(%|‰|元|万|亿|k|K|M|B)?$/.test(s);

export type ColumnKind = "nw" | "mid" | "wide";
/// 一列里最宽的一格有多宽 → 这一列怎么排
export function columnKind(maxWidth: number): ColumnKind {
  return maxWidth <= 12 ? "nw" : maxWidth <= 40 ? "mid" : "wide";
}

function text(n: ElementContent): string {
  if (n.type === "text") return n.value;
  if (n.type !== "element") return "";
  // 图片、公式占地方：按长内容算
  if (n.tagName === "img") return "x".repeat(41);
  return n.children.map(text).join("");
}

const elements = (n: Element, tag: string) => n.children.filter((c): c is Element => c.type === "element" && c.tagName === tag);
const cells = (tr: Element) => n2(tr.children);
const n2 = (c: ElementContent[]) => c.filter((x): x is Element => x.type === "element" && (x.tagName === "td" || x.tagName === "th"));

function addClass(el: Element, ...names: string[]) {
  const old = el.properties?.className;
  const list = Array.isArray(old) ? old.map(String) : typeof old === "string" ? [old] : [];
  el.properties = { ...el.properties, className: [...list, ...names] };
}

function annotate(table: Element) {
  const head = elements(table, "thead").flatMap((h) => elements(h, "tr"));
  const body = elements(table, "tbody").flatMap((b) => elements(b, "tr"));
  const columns = Math.max(0, ...[...head, ...body].map((r) => cells(r).length));
  const kinds: ColumnKind[] = [], numeric: boolean[] = [], widths: number[] = [];
  for (let c = 0; c < columns; c++) {
    let max = 0, numbers = 0, filled = 0;
    for (const r of body) {
      const cell = cells(r)[c];
      if (!cell) continue;
      const s = text(cell).trim();
      max = Math.max(max, textWidth(s));
      if (s) { filled++; if (isNumeric(s)) numbers++; }
    }
    kinds.push(columnKind(max));
    widths.push(max);
    numeric.push(filled > 0 && numbers === filled);
  }
  const sticky = columns >= 4 && kinds[0] !== "wide";
  for (const r of [...head, ...body]) {
    cells(r).forEach((cell, c) => {
      if (sticky && c === 0) {
        addClass(cell, "pin");
        // 内容有多宽就留多宽，最多到限宽（样式里的 max-width）；不给下限的话横着挤的时候这一列会被压成一两个字宽
        const style = typeof cell.properties.style === "string" ? cell.properties.style + ";" : "";
        cell.properties.style = `${style}min-width:min(${Math.ceil(widths[0] / 2) + 1}em, 9em, 36vw)`;
        return;
      }
      const names: string[] = [cell.tagName === "th" ? "nw" : kinds[c] ?? "mid"];
      if (numeric[c] && !cell.properties?.align) names.push("num");
      addClass(cell, ...names);
      // 一句话的列：内容有多宽就至少留多宽（两个单位约一个字宽），数字、字母比半个字宽一点，多留一个字；最多 14 个字宽，再长才折行
      if (cell.tagName === "td" && kinds[c] === "mid") {
        const style = typeof cell.properties.style === "string" ? cell.properties.style + ";" : "";
        cell.properties.style = `${style}min-width:${Math.min(14, Math.ceil(widths[c] / 2) + 1)}em`;
      }
    });
  }
  table.properties = { ...table.properties, dataRows: body.length };
  if (sticky) addClass(table, "sticky");
}

function walk(nodes: (RootContent | ElementContent)[]) {
  for (const n of nodes) {
    if (n.type !== "element") continue;
    if (n.tagName === "table") annotate(n);
    else walk(n.children);
  }
}

export function rehypeTableCells() {
  return (tree: Root) => walk(tree.children);
}
