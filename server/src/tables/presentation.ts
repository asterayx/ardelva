import {validMerges,type Merge} from "./merges";
import {validPaint,type PaintMap} from "./paint";
import type { Column } from "./types";

export const layouts = ["grid", "board", "cards", "calendar", "stats"] as const;
export const SUMMARY_FNS = ["count", "sum", "avg", "min", "max", "count_distinct", "count_empty", "count_filled"] as const;
export type SummaryFn = (typeof SUMMARY_FNS)[number];

export interface Presentation {
  layout?: (typeof layouts)[number];
  groupBy?: string;
  paint?:PaintMap;
  merges?:Merge[];
  widths?: Record<string, number>;
  summaries?: Record<string, SummaryFn>;
  frozen?: number;
  wrap?: Record<string, boolean>;
}
export function presentation(value: unknown, fields: Column[]): Presentation {
  if (!value || typeof value !== "object") return {};
  const { layout, groupBy, widths, paint, merges, summaries, frozen, wrap } = value as Presentation;
  const visible = new Set(fields.map((f) => f.id));
  const cleanSummaries = summaries && typeof summaries === "object" && !Array.isArray(summaries)
    ? Object.fromEntries(
        Object.entries(summaries).filter(([id, fn]) => visible.has(id) && (SUMMARY_FNS as readonly string[]).includes(fn as string)),
      ) as Record<string, SummaryFn>
    : undefined;
  const cleanWrap = wrap && typeof wrap === "object" && !Array.isArray(wrap)
    ? Object.fromEntries(
        Object.entries(wrap).filter(([id, on]) => visible.has(id) && on === true),
      )
    : undefined;
  return {
    ...(merges?.length && validMerges(merges) ? {merges:merges.filter(m=>m.columns.every(id=>visible.has(id)))} : {}),
    ...(paint && validPaint(paint) ? {paint:Object.fromEntries(Object.entries(paint).filter(([k])=>
      k.startsWith("r/") || visible.has(k.split("/").at(-1)!)))} : {}),
    ...(layout && layouts.includes(layout) ? { layout } : {}),
    ...(groupBy && visible.has(groupBy) ? { groupBy } : {}),
    ...(cleanSummaries && Object.keys(cleanSummaries).length ? { summaries: cleanSummaries } : {}),
    ...(typeof frozen === "number" && Number.isInteger(frozen) && frozen >= 0 && frozen <= 3 && frozen !== 1 ? { frozen } : {}),
    ...(cleanWrap && Object.keys(cleanWrap).length ? { wrap: cleanWrap } : {}),
    ...(widths && typeof widths === "object"
      ? {
          widths: Object.fromEntries(
            Object.entries(widths)
              .filter(([id, w]) => visible.has(id) && Number.isFinite(w))
              .map(([id, w]) => [id, Math.max(60, Math.min(800, Math.round(w)))]),
          ),
        }
      : {}),
  };
}
