// Excel formulas refer to coordinates. Bind those coordinates once to the newly
// created row IDs. Never resolve a worksheet name against pre-existing tables.
import type { WorkbookSheet } from "../attach/office";
import type { TablesService } from "./index";
import { TableError } from "./engine";
import { LIMITS, type TableMeta } from "./types";

type Ref = { sheet: number; col: number; rows: number[] };
type Calculation = { sheet: number; col: number; expression: string; refs: Ref[][]; deps: Set<string> };
const key = (sheet: number, col: number) => sheet + ":" + col;
const column = (s: string) => [...s.toUpperCase()].reduce((n,c) => n*26+c.charCodeAt(0)-64,0)-1;

function resolveRows(from: string, to: string, offset: number, positions: Map<number,number>, budget: {left:number}) {
  const shifted = (n: string) => Number(n.replace("$","")) + (n.startsWith("$") ? 0 : offset);
  const start = shifted(from), end = shifted(to);
  if (start < 1 || end < start || end > 1048576 || end-start > 999 || (budget.left -= end-start+1) < 0) return;
  const rows: number[] = [];
  for (let n=start;n<=end;n++) {
    const at = positions.get(n);
    if (!at) return; // header or missing row
    rows.push(at-1);
  }
  return rows;
}

// Translate only recognized expressions. Never evaluate code supplied by the workbook.
function translate(text: string, sheet: number, row: number, sheets: WorkbookSheet[],
  offset: number, widths: number[], names: Map<string,number>, positions: Map<number,number>[], budget: { left: number }) {
  if (text.length > 500 || budget.left < 0) return;
  const lookup = /^(?:_xlfn\.)?(VLOOKUP|XLOOKUP)\((.+)\)$/i.exec(text.trim());
  if (lookup) {
    const args = lookup[2].match(/(?:'[^']*'|[^,'])+|,/g)?.filter(a=>a!==",").map(a=>a.trim()) ?? [];
    if (!args.length || /,,|^,|,$/.test(lookup[2])) return;
    if (!/^\$?[a-z]{1,3}\$?[1-9]\d*$/i.test(args[0])) return;
    const keyCol = column(args[0].replaceAll("$","").replace(/\d+$/,""));
    const keyRow = args[0].match(/(\$?)(\d+)$/)!;
    if (keyCol >= widths[sheet] || Number(keyRow[2]) + (keyRow[1] ? 0 : offset) !== sheets[sheet].numbers[row]) return;
    const range = /^(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!\$?([A-Z]{1,3})(\$?\d+):\$?([A-Z]{1,3})(\$?\d+)$/iu;
    const first = range.exec(args[1] ?? "");
    if (!first) return;
    const sheetName = (m: RegExpExecArray) => (m[1]?.replaceAll("''","'") ?? m[2]).toLowerCase();
    const target = names.get(sheetName(first));
    if (target == null || target === sheet) return;
    const col = column(first[3]);
    let result: number;
    if (lookup[1].toUpperCase() === "VLOOKUP") {
      if (args.length !== 4 || !/^(false|0)$/i.test(args[3]) || !/^[1-9]\d*$/.test(args[2])) return;
      result = col + Number(args[2]) - 1;
      if (result > column(first[5])) return;
    } else {
      const other = range.exec(args[2] ?? "");
      if (args.length !== 3 || !other || sheetName(other) !== sheetName(first) ||
        first[4] !== other[4] || first[6] !== other[6] || column(first[5]) !== col || column(other[3]) !== column(other[5])) return;
      result = column(other[3]);
    }
    if (result >= widths[target]) return;
    const rows = resolveRows(first[4],first[6],offset,positions[target],budget);
    if (!rows) return;
    return {expression:"XLOOKUP(@0,@1,@2)",refs:[
      {sheet,col:keyCol,rows:[row-1]}, {sheet:target,col,rows}, {sheet:target,col:result,rows}
    ]};
  }
  const agg = /^(SUM|AVERAGE|MIN|MAX|COUNT)\(\s*([^()]+?)\s*\)$/i.exec(text.trim());
  const src = agg ? agg[2] : text.trim();
  const token = /(?:(?:'((?:[^']|'')+)'|([\p{L}\p{N}_.]+))!)?\$?([a-z]{1,3})(\$?[1-9]\d*)(?::\$?([a-z]{1,3})(\$?[1-9]\d*))?|\d+(?:\.\d+)?|[+*/()-]/iuy;
  const refs: Ref[] = [];
  let expr = "", depth = 0, operand = true;
  for (let i=0; i<src.length;) {
    if (/\s/.test(src[i])) { i++; continue; }
    if (agg && src[i]==="," && !operand) { expr+=","; operand=true; i++; continue; }
    token.lastIndex = i;
    const m = token.exec(src);
    if (!m) return;
    i = token.lastIndex;
    if (m[0] === "(" && operand) { depth++; expr += "("; continue; }
    if (m[0] === ")" && !operand && depth > 0) { depth--; expr += ")"; continue; }
    if (/^[+*/-]$/.test(m[0])) {
      if (operand && m[0] !== "-") return;
      operand = true; expr += m[0]; continue;
    }
    if (!operand) return;
    operand = false;
    if (!m[3]) { expr += m[0]; continue; }
    const name = m[1]?.replaceAll("''","'") ?? m[2];
    const target = name ? names.get(name.toLowerCase()) : sheet;
    const col = column(m[3]);
    if (target == null || col >= widths[target]) return;
    if (m[5] && (!agg || column(m[5]) !== col)) return;
    const rows = resolveRows(m[4],m[6] ?? m[4],offset,positions[target],budget);
    if (!rows || (target === sheet && (rows.length !== 1 || rows[0] !== row-1))) return;
    expr += "@" + refs.length;
    refs.push({sheet:target,col,rows});
  }
  if (depth || operand || !refs.length) return;
  if (agg) {
    if (expr!==refs.map((_,i)=>"@"+i).join(",")) return;
    if (refs.length>1) {
      const first = refs[0];
      if (first.sheet===sheet || refs.some(r=>r.sheet!==first.sheet || r.col!==first.col)) return;
      const rows = refs.flatMap(r=>r.rows);
      if (rows.length>1000 || new Set(rows).size!==rows.length) return;
      first.rows=rows;
      refs.length=1;
      expr="@0";
    }
  }
  return { expression: agg ? agg[1].toUpperCase()+"("+expr+")" : expr, refs };
}

