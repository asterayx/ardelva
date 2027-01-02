// The prefix travels with the user message, including retries and offline drafts.
// Never derive a scope from model arguments, a prior turn or a retrieved passage.
import type { ChatMessage } from "../protocol";
import { ciQuestion } from "./ciQuestion";
import catalog from "./knowledgeCatalog.json";


export type PackScope = { mode:"personal"|"public"|"auto"|"selected"; ids:string[]; question:string };
export type ReadingPack = { id:string; name:string; zh:string; example:string; readmeId?:string; entries:{source:string; sourceName?:string; id:string; title:string}[] };
const domains:Record<string,RegExp> = {
  "01": /企业管理|绩效|招聘|入职|团队管理|管理手册|管理制度|gitlab|onboarding|hiring|management/i,
  "02": /法规|合规|劳动法|劳动合同|法律|著作权|专利法|个人信息保护|民法典|compliance|regulation/i,
  "03": /企业运营|订单|库存|采购|销售流程|物料|供应链|erpnext|inventory|supply chain/i,
  "04": /商业分析|交易记录|客单价|零售|退货率|复购|retail|transactions/i,
  "05": /财务|投研|财报|资产负债|研发投入|现金流|营收|英伟达|利润表|\b(sec|nvda|nvidia|10-k|xbrl|earnings)\b/i,
  "06": /全球市场|世界银行|国内生产总值|人均收入|通胀|\b(gdp|wdi|world bank|inflation)\b/i,
  "07": /代码审查|系统工程|软件工程|工程统计|产品研发|架构设计|敏捷开发|azure|nasa|nist|code review|engineering/i,
  "08": /易学|卦|占筮|易经|周易|易隐|易隱|纳甲|六爻|卜筮|易林|i ching|hexagram/i,
  "09": /古典文学|诗|詩|宋词|宋詞|词牌|詞牌|唐代|李白|杜甫|史记|史記|论语|論語|孟子|楚辞|资治通鉴|poetry|confucius/i,
  "10": /地理|旅行|旅游|行程|遗产|景点|时区|经纬度|heritage|unesco|itinerary|travel/i,
  "11": /食品|食物|营养|膳食|蛋白质|热量|千卡|维生素|碳水|usda|nutrition|protein|calories/i,
};

export function packScope(text:string): PackScope | undefined {
  let question=text.trimStart();
  if (!question.startsWith("@")) return;
  const mode = /^@(个人库|公共库|自动匹配|personal|public|auto)(?=[\s:：]|$)/i.exec(question);
  if (mode) {
    const token=mode[1].toLowerCase();
    return {mode: ["个人库","personal"].includes(token)?"personal":["公共库","public"].includes(token)?"public":"auto",
      ids:[],question:question.slice(mode[0].length).replace(/^[\s:：]+/,"")};
  }
  const ids=new Set<string>();
  while(question.startsWith("@")){
    const match=catalog.categories.find(c=>[c.zh,"P"+c.id,c.name].some(label=>{
      const end=label.length+1;
      if(question.slice(1,end).toLowerCase()!==label.toLowerCase() || !/^[\s:：@,，]/.test(question.slice(end)+" "))return false;
      question=question.slice(end).replace(/^[\s:：,，]+/,"");
      return true;
    }));
    if(!match)break;
    ids.add(match.id);
  }
  if(ids.size)return {mode:"selected",ids:[...ids],question};
}

// Daily chat can carry an automatic journal reference. It is still a daily
// question, unlike an explicit request about an editor selection or a table.
export function dailyPackScope(message: Pick<ChatMessage,"text"|"context"> | null | undefined, trigger:string | undefined) {
  if (trigger !== "user" || !message) return;
  const c=message.context;
  if (c && (c.source!=="home" || (c.output && c.output!=="answer") || c.local || c.folder || c.table ||
    c.anchor || c.selection || c.files?.length || c.chats)) return;
  // Web sync pins the automatic journal via x-ardelva-revisions. The normal
  // version checks still apply. Any other pinned source is an editor request.
  if (c?.revisions && Object.keys(c.revisions).some(id => id !== c.note?.id)) return;
  return packScope(message.text);
}

export function resolvePacks(request:PackScope, installed:ReadingPack[]){
  if(request.mode==="personal")return [];
  const matches=installed.filter(p=>request.mode==="public" || (request.mode==="auto"
    ? (p.id==="09" && !!ciQuestion(request.question)) || domains[p.id]?.test(request.question) || request.question.includes(p.zh)
    : request.ids.includes(p.id)));
  if(!matches.length || (request.mode==="selected" && matches.length!==request.ids.length))
    throw new Error(request.mode==="auto" ? "没有匹配到已安装的知识包，请指定知识包后重试。" : "所选知识包未安装或不可访问。");
  return matches;
}
