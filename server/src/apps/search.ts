import { DEFAULT_SEARCH_MCP, defaultSearchMCPEnabled, usesDefaultSearch } from "../defaults";
import type { UserConfig, ServiceConfig } from "../protocol";
import { getCachedMCPClient } from "../tools/parallel";
import { webSearch, type SearchHit } from "../tools/search";
import { fetchSignal, pickService } from "../tools/util";
import { AppError, check } from "./index";

// Only the fixed search endpoints are eligible. Never dispatch a model-selected
// tool, send the query to a second provider on failure, or bypass MCP approval.
export async function searchLeads(cfg:UserConfig, query:string,
  env:{SERVER_DEFAULTS?:string;DEFAULT_SEARCH_MCP?:string;DEFAULT_EXA_API_KEY?:string}, restricted:boolean,
  secret:(key:string)=>Promise<string>, signal?:AbortSignal):Promise<SearchHit[]> {
  check(!cfg.settings.disabledBuiltins?.includes("search"),"网页搜索已关闭",403);
  const service=usesDefaultSearch(cfg) ? undefined : pickService(cfg,"search");
  try {
    if(service)return (await webSearch(service,await secret("service."+service.id),query,10,signal)).hits;
    check(!restricted && defaultSearchMCPEnabled(env) && usesDefaultSearch(cfg),"请先在设置中配置网页搜索服务",409);
    const preset=DEFAULT_SEARCH_MCP.map(d=>cfg.mcpServers.find(s=>
      s.id===d.id && s.url===d.url && s.enabled && !s.requiresApproval)).find(Boolean);
    check(preset,"请先在设置中配置网页搜索服务",409);
    const key=env.SERVER_DEFAULTS ? undefined : env.DEFAULT_EXA_API_KEY?.trim();
    const parallel=preset.id===DEFAULT_SEARCH_MCP[0].id;
    if(parallel || key){
      const config:ServiceConfig={id:preset.id,name:preset.name,kind:parallel?"parallelSearch":"exa",
        baseURL:"",model:"",language:"",extraHeaders:parallel?preset.headers:""};
      return (await webSearch(config,parallel?await secret("mcp."+preset.id):key!,query,10,signal)).hits;
    }
    const client=await getCachedMCPClient(preset,await secret("mcp."+preset.id));
    const result=await client.callTool("web_search_exa",{query,numResults:10},fetchSignal(signal,30000));
    if(result.isError)throw Error();
    const hits:SearchHit[]=[];
    for(const block of result.text.split(/(?=^Title: )/m)){
      const match=block.match(/^Title: (.*)\r?\nURL: (https?:\/\/\S+)\r?\n([\s\S]*)/);
      if(match)hits.push({title:match[1],url:match[2],snippet:match[3].slice(0,1600)});
      if(hits.length===10)break;
    }
    return hits;
  } catch(e) {
    if(e instanceof AppError)throw e;
    throw new AppError("网页搜索失败，请检查服务配置后重试",502);
  }
}
