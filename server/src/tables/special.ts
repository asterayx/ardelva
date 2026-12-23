import type { WorkbookSheet } from "../attach/office";
import type { TableMeta } from "./types";
import type { Val } from "./formula";
import { isErr } from "./formula";
import { quote } from "./rates";

// Only typed operations cross the importer boundary. No workbook-provided
// string becomes executable JavaScript or a network request.
export type SheetOp = {kind:"margin"|"sum"|"product"|"ratio"|"add"; cols:string[]; rows:string[]; divisor:number};
export const usesQuote=(t:TableMeta)=>t.columns.some(c=>c.sheetOps && Object.values(c.sheetOps).some(o=>o.kind==="margin"));
export function validOp(o:SheetOp) {
  return o && Object.hasOwn({margin:1,sum:1,product:1,ratio:1,add:1},o.kind) &&
    Array.isArray(o.cols) && o.cols.length===(o.kind==="ratio"?4:o.kind==="sum"?1:2) && o.cols.every(x=>/^c[a-z0-9]{6}$/.test(x)) &&
    Array.isArray(o.rows) && o.rows.length===(o.kind==="margin"||o.kind==="add"?2:0) && o.rows.every(x=>/^r[a-z0-9]{9}$/.test(x)) &&
    Number.isFinite(o.divisor) && o.divisor>0;
}

export function sheetOp(s:WorkbookSheet,f:WorkbookSheet["formulas"][number],width:number,positions:Map<number,number>) {
  if (!f.row || f.text.length>512) return;
  const text=f.text.replace(/\s+/g,"").toUpperCase();
  const wrap=/^IFERROR\(__XLUDF\.DUMMYFUNCTION\("((?:[^"]|"")*)"\),[^()]+\)$/.exec(text);
  const portable=/^IFERROR\((1-\(.+GOOGLEFINANCE.+),-?[0-9.]+(?:E[+-]?\d+)?\)$/.exec(text);
  const expr=(wrap?wrap[1].replaceAll('""','"'):portable?.[1]??text).replaceAll("$","");
  const col=(v:string)=>[...v].reduce((n,c)=>26*n+c.charCodeAt(0)-64,0)-1-(s.left??0);
  const at=(v:string)=>(positions.get(Number(v)+(f.rowOffset??0))??0)-1;
  const make=(kind:SheetOp["kind"],names:string[],nums:string[]=[],divisor=1)=>{
    const cols=names.map(col),rows=nums.map(at);
    if (cols.some(i=>i<0||i>=width) || rows.some(i=>i<0) || !Number.isFinite(divisor) || divisor<=0) return;
    if (cols.some((c,i)=>c===f.col && (!rows.length || rows[i]===f.row-1))) return;
    return {kind,cols,rows,divisor};
  };
  const fx=expr.replace('GOOGLEFINANCE("CURRENCY:USDCNY")',"FX");
  const margin=/^1-\(([A-Z]{1,3})(\d+)\/(?:FX\/1\.13|1\.13\/FX)\)\/(?:\(([A-Z]{1,3})(\d+)(?:\/(\d+(?:\.\d+)?))?\)|([A-Z]{1,3})(\d+))$/.exec(fx);
  if (margin && fx!==expr) return make("margin",[margin[1],margin[3]??margin[6]],[margin[2],margin[4]??margin[7]],Number(margin[5]??1));
  const sum=/^SUM\(([A-Z]{1,3}):\1\)$/.exec(expr);
  if (sum) return make("sum",[sum[1]]);
  const product=/^SUMPRODUCT\(([A-Z]{1,3}):\1,([A-Z]{1,3}):\2\)(?:\/SUMPRODUCT\(([A-Z]{1,3}):\3,([A-Z]{1,3}):\4\))?$/.exec(expr);
  if (product) return product[3]?make("ratio",product.slice(1)):make("product",product.slice(1,3));
  const add=/^([A-Z]{1,3})(\d+)\+(?:1\*)?([A-Z]{1,3})(\d+)$/.exec(expr);
  if (add && at(add[4])!==f.row-1) return make("add",[add[1],add[3]],[add[2],add[4]]);
}

export function computeOp(op:SheetOp, rows:Iterable<string>, value:(id:string,col:string)=>Val, backup:Val):Val {
  if (!validOp(op)) return {err:"#REF!"};
  const number=(v:Val)=>typeof v==="number"?v:0;
  if (op.rows.length) {
    const [a,b]=op.rows.map((id,i)=>value(id,op.cols[i]));
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (op.kind==="add") return number(a)+number(b);
    const q=quote();
    if (!q) return backup??{err:"#N/A"};
    if (!number(b)) return {err:"#DIV/0!"};
    return 1-number(a)/q.rate/1.13/(number(b)/op.divisor);
  }
  let sum=0,base=0;
  for (const id of rows) {
    const data=op.cols.map(c=>value(id,c));
    const err=data.find(isErr);
    if (err) return err;
    const [a,b,c,d]=data.map(number);
    sum+=op.kind==="sum"?a:a*b;
    if (op.kind==="ratio") base+=c*d;
  }
  return op.kind!=="ratio"?sum:base?sum/base:{err:"#DIV/0!"};
}

export function exportOp(op:SheetOp,cols:Map<string,string>,nums:Map<string,number>) {
  if (!validOp(op) || op.cols.some(c=>!cols.has(c)) || op.rows.some(r=>!nums.has(r))) return;
  const [a,b,c,d]=op.cols.map((id,i)=>{
    const col=cols.get(id)!;
    return op.rows.length?col+nums.get(op.rows[i]):col+":"+col;
  });
  switch(op.kind) {
    case "margin":return `1-(${a}/GOOGLEFINANCE("CURRENCY:USDCNY")/1.13)/(${b}/${op.divisor})`;
    case "add":return a+"+1*"+b;
    case "sum":return `SUM(${a})`;
    case "product":return `SUMPRODUCT(${a},${b})`;
    case "ratio":return `SUMPRODUCT(${a},${b})/SUMPRODUCT(${c},${d})`;
  }
}
