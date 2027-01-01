import { useEffect, useRef, useState, type ReactNode, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowUp, ArrowDown, Pin, Rows3, Rows4 } from "lucide-react";
import type { Column, TableView } from "../../src/tables/types";
import { t } from "../lib/i18n";
import { TYPE_ICON } from "./TableCells";

export type GridDensity = "compact" | "standard" | "relaxed";
const DENSITY_KEY = "ardelva.grid.density";
const LEGACY_RELAXED = "ardelva.grid.relaxed";
export function useGridDensity(){
  const [mode, setModeState]=useState<GridDensity>(()=>{
    try {
      const saved = localStorage.getItem(DENSITY_KEY);
      if (saved === "compact" || saved === "standard" || saved === "relaxed") return saved;
      if (localStorage.getItem(LEGACY_RELAXED)==="1") return "relaxed";
    } catch { /* session only */ }
    return "standard";
  });
  const [touch,setTouch]=useState(()=>matchMedia("(max-width:560px), (pointer:coarse)").matches);
  useEffect(()=>{
    const media=matchMedia("(max-width:560px), (pointer:coarse)");
    const sync=()=>setTouch(media.matches);
    media.addEventListener("change",sync);
    return ()=>media.removeEventListener("change",sync);
  },[]);
  const setMode=(next:GridDensity)=>{
    setModeState(next);
    try {
      localStorage.setItem(DENSITY_KEY,next);
      localStorage.setItem(LEGACY_RELAXED,next==="relaxed"?"1":"0");
    } catch { /* session only */ }
  };
  const toggle=()=>setMode(mode==="standard"?"relaxed":mode==="relaxed"?"compact":"standard");
  const label=mode==="relaxed"?t("切换紧凑行高"):t("切换宽松行高");
  const Icon=mode==="relaxed"?Rows4:Rows3;
  const height=touch ? (mode==="compact"?38:mode==="relaxed"?50:42) : (mode==="compact"?28:mode==="relaxed"?40:32);
  const picker=(
    <div className="segmented" role="group" aria-label={t("行高")}>
      {([["compact",t("紧凑")],["standard",t("标准")],["relaxed",t("宽松")]] as const).map(([k,name])=>(
        <button key={k} type="button" className={mode===k?"on":""} aria-pressed={mode===k} onClick={()=>setMode(k)}>{name}</button>
      ))}
    </div>
  );
  return {mode,setMode,height,touch,picker,
    control:<button className="icon-btn dt-density" type="button" title={label} aria-label={label} onClick={toggle}><Icon size={16}/></button>};
}

export function defaultWidth(c: Column, first:boolean): number {
  if(first && c.type==="text")return 156;
  switch (c.type) {
    case "checkbox":
      return 62;
    case "number":
    case "auto_number":
      return 100;
    case "rating":
      return 112;
    case "progress":
      return 124;
    case "date":
      return c.time ? 140 : 108;
    case "created_time":
    case "updated_time":
      return 140;
    case "select":
      return 100;
    case "multi":
    case "relation":
    case "attachment":
    case "lookup":
      return 164;
    case "url":
    case "email":
      return 180;
    case "phone":
      return 132;
    case "formula":
    case "rollup":
      return 124;
    default:
      return 128;
  }
}

export interface ColWindow {
  start: number;
  end: number;
  leftWidth: number;
  rightWidth: number;
}

