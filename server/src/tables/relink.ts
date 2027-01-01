import {rewriteRefs} from "./formula";
import type {TableMeta} from "./types";

// Old deletes removed relation columns, but imported formulas still carry their
// stable IDs. Never infer a destination from labels, sheet order or cell text.
export function missingSheetLinks(sheet:TableMeta,siblings:TableMeta[]) {
  const refs=new Map<string,{fields:Set<string>;range?:string;conflict?:boolean}>();
  for(const c of sheet.columns){
    if(c.type!=="formula" || !c.formula)continue;
    const lookup=/^XLOOKUP\(\{(c[a-z0-9]{6})\},\{(c[a-z0-9]{6})\.(c[a-z0-9]{6})\},\{\2\.(c[a-z0-9]{6})\}\)$/i.exec(c.formula);
    rewriteRefs(c.formula,ref=>{
      const pair=/^(c[a-z0-9]{6})\.(c[a-z0-9]{6})$/.exec(ref);
      if(!pair || sheet.columns.some(x=>x.id===pair[1]))return ref;
      const [,id,field]=pair;
      if(!refs.has(id))refs.set(id,{fields:new Set()});
      const group=refs.get(id)!;
      group.fields.add(field);
      // Only a matching validation source supports a whole-column lookup.
      // A fixed list of row IDs, if available, takes precedence.
      if(lookup && lookup[2]===id){
        const range=sheet.columns.find(x=>x.id===lookup[1])?.choiceRange;
        if(range){
          if(range.column!==lookup[3] || (group.range && group.range!==range.table))group.conflict=true;
          group.range=range.table;
        }
      }
      return ref;
    });
  }
  const links=[];
  for(const [id,ref] of refs){
    if(ref.conflict)continue;
    const targets=siblings.filter(t=>t.id!==sheet.id && (!ref.range || ref.range===t.id) &&
      [...ref.fields].every(field=>t.columns.some(c=>c.id===field)));
    if(targets.length===1)links.push({id,target:targets[0],range:!!ref.range});
  }
  return links;
}
