import type {Column,TableMeta} from "./types";

export function formulaLink(t:TableMeta,c:Column){
  // Older imports predate the flag. Require both the generated link name
  // and an ID-based formula before treating a legacy relation as a range.
  return c.type==="relation" && !c.inverse && !c.sheetRange && (c.formulaLink ||
    (!!t.workbook && / · 关联(?: \d+)?$/.test(c.name) && t.columns.some(f=>f.formula?.includes("{"+c.id+"."))));
}

// One-based data rows, excluding headers and independent of view sorting.
// Consecutive members share a span. Moves may split it. [] is a dangling
// reference, distinct from a currently empty but open-ended source.
type Span = {start:number; end?:number};
export type ChoiceRange = Span & {table:string; column:string; parts?:Span[]};
const max=1048575;
const valid=(r:Span)=>r && Number.isInteger(r.start) && r.start>=1 && r.start<=max &&
  (r.end===undefined || (Number.isInteger(r.end) && r.end>=r.start && r.end<=max));
export function validChoiceRange(r:ChoiceRange) {
  return !!r && typeof r.table==="string" && /^t[a-z0-9]{9}$/.test(r.table) &&
    typeof r.column==="string" && /^c[a-z0-9]{6}$/.test(r.column) && valid(r) &&
    (r.parts===undefined || (Array.isArray(r.parts) && r.parts.length<=20001 &&
      r.parts.every((s,i)=>valid(s) && (i?s.start>(r.parts![i-1].end??max):s.start===r.start)) &&
      (!r.parts.length || r.parts.at(-1)?.end===r.end)));
}
export function rangeRows<T>(range:ChoiceRange,rows:T[]){
  return (range.parts??[range]).flatMap(s=>rows.slice(s.start-1,s.end));
}

// Index a structural change once, including positions beyond the populated
// rows (Excel validations often extend well below today's last record).
export function rebaseRanges(before:string[],after:string[]) {
  const positions=new Map(after.map((id,i)=>[id,i+1]));
  const delta=after.length-before.length;
  const inserted=delta>0?after.findIndex((id,i)=>id!==before[i])+1:0;
  return (range:ChoiceRange):ChoiceRange=>{
    if(range.parts?.length===0 || (!range.parts && range.start===1 && range.end===undefined))return range;
    const spans=range.parts??[range];
    const numbers=rangeRows(range,before).flatMap(id=>positions.get(id)??[]);
    if(inserted && spans.some(s=>inserted>s.start && inserted<=(s.end??max))){
      for(let i=0;i<delta;i++)numbers.push(inserted+i);
    }
    numbers.sort((a,b)=>a-b);
    const parts:Span[]=[];
    function add(start:number,end?:number){
      const prev=parts.at(-1);
      if(prev && prev.end!+1===start)prev.end=end;
      else parts.push({start,end});
    }
    for(const n of numbers)add(n,n);
    for(const s of spans)if((s.end??max)>before.length){
      const start=Math.max(s.start,before.length+1);
      const shift=delta;
      if(start+shift<=max)add(start+shift,s.end==null?undefined:Math.min(max,s.end+delta));
    }
    if(!parts.length)return {...range,parts:[]};
    return {table:range.table,column:range.column,start:parts[0].start,end:parts.at(-1)!.end,
      ...(parts.length>1?{parts}:{})};
  };
}