// Both libraries share column sizing, sort indicators and row placement.
// The caller supplies the editing policy, row actions and virtual spacers.
export function TableGrid<R extends { id: string }, C extends Column>({
  view,
  columns,
  rows,
  formulaTitle,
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
  tfoot,
  colWindow,
  frozenLefts,
  showColPinBadge,
  rowClass,
  bodyProps,
  body,
}: {
  view: TableView;
  columns: C[];
  rows: R[];
  formulaTitle?: (column:C)=>string;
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
  tfoot?: ReactNode;
  colWindow?: ColWindow;
  frozenLefts?: ReadonlyMap<number, number> | number[];
  showColPinBadge?: boolean;
  rowClass?: (record: R, index: number) => string;
  bodyProps?: React.HTMLAttributes<HTMLTableSectionElement>;
  body?: ReactNode;
}) {
  const width = (c: Column) => view.widths?.[c.id] ?? defaultWidth(c,c===columns[0]);
  const drag = useRef<() => void>(undefined);
  useEffect(()=>()=>drag.current?.(),[view.id]);
  // Update just the colgroup during a drag, then persist once. Rendering all
  // rows for each pointer event makes editing large sheets noticeably lag.
  const startResize = (e: ReactPointerEvent, c: Column) => {
    if(e.button!==0 || !e.isPrimary)return;
    e.preventDefault();
    e.stopPropagation();
    drag.current?.();
    const handle=e.currentTarget as HTMLElement;
    const table=handle.closest("table")!;
    const th=handle.closest("th")!;
    const col=table.querySelectorAll("col")[th.cellIndex];
    const oldCol=col.style.width, oldTable=table.style.width;
    const x=e.clientX, start=width(c), initial=parseFloat(oldTable);
    let w=start, frame=0;
    const paint=()=>{
      frame=0;
      col.style.width=w+"px";
      table.style.width=initial+w-start+"px";
    };
    const move=(ev:PointerEvent)=>{
      if(ev.pointerId!==e.pointerId)return;
      w=Math.round(Math.max(60,Math.min(800,start+ev.clientX-x)));
      if(!frame)frame=requestAnimationFrame(paint);
    };
    const cancel=()=>{
      cancelAnimationFrame(frame);
      handle.removeEventListener("pointermove",move);
      handle.removeEventListener("pointerup",end);
      handle.removeEventListener("lostpointercapture",cancel);
      handle.removeEventListener("pointercancel",cancel);
      col.style.width=oldCol;
      table.style.width=oldTable;
      drag.current=undefined;
    };
    const end=(ev:PointerEvent)=>{
      if(ev.pointerId!==e.pointerId)return;
      move(ev);
      cancel();
      if(w!==start)onResize(c.id,w);
    };
    drag.current=cancel;
    handle.setPointerCapture(e.pointerId);
    handle.addEventListener("pointermove",move);
    handle.addEventListener("pointerup",end);
    handle.addEventListener("lostpointercapture",cancel);
    handle.addEventListener("pointercancel",cancel);
  };

  const getFrozenLeft = (i: number): number | undefined => {
    if (!frozenLefts) return i === 0 && indexWidth === 44 ? 44 : undefined;
    if (Array.isArray(frozenLefts)) return i < frozenLefts.length ? frozenLefts[i] : undefined;
    return frozenLefts.get(i);
  };

  const renderTh = (c: C, i: number) => {
    const Icon = TYPE_ICON[c.type];
    const sorted = view.sorts.find((s) => s.column === c.id);
    const frozenLeft = getFrozenLeft(i);
    const isFrozen = frozenLeft !== undefined;
    const isEdge = isFrozen && getFrozenLeft(i + 1) === undefined;
    const thClass = [i === 0 ? "dt-first" : "", isFrozen ? `dt-frozen${isEdge ? " dt-frozen-edge" : ""}` : ""].filter(Boolean).join(" ");
    const thStyle = isFrozen ? { left: frozenLeft } : undefined;
    return (
      <th
        key={c.id}
        className={thClass}
        style={thStyle}
        scope="col" data-kind={c.type} data-col-idx={i}
        aria-sort={sorted?(sorted.desc?"descending":"ascending"):undefined}
        title={c.description || (formulaTitle ? formulaTitle(c) : c.formula) || c.name}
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
          {isFrozen && showColPinBadge && <Pin size={11} className="dt-th-pin" aria-hidden="true" />}
          {sorted && (sorted.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}
        </button>
        <span className="dt-resize" role="separator" aria-orientation="vertical" tabIndex={0}
          aria-label={c.name} aria-valuemin={60} aria-valuemax={800} aria-valuenow={width(c)}
          onKeyDown={e=>{
            if(e.key!=="ArrowLeft"&&e.key!=="ArrowRight")return;
            e.stopPropagation();
            e.preventDefault();
            onResize(c.id,Math.min(800,Math.max(60,width(c)+(e.key==="ArrowLeft"?-10:10))));
          }}
          onPointerDown={(e) => startResize(e, c)} />
      </th>
    );
  };

  let contiguousPinned = 0;
  if (colWindow) {
    while (contiguousPinned < columns.length && getFrozenLeft(contiguousPinned) !== undefined) contiguousPinned++;
  }
  const pinnedCount = colWindow ? contiguousPinned : 0;
  const pinnedCols = colWindow ? columns.slice(0, pinnedCount) : [];
  const visibleCols = colWindow ? columns.slice(colWindow.start, colWindow.end) : columns;

  return (
    <table
      className="dt"
      style={{ width: indexWidth + columns.reduce((s, c) => s + width(c), 0) + endWidth }}
    >
      <colgroup>
        <col style={{ width: indexWidth }} />
        {colWindow ? (
          <>
            {pinnedCols.map((c) => <col key={c.id} style={{ width: width(c) }} />)}
            {colWindow.leftWidth > 0 && <col style={{ width: colWindow.leftWidth }} />}
            {visibleCols.map((c) => <col key={c.id} style={{ width: width(c) }} />)}
            {colWindow.rightWidth > 0 && <col style={{ width: colWindow.rightWidth }} />}
          </>
        ) : (
          columns.map((c) => <col key={c.id} style={{ width: width(c) }} />)
        )}
        {endHeader && <col style={{ width: endWidth }} />}
      </colgroup>
      <thead>
        <tr>
          {indexHeader}
          {colWindow ? (
            <>
              {pinnedCols.map((c, idx) => renderTh(c, idx))}
              {colWindow.leftWidth > 0 && <th className="dt-hspacer" aria-hidden="true" />}
              {visibleCols.map((c, j) => renderTh(c, colWindow.start + j))}
              {colWindow.rightWidth > 0 && <th className="dt-hspacer" aria-hidden="true" />}
            </>
          ) : (
            columns.map((c, i) => renderTh(c, i))
          )}
          {endHeader}
        </tr>
      </thead>
      <tbody {...bodyProps}>
        {before}
        {body ?? rows.map((r, i) => {
          const extra = rowClass ? rowClass(r, i) : "";
          const cls = [selected?.has(r.id) ? "sel" : "", extra].filter(Boolean).join(" ");
          return (
            <tr key={r.id} className={cls}>
              {row(r, i)}
            </tr>
          );
        })}
        {footer}
      </tbody>
      {tfoot && <tfoot>{tfoot}</tfoot>}
    </table>
  );
}

export function TablePage({children,agent}:{children:ReactNode;agent?:ReactNode}){
  return <div className="dt-body"><div className="dt-screen">{children}</div>{agent}</div>;
}
