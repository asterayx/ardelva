import {validMerges,type Merge} from "./merges";
import {walkXML,type WorkbookSheet} from "../attach/office";
import type {TableMeta,TableRow,NumberFormat} from "./types";
import {paintLimit,type Paint,type PaintMap} from "./paint";
import {bodyRows,type ImportPlan} from "./importPlan";

function numberFormat(code:string):NumberFormat|undefined{
  const first=code.split(";")[0];
  const digits=first.match(/(?:#,##)?0(?:\.[0#]+)?/);
  if(!digits||/[yd]|[Ee][+-]|\//i.test(first.replace(/"[^"]*"/g,"")))return;
  const symbol=first.match(/"([^"]{1,4})"/)?.[1]??first.match(/[¥￥$€£]/)?.[0];
  const fraction=digits[0].split(".")[1]??"";
  return {style:first.includes("%")?"percent":symbol?"currency":"plain",grouping:digits[0].includes(","),
    decimals:fraction.includes("#")?null:Math.min(10,fraction.length),...(symbol?{symbol}:{})};
}
export function excelStyles(xml:string){
  const codes=new Map<number,string>([[1,"0"],[2,"0.00"],[3,"#,##0"],[4,"#,##0.00"],[9,"0%"],[10,"0.00%"]]);
  const inks:string[]=[],fills:string[]=[],styles:{paint:Paint;format?:NumberFormat}[]=[];
  let section="";
  walkXML(xml,{
    start(name,a){
      if(name==="numFmt")codes.set(+a.numFmtId,a.formatCode??"");
      if(["fonts","fills","cellXfs"].includes(name))section=name;
      if(section==="fonts"&&name==="font")inks.push("");
      if(section==="fills"&&name==="fill")fills.push("");
      if(/^(?:[0-9a-f]{2})?[0-9a-f]{6}$/i.test(a.rgb)){
        if(section==="fonts"&&name==="color")inks[inks.length-1]="#"+a.rgb.slice(-6);
        if(section==="fills"&&name==="fgColor")fills[fills.length-1]="#"+a.rgb.slice(-6);
      }
      if(section!=="cellXfs")return;
      if(name==="xf"){
        const ink=inks[+a.fontId],fill=fills[+a.fillId];
        styles.push({paint:{...(ink?{ink}:{}),...(fill?{fill}:{})},format:numberFormat(codes.get(+a.numFmtId)??"")});
      }
      if(name==="alignment"&&styles.length&&["left","right","center"].includes(a.horizontal))
        styles.at(-1)!.paint.align=a.horizontal as Paint["align"];
    },
    end(name){if(name===section)section=""}
  });
  return styles;
}

export function mergedRows(s?:WorkbookSheet){
  if(!s?.merges?.length)return;
  const included=new Set<number>();
  for(const m of s.merges)for(let i=m.top;i<=m.bottom;i++)included.add(i);
  return new Set(s.rows.filter((_,i)=>included.has(s.numbers[i])));
}

// Project imported coordinates onto stable IDs only after row/column selection.
export function excelAppearance(t:TableMeta,rows:TableRow[],s:WorkbookSheet,plan?:ImportPlan){
  const info=s.appearance;
  if(!info&&!s.merges?.length)return t;
  const data=plan?bodyRows(s.rows,plan.headerRow,plan.skipRows,plan.skipWhen,mergedRows(s)):s.rows.slice(1);
  const source=plan?.columns.filter(c=>c.keep);
  const widths:Record<string,number>={},paint:PaintMap={};
  let count=0;
  const columns=t.columns.map((c,i)=>{
    const x=(source?.[i]?.source??i)+(s.left??0);
    const w=info?.widths[x];
    if(w)widths[c.id]=w;
    let format:NumberFormat|undefined;
    const paints=new Map<string,{p:Paint;ids:string[]}>();
    for(let j=0;j<rows.length;j++){
      const style=info?.cells.get(data[j])?.get(x);
      if(!style)continue;
      format??=style.format;
      if(!Object.keys(style.paint).length)continue;
      const key=JSON.stringify(style.paint);
      if(!paints.has(key))paints.set(key,{p:style.paint,ids:[]});
      paints.get(key)!.ids.push(rows[j].id);
    }
    for(const {p,ids} of paints.values()){
      if(ids.length===rows.length&&count<paintLimit){paint["c/"+c.id]=p;count++}
      else for(const id of ids)if(count<paintLimit){paint["s/"+id+"/"+c.id]=p;count++}
    }
    return format&&(c.type==="formula"||c.type==="number")?{...c,format}:c;
  });
  const merges:Merge[]=[];
  if(s.merges?.length){
    const physical=new Map(s.rows.map((r,i)=>[r,s.numbers[i]]));
    const byRow=new Map(data.map((r,i)=>[physical.get(r),rows[i]?.id]));
    const byCol=new Map(columns.map((c,i)=>[(source?.[i]?.source??i)+(s.left??0),c.id]));
    for(const m of s.merges){
      const r:string[]=[],c:string[]=[];
      for(let y=m.top;y<=m.bottom;y++){const id=byRow.get(y);if(id)r.push(id)}
      for(let x=m.left;x<=m.right;x++){const id=byCol.get(x);if(id)c.push(id)}
      if(r.length===m.bottom-m.top+1&&c.length===m.right-m.left+1)merges.push({rows:r,columns:c});
    }
  }
  const regions=merges.length&&validMerges(merges)?{merges}:{};
  return {...t,columns,views:t.views.map((v,i)=>i?v:{...v,...regions,...(count?{paint}:{}),...(Object.keys(widths).length?{widths}:{})})};
}
