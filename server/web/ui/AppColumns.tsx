import type { Binding, Scenario } from "../../src/apps/types";
import { t } from "../lib/i18n";

export interface AppSources {
  seq:number;
  tables:{
    id:string;name:string;
    views:{id:string;name:string;hidden:string[]}[];
    columns:{id:string;name:string;type:string}[];
  }[];
}

export function AppColumns({sources,id,view,scenario,fields,change}:{
  sources?:AppSources;id:string;view?:string;scenario?:Scenario;
  fields?:Binding["fields"];change:(fields:Binding["fields"])=>void;
}) {
  const table=sources?.tables.find(item=>item.id===id);
  if(!table || (scenario!=="leads" && scenario!=="quote"))return null;
  const hidden=table.views.find(v=>v.id===view)?.hidden;
  return <>{(["name","value"] as const).map(key=>{
    const number=key==="value" && scenario==="quote";
    const label=key==="name"?t("名称列"):number?t("价格列"):t("链接列");
    return <label className="field" key={key}>{label}
      <select className="input" value={fields?.[key]??""} onChange={e=>{
        const next={...fields};
        if(e.target.value)next[key]=e.target.value;
        else delete next[key];
        change(Object.keys(next).length?next:undefined);
      }}>
        <option value="">{t("按列名自动匹配")}</option>
        {table.columns.filter(c=>!hidden?.includes(c.id) && c.type===(number?"number":"text")).map(c=>
          <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </label>;
  })}</>;
}
