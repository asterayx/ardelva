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
  return {
    name:"company_search",
    description:"仅查询当前空间。用不同关键词补查证据，比较时分别核对各对象。可按文档 ID 分段读取原文。"+
      (analytics?"统计、交集和完整清单先用 analytics 列表发现分析表，再按字段查询。":""),
    schema:companySearchSchema(analytics),
    async read(args) {
      const text=typeof args.query==="string"?args.query.trim():"";
      if(!text || text.length>500)return "检索内容需要 1 至 500 个字";
      const a=typeof args.analytics==="string"?parseJSONObject(args.analytics):undefined;
      if(args.analytics!==undefined && (!analytics||!a||args.readId!==undefined))return "分析查询无效";
      if([args,a].some(v=>v && ((v.org!==undefined && v.org!==org) || (v.space!==undefined && v.space!==room) ||
          v.scope!==undefined || v.rooms!==undefined)))return "仅可查询当前空间";
      // No model-provided identity, policy, source versions or room selection.
      const result=await retrieve({text,readId:args.readId,offset:args.offset,analytics:a});
      if(!result)return "查询参数无效，请核对字段及查询限制";
      if(result.data!==undefined)return JSON.stringify(result.data);
      const {sources,partial}=result;
      return JSON.stringify({sources,partial});
    },
  };
}
