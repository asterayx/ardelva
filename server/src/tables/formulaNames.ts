import {rewriteRefs} from "./formula";
import type {Column,TableMeta} from "./types";

// Translate at the UI boundary. The stored IDs keep references stable through
// renames, including hidden whole-sheet links and column names containing dots.
export function formulaRefs(text:string,table:TableMeta,tables:TableMeta[],encode=false) {
  const label=(c:Column)=>encode?c.id:c.name;
  const matches=(c:Column,s:string)=>encode?c.name===s:c.id===s;
  return rewriteRefs(text,ref=>{
    const local=table.columns.find(c=>matches(c,ref));
    if (local) return label(local);
    for (const rel of table.columns) {
      if (!rel.target || !("table" in rel.target)) continue;
      const id=rel.target.table;
      const other=tables.find(t=>t.id===id);
      if (!other) continue;
      const name=rel.sheetRange ? other.workbook?.sheet??rel.name : rel.name;
      const prefix=(encode?name:rel.id)+".";
      if (!ref.startsWith(prefix)) continue;
      const col=other.columns.find(c=>matches(c,ref.slice(prefix.length)));
      if (col) return encode?rel.id+"."+col.id:name+"."+col.name;
    }
    return ref;
  });
}

// Per-row calculations imported from Excel have no editable column expression.
export function rowFormulas(c:Column,t:TableMeta,tables:TableMeta[]=[]) {
  const out=new Set<string>();
  for (const op of Object.values(c.sheetOps??{})) {
    const [a,b,d,e]=op.cols.map(id=>"{"+(t.columns.find(x=>x.id===id)?.name??"#REF!")+"}");
    switch(op.kind) {
      case "margin":out.add(`1- (${a} / GOOGLEFINANCE("CURRENCY:USDCNY") / 1.13) / (${b}${op.divisor===1?"":" / "+op.divisor})`);break;
      case "block":{
        const src=op.source?tables.find(x=>x.id===op.source):t;
        const prefix=src && src!==t?(src.workbook?.sheet??src.name)+".":"";
        const labels=op.cols.map(id=>"{"+prefix+(src?.columns.find(x=>x.id===id)?.name??"#REF!")+"}");
        out.add(op.rows.length && labels.length?"SUM("+labels.join(", ")+")":"#REF!");
        break;
      }
      case "sum":out.add(`SUM(${a})`);break;
      case "product":out.add(`SUMPRODUCT(${a}, ${b})`);break;
      case "ratio":out.add(`SUMPRODUCT(${a}, ${b}) / SUMPRODUCT(${d}, ${e})`);break;
      case "add":out.add(a+" + "+b);break;
    }
  }
  return [...out];
}
