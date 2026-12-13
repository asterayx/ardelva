import { useEffect, useState, type ReactNode, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowUp, ArrowDown } from "lucide-react";
import type { Column, TableView } from "../../src/tables/types";
import { TYPE_ICON } from "./TableCells";

function defaultWidth(c: Column): number {
  switch (c.type) {
    case "checkbox":
      return 76;
    case "number":
      return 120;
    case "date":
      return c.time ? 160 : 128;
    case "select":
      return 140;
    case "multi":
    case "relation":
      return 200;
    case "formula":
      return 150;
    default:
      return 200;
  }
}

// Both libraries share column sizing, sort indicators and row placement.
// The caller supplies the editing policy, row actions and virtual spacers.
export function TableGrid<R extends { id: string }, C extends Column>({
  view,
  columns,
  rows,
  indexHeader,
  endHeader,
  indexWidth = 44,
  endWidth = 44,
  onColumnMenu,
  onResize,
  row,
  selected,
  before,
  footer,
}: {
  view: TableView;
  columns: C[];
  rows: R[];
  indexHeader: ReactNode;
  endHeader?: ReactNode;
  indexWidth?: number;
  endWidth?: number;
  onColumnMenu: (el: HTMLElement, column: C) => void;
  onResize: (id: string, width: number) => void;
  row: (record: R, index: number) => ReactNode;
  selected?: Set<string>;
  before?: ReactNode;
  footer?: ReactNode;
}) {
  const [widths, setWidths] = useState<Record<string, number>>({});
  useEffect(() => setWidths({}), [view.id]);
  const width = (c: Column) => widths[c.id] ?? view.widths?.[c.id] ?? defaultWidth(c);
  const startResize = (e: ReactPointerEvent, c: Column) => {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX,
      w0 = width(c);
    let w = w0;
    const move = (ev: PointerEvent) => {
      w = Math.max(60, Math.min(800, w0 + ev.clientX - x0));
      setWidths((m) => ({ ...m, [c.id]: w }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (w !== w0) onResize(c.id, Math.round(w));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <table
      className="dt"
      style={{ width: indexWidth + columns.reduce((s, c) => s + width(c), 0) + endWidth }}
    >
      <colgroup>
        <col style={{ width: indexWidth }} />
        {columns.map((c) => (
          <col key={c.id} style={{ width: width(c) }} />
        ))}
        {endHeader && <col style={{ width: endWidth }} />}
      </colgroup>
      <thead>
        <tr>
          {indexHeader}
          {columns.map((c, i) => {
            const Icon = TYPE_ICON[c.type];
            const sorted = view.sorts.find((s) => s.column === c.id);
            return (
              <th
                key={c.id}
                className={i === 0 && indexWidth === 44 ? "dt-first" : ""}
                title={c.description || c.formula || ""}
              >
                <button
                  className="dt-th"
                  onClick={(e) => onColumnMenu(e.currentTarget, c)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    onColumnMenu(e.currentTarget, c);
                  }}
                >
                  <Icon size={13} className="dt-th-icon" />
                  <span className="dt-th-name">{c.name}</span>
                  {sorted && (sorted.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}
                </button>
                <span className="dt-resize" onPointerDown={(e) => startResize(e, c)} />
              </th>
            );
          })}
          {endHeader}
        </tr>
      </thead>
      <tbody>
        {before}
        {rows.map((r, i) => (
          <tr key={r.id} className={selected?.has(r.id) ? "sel" : ""}>
            {row(r, i)}
          </tr>
        ))}
        {footer}
      </tbody>
    </table>
  );
}

export function TablePage({children,agent}:{children:ReactNode;agent?:ReactNode}){
  return <div className="dt-body"><div className="dt-screen">{children}</div>{agent}</div>;
}
