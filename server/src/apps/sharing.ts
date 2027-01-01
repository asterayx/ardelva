import { AppError, check, definition, type LightApps } from "./index";
import { catalog, customerColumns } from "./cases";
import type { AppCopy, Binding, SavedApp } from "./types";
import type { TablesService } from "../tables";

// Free text is deliberately shown verbatim in the preview. Block likely credentials and
// contacts rather than publishing a truncated secret or silently changing instructions.
const sensitive = /https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<![a-z0-9_-])(?:\d[ .()-]?){8,}\d(?![a-z0-9_-])|\b(?:sk-|gh[pousr]_|xox[baprs]-|AKIA)[\w-]{6,}|\bBearer\s+\S+|(?:api[_ -]?key|password|secret|token|密码|令牌|密钥)\s*[:=：]|-----BEGIN |[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i;

export function exportCopy(app:SavedApp):AppCopy {
  return portableCopy(app,app.bindings.length);
}

// A device may supply a definition, never a trusted author, resource or grant.
export function deviceCopy(source:string,value:unknown):AppCopy {
  const copy=value as AppCopy;
  check(/^[a-f0-9-]{36}$/i.test(source) && copy && Number.isSafeInteger(copy.version) && copy.version>=1 &&
    Number.isInteger(copy.tables) && copy.tables>=0 && copy.tables<=10);
  const d=definition(copy.definition);
  if(d.scenario==="quote" || d.scenario==="leads")check(copy.tables===1,"请绑定一张表格");
  return portableCopy({id:source,version:copy.version,definition:d,bindings:[]},copy.tables);
}

function portableCopy(app:SavedApp,count:number):AppCopy {
  const d=definition(app.definition);
  const ids=[app.id,...app.bindings.flatMap(b=>[b.id,b.view,b.fields?.name,b.fields?.value,...b.rows])]
    .filter((s):s is string=>!!s).sort((a,b)=>b.length-a.length);
  // Keep labels intact. Only redact longer references in instructions, never
  // short words such as 客户 or 德语. The author reviews the resulting text.
  const terms=[...app.bindings.map(b=>b.name),...d.inputs.map(f=>f.value.trim())]
    .filter(s=>s.length>=4).sort((a,b)=>b.length-a.length);
  function clean(value:string, field:string, instructions=false) {
    for(const id of ids)value=value.replaceAll(id,"〔已隐藏〕");
    if(instructions)for(const term of terms){
      value=value.replaceAll(term,(_,offset:number)=>{
        const adjacent=(value[offset-1]??"")+(value[offset+term.length]??"");
        return /[a-z0-9]/i.test(adjacent)?term:"〔已隐藏〕";
      });
    }
    // Preserve offsets without echoing a possible secret in the error.
    const scan=value.normalize("NFKC").replace(
      /\b\d{4}-\d{2}-\d{2}\b|\b(?:GB\/T|ISO|IEC)\s*\d{3,6}[-:]\d{4}\b|\btoken\s*[:：]\s*(?:无|none)(?=$|[\s,，。;；])/gi,
      match=>" ".repeat(match.length));
    const hit=sensitive.exec(scan) ?? [...scan.matchAll(/[a-z0-9_-]{32,}/gi)]
      .find(m=>!/^[a-z]+(?:_[a-z]+)+$/i.test(m[0]));
    if(hit)throw new AppError("分享内容可能含有联系方式、链接或凭证，请检查"+field+"第 "+(hit.index+1)+" 个字符附近");
    return value;
  }
  const portable=definition({
    scenario:d.scenario,output:d.output,name:clean(d.name,"应用名称"),instructions:clean(d.instructions,"执行说明",true),
    inputs:d.inputs.map((f,i)=>({label:clean(f.label,"参数名 "+(i+1)+" "),kind:f.kind,value:""})),
  });
  return {version:app.version,definition:portable,tables:d.scenario==="weekly"?0:count};
}

export function installCopy(apps:LightApps,tables:TablesService,copy:AppCopy,refs:(Pick<Binding,"id"|"view"|"seq"|"fields"> & {rows?:string[]})[]) {
  const def=definition(copy.definition);
  check(def.inputs.every(f=>!f.value) && Array.isArray(refs) && refs.length===copy.tables && refs.length<=10,
    "请为每项资料选择自己的表格和视图");
  const bindings=refs.map(ref=>{
    check(ref && typeof ref.id==="string" && typeof ref.view==="string" && Number.isSafeInteger(ref.seq)
      && (!ref.rows || (Array.isArray(ref.rows) && !ref.rows.length)));
    const table=tables.get(ref.id);
    check(table && table.views.some(v=>v.id===ref.view) && tables.matchesSource({id:table.id,name:table.name,view:ref.view,seq:ref.seq,rows:[]}),
      "绑定已失效，请重新选择自己的表格和视图",409);
    const b={id:table.id,name:table.name,view:ref.view,rows:[],seq:ref.seq,fields:ref.fields};
    if(def.scenario==="quote")catalog(tables,b);
    else if(def.scenario==="leads")customerColumns(tables,b);
    else check(tables.query(b.id,{view:b.view,limit:1}).total<=100,"当前视图超过 100 行，请缩小范围");
    return b;
  });
  return apps.save({definition:def,bindings});
}
