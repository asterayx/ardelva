// One-based data rows, excluding the header, in stored order (independent of view).
export type ChoiceRange = {table:string; column:string; start:number; end?:number};
export function validChoiceRange(r:ChoiceRange) {
  return !!r && typeof r.table==="string" && /^t[a-z0-9]{9}$/.test(r.table) &&
    typeof r.column==="string" && /^c[a-z0-9]{6}$/.test(r.column) &&
    Number.isInteger(r.start) && r.start>=1 && r.start<=1048575 &&
    (r.end===undefined || (Number.isInteger(r.end) && r.end>=r.start && r.end<=1048575));
}
