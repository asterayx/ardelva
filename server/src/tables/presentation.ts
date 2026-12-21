import type { Column } from "./types";

export const layouts = ["grid", "board", "cards", "calendar", "stats"] as const;
export interface Presentation {
  layout?: (typeof layouts)[number];
  groupBy?: string;
  widths?: Record<string, number>;
}
export function presentation(value: unknown, fields: Column[]): Presentation {
  if (!value || typeof value !== "object") return {};
  const { layout, groupBy, widths } = value as Presentation;
  const visible = new Set(fields.map((f) => f.id));
  return {
    ...(layout && layouts.includes(layout) ? { layout } : {}),
    ...(groupBy && visible.has(groupBy) ? { groupBy } : {}),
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
