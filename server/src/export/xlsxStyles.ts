import {xmlEscape} from "./markdown";

export interface CellStyle {
  ink?:string; fill?:string; align?:"left"|"right"|"center";
  format?:{style?:"currency"|"percent"|"plain";symbol?:string;decimals?:number|null;grouping?:boolean};
}
function formatCode(f:CellStyle["format"]){
  if(!f)return "";
  const money=f.style==="currency",percent=f.style==="percent";
  if(!money&&!percent&&!f.grouping&&f.decimals==null)return "";
  const prefix=money?'"'+String(f.symbol||"¥").replace(/["\\\x00-\x1f]/g,"").slice(0,16)+'"':"";
  const d=f.decimals;
  const fraction=d==null?".##########":d>0?"."+"0".repeat(Math.min(15,d)):"";
  return prefix+((f.grouping??money)?"#,##0":"0")+fraction+(percent?"%":"");
}
export class ExcelStyles {
  private fonts=new Map<string,number>();
  private fills=new Map<string,number>();
  private formats=new Map<string,number>();
  private cells=new Map<string,number>();
  index({ink,fill,align,format}:CellStyle){
    function add(map:Map<string,number>,key:string,start:number){
      if(!key)return 0;
      if(!map.has(key))map.set(key,map.size+start);
      return map.get(key)!;
    }
    const rgb=(s?:string)=>s&&/^#[0-9a-f]{6}$/i.test(s)?"FF"+s.slice(1).toUpperCase():"";
    const fontId=add(this.fonts,rgb(ink),2),fillId=add(this.fills,rgb(fill),3);
    const numFmtId=add(this.formats,formatCode(format),164);
    const alignment=align&&["left","center","right"].includes(align)?'<alignment horizontal="'+align+'"/>':"";
    if(!fontId&&!fillId&&!numFmtId&&!alignment)return 0;
    return add(this.cells,`<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyAlignment="1">${alignment}</xf>`,2);
  }
  render(xml:string){
    function append(tag:string,map:Map<string,number>,entry:(s:string)=>string){
      xml=xml.replace(new RegExp('<'+tag+' count="(\\d+)">'),(_,n)=>'<'+tag+' count="'+(+n+map.size)+'">')
        .replace('</'+tag+'>',()=>Array.from(map.keys(),entry).join("")+'</'+tag+'>');
    }
    append("fonts",this.fonts,c=>`<font><sz val="11"/><color rgb="${c}"/><name val="Calibri"/></font>`);
    append("fills",this.fills,c=>`<fill><patternFill patternType="solid"><fgColor rgb="${c}"/><bgColor indexed="64"/></patternFill></fill>`);
    append("cellXfs",this.cells,s=>s);
    if(this.formats.size)xml=xml.replace("<fonts",()=>`<numFmts count="${this.formats.size}">`+
      Array.from(this.formats,([s,i])=>`<numFmt numFmtId="${i}" formatCode="${xmlEscape(s)}"/>`).join("")+"</numFmts><fonts");
    return xml;
  }
}
