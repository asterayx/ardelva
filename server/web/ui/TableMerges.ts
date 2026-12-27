import {projectMerges,validMerges,type Merge,type Rectangle} from "../../src/tables/merges";
import type {Column,RowOut} from "../lib/tables";
import {t} from "../lib/i18n";

export type CellKey={row:string;col:string};
export type Span=Rectangle & {anchor:RowOut};
export type RowSpans=Map<number,Span>;

export function spanIndex(merges:Merge[]|undefined,rows:RowOut[],columns:Column[]){
  const index=new Map<number,RowSpans>();
  for(const rect of projectMerges(merges,rows,columns)){
    const span={...rect,anchor:rows[rect.top]};
    for(let i=rect.top;i<=rect.bottom;i++){
      const row=index.get(i)??new Map<number,Span>();
      for(let j=rect.left;j<=rect.right;j++)row.set(j,span);
      index.set(i,row);
    }
  }
  return index;
}

export function changeMerge(first:CellKey|undefined,last:CellKey,regions:Merge[],rows:RowOut[],columns:Column[],frozenCols:number|ReadonlySet<number>=0){
  const current=regions.find(m=>m.rows.includes(last.row)&&m.columns.includes(last.col));
  if(!first)return current?regions.filter(m=>m!==current):undefined;
  const y=[first.row,last.row].map(id=>rows.findIndex(r=>r.id===id));
  const x=[first.col,last.col].map(id=>columns.findIndex(c=>c.id===id));
  if(Math.min(...x,...y)<0)throw Error(t("选区已变化，请重新选择"));
  const left = Math.min(...x), right = Math.max(...x);
  if (typeof frozenCols === "number") {
    if (frozenCols > 1 && left < frozenCols && right >= frozenCols) {
      throw Error(t("不能跨冻结列边界合并单元格"));
    }
  } else if (left < right && frozenCols.size > 0) {
    let hasPinned = false, hasUnpinned = false;
    for (let j = left; j <= right; j++) {
      if (frozenCols.has(j)) hasPinned = true; else hasUnpinned = true;
    }
    if (hasPinned && hasUnpinned) {
      throw Error(t("不能跨冻结列边界合并单元格"));
    }
  }
  const region={rows:rows.slice(Math.min(...y),Math.max(...y)+1).map(r=>r.id),
    columns:columns.slice(left,right+1).map(c=>c.id)};
  if(region.rows.length*region.columns.length<2)throw Error(t("请至少选择两个单元格"));
  const rowSet = new Set(region.rows);
  const colSet = new Set(region.columns);
  const cleaned = regions.filter((m) => {
    const overlaps = m.rows.some((r) => rowSet.has(r)) && m.columns.some((c) => colSet.has(c));
    if (!overlaps) return true;
    return projectMerges([m], rows, columns).length > 0;
  });
  const next=[...cleaned,region];
  if(!validMerges(next))throw Error(t("合并区域不能重叠，每个视图最多合并 20000 个单元格"));
  return next;
}
