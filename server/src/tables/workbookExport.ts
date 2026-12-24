import {rangeRows} from "./choiceRange";
import {projectMerges} from "./merges";
import {ExcelStyles} from "../export/xlsxStyles";
import {resolvePaint} from "./paint";
import {exportOp} from "./special";
import { columnName, makeXlsx, uniqueNames, WorkbookCell } from "../export/xlsx";
import { parseFormula, type Node } from "./formula";
import type { TablesService } from "./index";
import type { TableMeta } from "./types";

// Resolve stable IDs against this export's order only. Never put database IDs,
// untrusted formula text or external workbook paths in Excel formulas.
export function exportWorkbook(svc: TablesService, book: TableMeta,archive?:object) {
  const styles=new ExcelStyles();
  const tables = svc.sheets(book);
  const output = uniqueNames(tables.map(t=>({name:t.workbook?.sheet??t.name,rows:[]})));
  const eng = svc.engine();
  const sheets = new Map(tables.map((t,i)=>{
    const rows = svc.rowsOf(t.id);
    const fields=t.columns.filter(c=>!c.sheetRange);
    return [t.id,{t, fields, rows, name:output[i].name, sheet:output[i],
      prefix:"'"+output[i].name.replaceAll("'","''")+"'!",
      numbers:new Map(rows.map((r,j)=>[r.id,j+2])),
      cols:new Map(fields.map((c,j)=>[c.id,columnName(j)]))}];
  }));
  // Excel list validation requires a single continuous source. Build a
  // hidden projection only for split ranges. Live formulas, never snapshots.
  const helper=uniqueNames([...output,{name:"_Ardelva_Ranges",hidden:true,rows:[[]]}]).at(-1)!;
  const projections=new Map<string,string>();
  function project(prefix:string,col:string,nums:number[]){
    const key=JSON.stringify([prefix,col,nums]);
    const existing=projections.get(key);
    if(existing)return existing;
    const index=projections.size, letter=columnName(index);
    helper.rows[0].push("Range "+(index+1));
    nums.forEach((n,i)=>{
      const ref=prefix+col+n;
      (helper.rows[i+1]??=[])[index]=new WorkbookCell("",'IF(ISBLANK('+ref+'),"",'+ref+')');
    });
    const address="'"+helper.name+"'!$"+letter+"$2:$"+letter+"$"+(nums.length+1);
    projections.set(key,address);
    return address;
  }
  for (const {t,fields,rows,cols,sheet,numbers} of sheets.values()) {
    const view=t.views[0];
    sheet.merges=projectMerges(view?.merges,rows,fields);
    sheet.widths=fields.map(c=>Math.round((view?.widths?.[c.id]??0)/7));
    sheet.style=(i,j)=>styles.index({...resolvePaint(view?.paint,rows[i].id,fields[j].id),format:fields[j].format});
    sheet.rows.push(fields.map(c=>new WorkbookCell(c.name)));
    const formulas = new Map<string,Node>();
    const targets: typeof sheets = new Map();
    for (const [col,c] of fields.entries()) {
      if (c.choiceRange) {
        const {table,column,start,end}=c.choiceRange;
        const src=sheets.get(table), letter=src?.cols.get(column), dest=columnName(col);
        const nums=src && c.choiceRange.parts?rangeRows(c.choiceRange,src.rows).map(r=>src.numbers.get(r.id)!):undefined;
        const formula=!src || !letter || nums?.length===0?"#REF!":nums?project(src.prefix,letter,nums):
          src.prefix+"$"+letter+"$"+(start+1)+":$"+letter+"$"+(end==null?1048576:end+1);
        sheet.lists.push({sqref:dest+"2:"+dest+"1048576",formula});
      }
      if (c.type==="formula" && c.formula) {
        try { formulas.set(c.id,parseFormula(c.formula,eng.resolver(t))); }
        catch { /* broken references retain their displayed value */ }
      }
      if (c.type!=="relation" || !c.target || !("table" in c.target)) continue;
      const target = sheets.get(c.target.table);
      if (!target) continue;
      targets.set(c.id,target);
      sheet.relations.push({col,target:target.name,single:!!c.single,inverse:target.fields.findIndex(x=>x.id===c.inverse)});
    }
    for (const [i,r] of rows.entries()) {
      const linked = (rel:string) => {
        const target = targets.get(rel), ids = r.values[rel];
        if (!target || !Array.isArray(ids) || !ids.length) return;
        const nums = ids.map(id=>target.numbers.get(id) ?? 0);
        if (nums.every(Boolean)) return {target,nums};
      };
      function render(n:Node, range=false, aggregate=false): string | undefined {
        if (n.k==="col" && cols.has(n.id)) return cols.get(n.id)!+(i+2);
        if (n.k==="lit" && typeof n.v==="number" && Number.isFinite(n.v)) return String(n.v);
        if (n.k==="lookup") {
          const link = linked(n.rel);
          if (!link) return;
          const {target,nums} = link;
          const col = target.cols.get(n.target);
          if (!col || (!range && nums.length>1)) return;
          if (!nums.every((x,j)=>x===nums[0]+j)) {
            return aggregate && nums.length<=255 ? nums.map(x=>target.prefix+col+x).join(",") : project(target.prefix,col,nums);
          }
          return target.prefix+col+nums[0]+(range ? ":"+col+nums.at(-1) : "");
        }
        if (n.k==="un" && n.op==="-") {
          const a = render(n.a);
          if (a) return "-("+a+")";
        }
        if (n.k==="bin" && /^[+*/-]$/.test(n.op)) {
          const a = render(n.a), b = render(n.b);
          if (a && b) return "("+a+n.op+b+")";
        }
        if (n.k==="call") {
          if (n.name==="ROUND" && n.args.length===2) {
            const a=render(n.args[0]), d=render(n.args[1]);
            if (a && d) return "ROUND("+a+","+d.replace(/^-\((\d+)\)$/,"-$1")+")";
          }
          if (n.args.length===1 && n.args[0].k==="lookup") {
            if (["VALUE","CONCAT"].includes(n.name)) return render(n.args[0]);
            const a = render(n.args[0],true,true);
            if (a && ["SUM","AVERAGE","MIN","MAX","COUNT"].includes(n.name)) return n.name+"("+a+")";
          }
          if (n.name==="XLOOKUP" && n.args.length===3 && n.args[0].k==="col") {
            const [needle,key,result]=n.args;
            if (key.k==="lookup" && result.k==="lookup" && key.rel===result.rel) {
              const rel=t.columns.find(c=>c.id===key.rel && c.sheetRange);
              const dst=rel?.target && "table" in rel.target ? sheets.get(rel.target.table) : undefined;
              const k=dst?.cols.get(key.target), v=dst?.cols.get(result.target), a=render(needle);
              if (dst && k && v && a) return `INDEX(${dst.prefix}${v}:${v},MATCH(${a},${dst.prefix}${k}:${k},0))`;
            }
            const args = n.args.map((a,j)=>render(a,j>0));
            if (args.every(Boolean)) return "_xlfn.XLOOKUP("+args.join(",")+")";
          }
        }
      }
      sheet.rows.push(fields.map(c=>{
        const v = eng.value(t,r,c);
        const cached = typeof v==="number" || typeof v==="boolean" ? v : eng.display(t,c,v);
        const ast = c.mixed && Object.hasOwn(r.values,c.id) ? undefined : formulas.get(c.id);
        const op=c.sheetOps?.[r.id];
        const origin=op?.source?sheets.get(op.source):undefined;
        let formula = op ? (op.source ? origin && exportOp(op,origin.cols,origin.numbers,origin.prefix) :
          exportOp(op,cols,numbers)) : ast && render(ast);
        if(c.type==="formula" && cached==="#REF!")formula="#REF!";
        // Excel lacks GOOGLEFINANCE. Keep the last calculated value there.
        if (op?.kind==="margin" && formula && typeof cached==="number")
          formula=`IFERROR(${formula},${cached})`;
        const link = linked(c.id);
        if (link && link.nums.length<=127) {
          formula = 'CONCATENATE("",'+link.nums.map(x=>link.target.prefix+"A"+x).join(',", ",')+')';
        }
        return new WorkbookCell(cached,formula && formula.length<=8192 ? formula : undefined);
      }));
    }
  }
  if(projections.size)output.push(helper);
  return makeXlsx(output,book.workbook?.name??book.name,{styles,archive});
}
