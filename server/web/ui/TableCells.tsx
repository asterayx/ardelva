// 表格格子的只读显示：表格页的网格和笔记里嵌入的表格（```view 块）共用
import { Type, Hash, Calendar, CircleDot, Tags, SquareCheck, Link2, Sigma, Check, FileText, type LucideIcon } from "lucide-react";
import { tableHost, type CellValue, type Column, type ColumnType, type LinkRef, type RowOut, type TableMeta } from "../lib/tables";
import { formatNumber } from "../../src/tables/engine";
import { t } from "../lib/i18n";

export const TYPE_ICON: Record<ColumnType, LucideIcon> = {
  text: Type, number: Hash, date: Calendar, select: CircleDot, multi: Tags, checkbox: SquareCheck, relation: Link2, formula: Sigma,
};
export function choiceColor(col: Column, name: string): string {
  return col.choices?.find((c) => c.name === name)?.color || "gray";
}

export function formatValue(col: Column, v: CellValue): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.join(", ");
  if (typeof v === "number") return formatNumber(v, col.format);
  if (typeof v === "boolean") return v ? "✓" : "";
  return String(v);
}

export function CellView({ table, col, row, onOpen }: { table?: TableMeta; col: Column; row: RowOut; onOpen?: (href: string) => void }) {
  const v = row.values[col.id];
  if (row.errors?.[col.id]) return <span className="dt-err" title={t("公式出错")}>{row.errors[col.id]}</span>;
  switch (col.type) {
    case "checkbox": return <span className={`dt-box ${v === true ? "on" : ""}`}>{v === true && <Check size={12} strokeWidth={3} />}</span>;
    case "select": return v ? <span className={`dt-chip c-${choiceColor(col, String(v))}`}>{String(v)}</span> : null;
    case "multi": return <span className="dt-chips">{(Array.isArray(v) ? v : []).map((x) => <span key={x} className={`dt-chip c-${choiceColor(col, x)}`}>{x}</span>)}</span>;
    case "relation": return <LinkChips table={table} col={col} links={row.links[col.id] ?? []} onOpen={onOpen} />;
    default: return <span className="dt-text">{formatValue(col, v ?? null)}</span>;
  }
}

export function LinkChips({ col, links, onOpen = tableHost.open }: { table?: TableMeta; col: Column; links: LinkRef[]; onOpen?: (href: string) => void }) {
  const open = (l: LinkRef) => {
    if (l.missing || !col.target) return;
    if ("note" in col.target) onOpen(`/notes/${l.id}`);
    else onOpen(`/tables/${col.target.table}?row=${encodeURIComponent(l.id)}`);
  };
  return (
    <span className="dt-chips">
      {links.map((l) => (
        <span key={l.id} className={`dt-link ${l.missing ? "missing" : ""}`} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.altKey) { e.stopPropagation(); open(l); } }}
          title={l.missing ? t("已删除") : t("⌘/Ctrl + 点击打开")}>
          {col.target && "note" in col.target ? <FileText size={11} /> : null}{l.missing ? t("（已删除）") : l.title || t("（未命名）")}
        </span>
      ))}
    </span>
  );
}