// The extension identifies relation columns only. Read actual Excel coordinates
// from the cells so moved rows follow Excel's updates. Reject inconsistent data.
function readLinks(sheets:WorkbookSheet[], names:Map<string,number>, positions:Map<number,number>[]) {
  const relations = new Map<string,{sheet:number; col:number; target:number; rows:number[][]; single:boolean; inverse:number}>();
  for (const [sheet,s] of sheets.entries()) {
    const byCell = new Map(s.formulas.map(f=>[key(f.row,f.col),f]));
    for (const {col,target:name,single,inverse} of s.relations ?? []) {
      const target = names.get(name.toLowerCase());
      if (target==null || !Number.isInteger(col) || col<1 || col>=s.rows[0].length) continue;
      const prefix = "'"+name.replaceAll("'","''")+"'!A";
      const rows:number[][] = [];
      for (let i=1;i<s.rows.length;i++) {
        const f = byCell.get(key(i,col));
        if (!f && !s.rows[i][col]) { rows.push([]); continue; }
        if (!f || !f.text.startsWith('CONCATENATE("",') || !f.text.endsWith(")")) break;
        const refs = f.text.slice('CONCATENATE("",'.length,-1).split(',", ",');
        if (refs.length>1000 || (single && refs.length>1)) break;
        const indexes = refs.map(ref=>{
          if (!ref.startsWith(prefix) || !/^\d+$/.test(ref.slice(prefix.length))) return -1;
          return (positions[target].get(Number(ref.slice(prefix.length))+(f.rowOffset??0))??0)-1;
        });
        if (indexes.some(x=>x<0)) break;
        rows.push(indexes);
      }
      if (rows.length===s.rows.length-1) relations.set(key(sheet,col),{sheet,col,target,rows,single,inverse});
    }
  }
  for (const r of relations.values()) {
    const other = relations.get(key(r.target,r.inverse));
    if (!other || other.target!==r.sheet || other.inverse!==r.col) r.inverse=-1;
  }
  return relations;
}

