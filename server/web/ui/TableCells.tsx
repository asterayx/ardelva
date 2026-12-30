// 表格格子的只读显示：表格页的网格和笔记里嵌入的表格（```view 块）共用
import {
  Type, Hash, Calendar, CircleDot, Tags, SquareCheck, Link2, Sigma, Check, FileText,
  Globe, Mail, Phone, Star, Gauge, Paperclip, ListOrdered, Clock, History, SearchCheck, Calculator,
  type LucideIcon,
} from "lucide-react";
import { tableHost, type CellValue, type Column, type ColumnType, type LinkRef, type RowOut, type TableMeta } from "../lib/tables";
import { API, saveBlob } from "../lib/api";
import { formatNumber, parseAttachmentRef, safeHref } from "../../src/tables/engine";
import { t } from "../lib/i18n";

export const TYPE_ICON: Record<ColumnType, LucideIcon> = {
  text: Type,
  number: Hash,
  date: Calendar,
  select: CircleDot,
  multi: Tags,
  checkbox: SquareCheck,
  relation: Link2,
  formula: Sigma,
  url: Globe,
  email: Mail,
  phone: Phone,
  rating: Star,
  progress: Gauge,
  attachment: Paperclip,
  auto_number: ListOrdered,
  created_time: Clock,
  updated_time: History,
  lookup: SearchCheck,
  rollup: Calculator,
};

export function choiceColor(col: Column, name: string): string {
  return col.choices?.find((c) => c.name === name)?.color || "gray";
}

export function formatValue(col: Column, v: CellValue): string {
  if (v === null || v === undefined) return "";
  if (col.type === "attachment") {
    const arr = Array.isArray(v) ? v : [String(v)];
    return arr.map((x) => parseAttachmentRef(x).name).filter(Boolean).join(", ");
  }
  if (Array.isArray(v)) return v.join(", ");
  if (col.type === "progress" && typeof v === "number") return `${Math.round(v * 100) / 100}%`;
  if (typeof v === "number") return formatNumber(v, col.format);
  if (typeof v === "boolean") return v ? "✓" : "";
  return String(v);
}

export function CellView({
  table,
  col,
  row,
  onOpen,
  onQuickSave,
}: {
  table?: TableMeta;
  col: Column;
  row: RowOut;
  onOpen?: (href: string) => void;
  onQuickSave?: (value: unknown) => void;
}) {
  const v = row.values[col.id];
  if (row.errors?.[col.id]) return <span className="dt-err" title={t("公式出错")}>{row.errors[col.id]}</span>;
  switch (col.type) {
    case "checkbox":
      return <span className={`dt-box ${v === true ? "on" : ""}`}>{v === true && <Check size={12} strokeWidth={3} />}</span>;
    case "select":
      return v ? <span className={`dt-chip c-${choiceColor(col, String(v))}`}>{String(v)}</span> : null;
    case "multi":
      return <span className="dt-chips">{(Array.isArray(v) ? v : []).map((x) => <span key={x} className={`dt-chip c-${choiceColor(col, x)}`}>{x}</span>)}</span>;
    case "relation":
      return <LinkChips table={table} col={col} links={row.links[col.id] ?? []} onOpen={onOpen} />;
    case "url": {
      const s = typeof v === "string" ? v.trim() : "";
      if (!s) return null;
      const href = safeHref(s);
      if (!href) return <span className="dt-text">{s}</span>;
      const label = s.replace(/^https?:\/\//i, "").replace(/\/$/, "");
      return (
        <a className="dt-ext-link" href={href} target="_blank" rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()} title={href}>
          <Globe size={11} /><span>{label}</span>
        </a>
      );
    }
    case "email": {
      const s = typeof v === "string" ? v.trim() : "";
      if (!s) return null;
      return (
        <a className="dt-ext-link" href={`mailto:${encodeURIComponent(s)}`}
          onClick={(e) => e.stopPropagation()} title={s}>
          <Mail size={11} /><span>{s}</span>
        </a>
      );
    }
    case "phone": {
      const s = typeof v === "string" ? v.trim() : "";
      if (!s) return null;
      return (
        <a className="dt-ext-link" href={`tel:${s.replace(/[^\d+]/g, "")}`}
          onClick={(e) => e.stopPropagation()} title={s}>
          <Phone size={11} /><span>{s}</span>
        </a>
      );
    }
    case "rating": {
      const max = col.max && col.max >= 3 && col.max <= 10 ? col.max : 5;
      const cur = typeof v === "number" ? Math.max(0, Math.min(max, Math.round(v))) : 0;
      return (
        <span className="dt-stars" aria-label={t("{n} / {max} 星", { n: cur, max })}>
          {Array.from({ length: max }, (_, idx) => {
            const val = idx + 1;
            const on = val <= cur;
            if (!onQuickSave) {
              return <Star key={val} size={13} className={`dt-star${on ? " on" : ""}`} fill={on ? "currentColor" : "none"} />;
            }
            return (
              <button key={val} type="button" className={`dt-star-btn${on ? " on" : ""}`}
                aria-label={t("评 {n} 星", { n: val })}
                onClick={(e) => { e.stopPropagation(); onQuickSave(cur === val ? 0 : val); }}>
                <Star size={13} fill={on ? "currentColor" : "none"} />
              </button>
            );
          })}
        </span>
      );
    }
    case "progress": {
      if (typeof v !== "number") return null;
      const pct = Math.max(0, Math.min(100, v));
      return (
        <span className="dt-progress" title={`${pct}%`}>
          <span className="dt-progress-track"><span className="dt-progress-bar" style={{ width: `${pct}%` }} /></span>
          <span className="dt-progress-val">{Math.round(pct)}%</span>
        </span>
      );
    }
    case "attachment": {
      const items = Array.isArray(v) ? v : [];
      if (!items.length) return null;
      return (
        <span className="dt-chips">
          {items.map((raw) => {
            const { key, name } = parseAttachmentRef(raw);
            return (
              <button key={raw} type="button" className="dt-att-chip" title={name}
                onClick={(e) => {
                  e.stopPropagation();
                  void API.blob(key).then((b) => saveBlob(b, name)).catch(() => undefined);
                }}>
                <Paperclip size={11} /><span>{name}</span>
              </button>
            );
          })}
        </span>
      );
    }
    case "auto_number":
      return v ? <span className="dt-autonum">{String(v)}</span> : null;
    case "created_time":
    case "updated_time":
      return v ? <span className="dt-systime">{String(v)}</span> : null;
    case "lookup": {
      if (Array.isArray(v)) {
        if (!v.length) return null;
        return <span className="dt-chips">{v.map((x, idx) => <span key={idx} className="dt-chip c-gray">{String(x)}</span>)}</span>;
      }
      return v !== null && v !== undefined ? <span className="dt-text">{formatValue(col, v)}</span> : null;
    }
    default:
      return <span className="dt-text">{formatValue(col, v ?? null)}</span>;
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
        <span key={l.id} className={`dt-link ${l.missing ? "missing" : ""}`} onClick={(e) => {
          const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
          if (e.metaKey || e.ctrlKey || e.altKey || touch) { e.stopPropagation(); open(l); }
        }}
          title={l.missing ? t("已删除") : t("⌘/Ctrl + 点击打开")}>
          {col.target && "note" in col.target ? <FileText size={11} /> : null}{l.missing ? t("（已删除）") : l.title || t("（未命名）")}
        </span>
      ))}
    </span>
  );
}
