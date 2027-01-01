import { localAI, type LocalCatalog, type LocalService } from "../localModels";
import { serverDefaults } from "../serverDefaults";
import type { Env } from "../types";
import { internalBases } from "./libraryPolicy";

// Only advertise explicitly configured local inference routes. Never serialize
// the plan, its headers or its credentials, or probe arbitrary internal URLs.
export function localCatalog(env: Env): LocalCatalog | undefined {
  if (env.SELFHOSTED !== "1") return;
  const ai=localAI(env), allowed=internalBases(env);
  const visible=(url:string)=>!allowed || allowed.includes(url);
  const chat=ai && visible(ai.baseURL)
    ? ai.chat.map(({name,id})=>({name,model:id,baseURL:ai.baseURL})) : [];
  const services:LocalService[]=[];
  for (const item of serverDefaults(env)?.services ?? []) {
    const {name,kind,baseURL,model,dimensions,qwenTemplate,language,realtime,voice}=item;
    if (!model || !baseURL || !visible(baseURL)) continue;
    if (baseURL!==ai?.baseURL && !/^(127(?:\.\d+){3}$|localhost$|\[::1\]$)/.test(new URL(baseURL).hostname)) continue;
    services.push({name,kind,baseURL,model,dimensions,qwenTemplate,language,realtime,voice});
  }
  return {chat,services};
}
