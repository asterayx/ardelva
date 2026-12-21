import { check, definition, type LightApps } from "./index";
import { catalog, customerColumns } from "./cases";
import type { AppCopy, Binding, SavedApp } from "./types";
import type { TablesService } from "../tables";

// Free text is deliberately shown verbatim in the preview. Block likely credentials and
// contacts rather than publishing a truncated secret or silently changing instructions.
const sensitive = /https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\d[ .()-]?){9,}|\b(?:sk-|gh[pousr]_|xox[baprs]-|AKIA)[\w-]{6,}|\bBearer\s+\S+|(?:api[_ -]?key|password|secret|token|密码|令牌|密钥)\s*[:=：]|-----BEGIN |[a-z0-9_-]{32,}|[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/i;

export function exportCopy(app:SavedApp):AppCopy {
  const d=definition(app.definition);
  const ids=[app.id,...app.bindings.flatMap(b=>[b.id,b.view,...b.rows])]
    .filter((s):s is string=>!!s).sort((a,b)=>b.length-a.length);
  // Keep labels intact. Only redact longer references in instructions, never
  // short words such as 客户 or 德语. The author reviews the resulting text.
  const terms=[...app.bindings.map(b=>b.name),...d.inputs.map(f=>f.value.trim())]
    .filter(s=>s.length>=4).sort((a,b)=>b.length-a.length);
  function clean(value:string, instructions=false) {
    for(const id of ids)value=value.replaceAll(id,"〔已隐藏〕");
    if(instructions)for(const term of terms){
      value=value.replaceAll(term,(_,offset:number)=>{
        const adjacent=(value[offset-1]??"")+(value[offset+term.length]??"");
        return /[a-z0-9]/i.test(adjacent)?term:"〔已隐藏〕";
      });
    }
    check(!sensitive.test(value.normalize("NFKC")),"分享内容可能含有联系方式、链接或凭证，请先修改应用名称、参数名或执行说明");
    return value;
  }
  const portable=definition({
    scenario:d.scenario,output:d.output,name:clean(d.name),instructions:clean(d.instructions,true),
    inputs:d.inputs.map(f=>({label:clean(f.label),kind:f.kind,value:""})),
  });
  return {version:app.version,definition:portable,tables:d.scenario==="weekly"?0:app.bindings.length};
}

export function installCopy(apps:LightApps,tables:TablesService,copy:AppCopy,refs:(Pick<Binding,"id"|"view"|"seq"> & {rows?:string[]})[]) {
  const def=definition(copy.definition);
  check(def.inputs.every(f=>!f.value) && Array.isArray(refs) && refs.length===copy.tables && refs.length<=10,
    "请为每项资料选择自己的表格和视图");
  const bindings=refs.map(ref=>{
    check(ref && typeof ref.id==="string" && typeof ref.view==="string" && Number.isSafeInteger(ref.seq)
      && (!ref.rows || (Array.isArray(ref.rows) && !ref.rows.length)));
    const table=tables.get(ref.id);
    check(table && table.views.some(v=>v.id===ref.view) && tables.matchesSource({id:table.id,name:table.name,view:ref.view,seq:ref.seq,rows:[]}),
      "绑定已失效，请重新选择自己的表格和视图",409);
    const b={id:table.id,name:table.name,view:ref.view,rows:[],seq:ref.seq};
    if(def.scenario==="quote")catalog(tables,b);
    else if(def.scenario==="leads")customerColumns(tables,b);
    else check(tables.query(b.id,{view:b.view,limit:1}).total<=100,"当前视图超过 100 行，请缩小范围");
    return b;
  });
  return apps.save({definition:def,bindings});
}
