import { aggregateHelp, analyticsPlan, isForm } from "./analyticsPlan";
import type { ReadTool } from "../llm/readLoop";
import { companySearchSchema } from "./assistantSearch";
import { parseJSONObject } from "../llm/core";
import type { Passage } from "./knowledge";

export type EvidencePassage = Passage & {snapshot?:import("./knowledgeHistoryTypes").SnapshotProof};
export type SpaceEvidence = {
  sources:EvidencePassage[];
  data?:unknown;
  listing?:boolean;
  methods?:string[];
  partial?:boolean;
};

export function spaceReadTool(org:string,room:string,analytics:boolean,
    retrieve:(input:Record<string,unknown>)=>Promise<SpaceEvidence | undefined>):ReadTool {
  // Request-local fingerprints only. No cached data or permissions.
  const seen=new Set<string>();
  let failures=0;
  return {
    stalled:()=>failures>=2,
    name:"company_search",
    description:"仅查询当前空间。用不同关键词补查证据，比较时分别核对各对象。可按文档 ID 分段读取原文。"+
      (analytics?"统计、交集和完整清单先用 analytics 列表发现分析表，再按字段查询。":""),
    schema:companySearchSchema(analytics,aggregateHelp),
    async read(args,origin) {
      // The daily pack prompt preloads its table directory. Its first explicit
      // model lookup still has to execute with the caller's current permissions.
      if(!origin)failures++;
      const a=typeof args.analytics==="string"?parseJSONObject(args.analytics):isForm(args.analytics)?args.analytics:undefined;
      // A structured table request already describes the lookup. Its label
      // never becomes a keyword search or a replacement for filters.
      const text=(typeof args.query==="string"?args.query.trim():"") ||
        (a && (args.query==null || typeof args.query==="string")?"分析表查询":"");
      if(!text || text.length>500)return "检索内容需要 1 至 500 个字";
      if(args.analytics!==undefined && (!analytics||!a||args.readId!==undefined))return "分析查询无效";
      if([args,a].some(v=>v && ((v.org!==undefined && v.org!==org) || (v.space!==undefined && v.space!==room) ||
          v.scope!==undefined || v.rooms!==undefined)))return "仅可查询当前空间";
      const plan=a?analyticsPlan(a):undefined;
      if(typeof plan==="string")return plan;
      const fingerprint=JSON.stringify(plan??(args.readId!==undefined ? {readId:args.readId,offset:args.offset??0} : {text}));
      if(seen.has(fingerprint))return "本轮已经尝试过相同查询。请使用已有结果或修正参数，不要重复提交。";
      if(!origin)seen.add(fingerprint);
      // No model-provided identity, policy, source versions or room selection.
      const result=await retrieve({text,readId:args.readId,offset:args.offset,analytics:plan});
      if(!result)return plan?"分析查询未执行。核对字段类型、筛选值和查询限制，保留原口径。"+aggregateHelp+
        '交集示例（请换成实际字段） {"filters":[{"column":"person","op":"in","value":["A","B"]}],"groupBy":["item"],"metrics":[{"fn":"count_distinct","columnId":"person","id":"people"}],"sorts":[{"column":"people","desc":true}]}。不可用 having。':"查询参数无效，请核对字段及查询限制";
      failures=0;
      if(result.data!==undefined)return JSON.stringify(result.data);
      const {sources,partial}=result;
      return JSON.stringify({sources,partial});
    },
  };
}
