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

const QUOTE_NAME_RE = /^(产品名称|产品名|产品|商品名称|名称|product|product name|name)$/i;
const QUOTE_PRICE_RE = /^(目录价|单价|价格|售价|list price|price)$/i;
const LEADS_NAME_RE = /^(客户名称|客户名|公司名称|公司|客户|名称|组织名称|组织|organization|organisation|customer name|company name|company|name)$/i;
const LEADS_URL_RE = /^(来源链接|来源|网站|网址|官网|url|website|source|source url)$/i;

export function AppColumns({sources,id,view,scenario,fields,change}:{
  sources?:AppSources;id:string;view?:string;scenario?:Scenario;
  fields?:Binding["fields"];change:(fields:Binding["fields"])=>void;
}) {
  const table=sources?.tables.find(item=>item.id===id);
  if(!table || (scenario!=="leads" && scenario!=="quote"))return null;
  const hidden=table.views.find(v=>v.id===view)?.hidden;
  const visible=table.columns.filter(c=>!hidden?.includes(c.id));
  const textCols=visible.filter(c=>c.type==="text");
  const numCols=visible.filter(c=>c.type==="number");
  let warning = "";
  if (scenario === "quote") {
    const nameCol = fields?.name ? textCols.find(c => c.id === fields.name) : textCols.find(c => QUOTE_NAME_RE.test(c.name));
    const priceCol = fields?.value ? numCols.find(c => c.id === fields.value) : numCols.find(c => QUOTE_PRICE_RE.test(c.name));
    if (!nameCol || !priceCol) {
      warning = !textCols.length || !numCols.length
        ? t("当前表缺少可见的名称（文本）或目录价（数字）列，请先在表格中添加或取消隐藏，或改绑其他表格。")
        : t("未能按列名自动匹配名称列或价格列，请在上方手动指定。");
    }
  } else if (scenario === "leads") {
    const nameCol = fields?.name ? textCols.find(c => c.id === fields.name) : textCols.find(c => LEADS_NAME_RE.test(c.name));
    const urlCol = fields?.value ? textCols.find(c => c.id === fields.value) : textCols.find(c => LEADS_URL_RE.test(c.name));
    if (textCols.length < 2) {
      warning = t("当前表缺少可见的客户名称和来源链接文本列，请先在表格中添加或取消隐藏，或改绑其他表格。");
    } else if (nameCol && urlCol && nameCol.id === urlCol.id) {
      warning = t("名称列和链接列不能选择同一列，请重新选择。");
    } else if (!nameCol || !urlCol) {
      warning = t("未能按列名自动匹配客户名称列或来源链接列，请在上方手动指定。");
    }
  }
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
        {visible.filter(c=>c.type===(number?"number":"text")).map(c=>
          <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </label>;
  })}
  {warning && <p className="error-text" role="alert">{warning}</p>}
  </>;
}