export function planWorkbook(sheets: WorkbookSheet[]) {
  const names = new Map(sheets.map((s,i)=>[s.name.toLowerCase(),i]));
  const widths = sheets.map(s=>s.rows.reduce((w,r)=>Math.max(w,r.length),0));
  const positions = sheets.map(s=>new Map(s.numbers.map((n,i)=>[n,i])));
  if (names.size !== sheets.length || positions.some((p,i)=>p.size !== sheets[i].numbers.length))
    throw new TableError("工作表名称或行号重复，无法确定关联");
  const relations = readLinks(sheets,names,positions);
  const pending = new Map<string,Calculation>();
  const sources = new Set<string>();
  const budget = {left:100000};
  let total = 0;
  for (const [sheet,s] of sheets.entries()) {
    const groups = new Map<number,typeof s.formulas>();
    for (const f of s.formulas) {
      if (relations.has(key(sheet,f.col))) continue;
      total++;
      sources.add(key(sheet,f.col));
      if (!groups.has(f.col)) groups.set(f.col,[]);
      groups.get(f.col)!.push(f);
    }
    for (const [col,group] of groups) {
      // A formula column must never overwrite a manual value or fill a blank.
      if (group.length !== s.rows.length-1) continue;
      const calc: Calculation = {sheet,col,expression:"",refs:[],deps:new Set()};
      for (const [i,f] of group.entries()) {
        if (f.row !== i+1) break;
        const part = translate(f.text,sheet,f.row,sheets,f.rowOffset ?? 0,widths,names,positions,budget);
        if (!part || (i && (part.expression !== calc.expression || part.refs.some((r,j)=>
          r.sheet !== calc.refs[0][j]?.sheet || r.col !== calc.refs[0][j]?.col)))) break;
        calc.expression = part.expression;
        calc.refs.push(part.refs);
        for (const ref of part.refs) calc.deps.add(key(ref.sheet,ref.col));
      }
      if (calc.refs.length === group.length) pending.set(key(sheet,col),calc);
    }
  }
  // Topological order also excludes cycles and dependents of unsupported columns.
  const ready: Calculation[] = [], done = new Set<string>();
  for (let pass=0;pass<32 && pending.size;pass++) {
    const next = [...pending].filter(([,c])=>[...c.deps].every(d=>!sources.has(d)||done.has(d)));
    if (!next.length) break;
    for (const [id,c] of next) { ready.push(c); pending.delete(id); done.add(id); }
  }
  const linked = ready.reduce((n,c)=>n+c.refs.length,0);
  return { ready, relations, summary: { sheets:sheets.map(s=>s.name), linked, staticCells:total-linked } };
}

export function importWorkbook(svc: TablesService, base: string, sheets: WorkbookSheet[]) {
  if (!sheets.length || sheets.length > LIMITS.tables) throw new TableError("工作表数量超出范围");
  const {ready,relations,summary} = planWorkbook(sheets);
  const tables: TableMeta[] = [];
  try {
    for (const [i,s] of sheets.entries()) {
      const width = s.rows.reduce((max,r)=>Math.max(max,r.length),0);
      const header = Array.from({length:width},(_,i)=>s.rows[0][i]??"");
      const body = s.rows.slice(1).map(row=>row.map((v,j)=>relations.has(key(i,j)) ? "" : v));
      tables.push(svc.importNew(base+" - "+s.name,[header,...body],"",true));
    }
    const ids = tables.map(t=>svc.rowsOf(t.id).map(r=>r.id));
    const links = new Map<string,string>();
    for (const {sheet,col,target,rows,single,inverse} of relations.values()) {
      svc.restoreSheetLinks(tables[sheet],col,tables[target],single,inverse,rows.map(list=>list.map(n=>ids[target][n])));
      links.set(JSON.stringify([sheet,target,rows]),tables[sheet].columns[col].id);
    }
    for (const c of ready) {
      const t = tables[c.sheet];
      const expression = c.expression.replace(/@(\d+)/g,(_,index)=>{
        const ref = c.refs[0][Number(index)];
        const source = tables[ref.sheet].columns[ref.col];
        if (ref.sheet === c.sheet) return "{"+source.id+"}";
        const rows = c.refs.map(row=>row[Number(index)].rows);
        const signature = JSON.stringify([c.sheet,ref.sheet,rows]);
        let id = links.get(signature);
        if (!id) {
          const meta = svc.addColumn(t.id,{name:sheets[ref.sheet].name+" · 关联",type:"relation",
            target:{table:tables[ref.sheet].id},single:rows.every(r=>r.length===1),twoWay:false});
          const relation = meta.columns.at(-1)!.id;
          id = relation;
          links.set(signature,id);
          const updates = rows.map((list,i)=>({id:ids[c.sheet][i],values:{[relation]:list.map(n=>ids[ref.sheet][n])}}));
          svc.updateRows(t.id,updates,"import");
        }
        const lookup = "{"+id+"."+source.id+"}";
        // A direct lookup yields a list. Preserve numeric sorting and aggregation.
        if (c.expression === "@0") {
          if (source.type === "number") return "VALUE("+lookup+")";
          if (source.type === "text" || source.type === "select") return "CONCAT("+lookup+")";
        }
        return lookup;
      });
      if (expression.length>2000) throw new TableError("转换后的公式过长");
      tables[c.sheet] = svc.updateColumn(t.id,t.columns[c.col].id,{type:"formula",formula:expression});
    }
    return {tables:svc.groupSheets(base,tables,summary.sheets),summary};
  } catch (e) {
    for (const t of tables.reverse()) svc.deleteTable(t.id);
    throw e;
  }
}
