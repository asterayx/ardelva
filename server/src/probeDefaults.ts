import { type AssistDeps, speak, transcribe } from "./assist";
import { DEFAULT_SEARCH_MCP } from "./defaults";
import { completeText } from "./llm";
import { EmbeddingClient, RerankClient } from "./memory/retrieval";
import { emptyConfig } from "./protocol";
import { roles, roleOf, type Plan, type Role } from "./serverDefaults";
import { MCPClient } from "./tools/mcp";
import { webSearch } from "./tools/search";
import { extractPage } from "./tools/web";

// Test the server binding even when the admin has selected a personal provider.
// Do not send personal context, reuse private MCP headers or reflect upstream errors.
export async function probeDefault(plan:Plan, raw:string, req:Request) {
  const role = raw as Role;
  const svc = plan.services.find(s=>roleOf(s)===role);
  const free = role==="search" && plan.free;
  if (!roles.includes(role) || !(role==="chat" ? plan.provider : svc || free))
    return Response.json({error:"未配置服务"},{status:404});
  const started = Date.now();
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30000)]);
  const key = plan.keys[role] ?? "";
  const deps:AssistDeps = {
    config:()=>({...emptyConfig(),services:svc?[svc]:[]}),
    secret:async()=>key, speechHints:()=>[], speechFixes:()=>[], readBlob:async()=>null, timeZone:()=>"UTC",
  };
  const result = (ok:boolean, details:Record<string,unknown>={}) =>
    Response.json({ok,role,ms:Date.now()-started,...details},{headers:{"cache-control":"no-store"}});
  const query = "What is the IANA example domain example.com?";
  try {
    if (free) {
      const checks = await Promise.all(DEFAULT_SEARCH_MCP.map(async (server,i)=>{
        try {
          const client = new MCPClient(server,"");
          const answer = i===0 ? await client.callTool("web_search",{objective:query,search_queries:[query]},signal)
            : await client.callTool("web_search_exa",{query,numResults:2},signal);
          return !answer.isError && /https?:\/\//.test(answer.text);
        } catch { return false; }
      }));
      return result(checks.every(Boolean),{parallel:checks[0],exa:checks[1]});
    }
    if (role==="chat") return result(!!(await completeText(plan.provider!,key,"Reply briefly.","Reply only OK.",signal,"low")).trim());
    if (!svc) return result(false);
    switch (role) {
      case "search": return result((await webSearch(svc,key,query,2,signal)).hits.some(x=>!!x.url));
      case "extract": return result(!!(await extractPage(new URL("https://example.com/"),svc,key,signal)).content.trim());
      case "embedding": {
        const [v]=await new EmbeddingClient(svc,key).embed(["example"],false,signal);
        return result(!!v?.length && v.every(Number.isFinite) && v.some(n=>n!==0) &&
          (!svc.dimensions || svc.dimensions===v.length),{dimensions:v?.length});
      }
      case "rerank": {
        const scores=await new RerankClient(svc,key).rerank("apple",["apple","train"],2,signal);
        return result(scores.length===2 && scores.every(x=>Number.isFinite(x.score)));
      }
      case "speech": {
        const type=req.headers.get("content-type")?.split(";")[0] ?? "";
        if (!type.startsWith("audio/")) return result(false);
        const bytes=new Uint8Array(await req.arrayBuffer());
        if (!bytes.length || bytes.length>5*1024*1024) return result(false);
        return result(!!(await transcribe(deps,bytes,type,svc.id,signal)).trim());
      }
      case "tts": {
        if (svc.kind==="appleTTS") return result(false,{deviceOnly:true});
        const audio=await speak(deps,{text:"Hello",serviceId:svc.id},signal);
        return result(audio.ok && /^audio\//.test(audio.headers.get("content-type")??"") && (await audio.arrayBuffer()).byteLength>0);
      }
    }
  } catch { return result(false); }
}
