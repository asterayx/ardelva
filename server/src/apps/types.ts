export const customerLimit=300;

// The portable definition has no resource IDs, transcripts, executable code or grants.
export const fieldKinds = ["text", "number", "date", "multiline"] as const;
export const results = ["document", "table", "drafts", "pdf"] as const;
export interface Definition {
  scenario?: Scenario;
  name: string;
  inputs: { label: string; kind: typeof fieldKinds[number]; value: string }[];
  instructions: string;
  output: typeof results[number];
}
export interface Binding {
  id: string; name: string; seq: number; view?: string; rows: string[]; fields?: {name?:string;value?:string};
}
export interface SavedApp {
  id: string; version: number; definition: Definition; bindings: Binding[];
}
export interface Sources {
  questions: {conv: string; id: string}[];
  tables: Binding[];
  activities: {day: string; table: string; id: number}[];
}

export type AppRows = Record<string,string|number>[];
export interface AppRun {
  run: string;
  id: string;
  version: number;
  trial: boolean;
  started: number;
  status: "running" | "failed" | "done";
  text?: string;
  file?: { name:string; format:"pdf"|"md"; content:string };
  leads?: Lead[];
  conv?: string;
  appendIssue?:string;
  proposal?: { numericColumns?:string[]; seq?:number; target:string; name:string; rows:AppRows; token:string; committed:boolean };
}
export interface RunInput {
  run:string;
  id:string;
  version:number;
  trial:boolean;
  values:string[];
  lines?:QuoteLine[];
  search?:boolean;
}

export type Scenario = "quote"|"weekly"|"leads";
export interface QuoteLine { product:string; quantity:string; percent:string }
export interface Product { id:string; name:string; cents:number }
export interface Lead { name:string; url:string; draft:string; mixedLanguage?:boolean }

export function specialize(d:Definition, scenario?:Scenario, language="zh"):Definition {
  const {scenario:old,...base}=d;
  if(!scenario) return base;
  if(old===scenario)return d;
  const en=language==="en";
  const field=(label:string,kind:Definition["inputs"][number]["kind"]="text")=>({
    label,kind,value:d.inputs.find(f=>f.label===label && f.kind===kind)?.value??"",
  });
  if(scenario==="quote") return {...base,scenario,output:"pdf",inputs:[field(en?"Customer information":"客户信息","multiline")],
    instructions:en?"Use list prices and round each line to cents before adding the totals.":"读取目录价，每行按数量和成交比例计算，四舍五入到分后合计。"};
  if(scenario==="leads") return {...base,scenario,output:"drafts",
    inputs:(en?["Target market","Customer type","Email language","Product description"]:["目标市场","客户类型","邮件语言","产品介绍"]).map((label,i)=>field(label,i===3?"multiline":"text"))};
  const sections=d.inputs.filter(f=>f.kind==="multiline" && f.label!=="报告日期");
  return {...base,scenario,output:"document",inputs:[field(en?"Report date":"报告日期","date"),
    ...(sections.length?sections.slice(0,15):(en?["Progress","Risks and issues","Next week"]:["本周进展","风险与问题","下周计划"]).map(s=>field(s,"multiline")))]};
}

// No binding metadata, rows, default values or grants. Authors review free text before publishing.
export interface AppCopy {
  version:number;
  definition:Definition;
  tables:number;
}
