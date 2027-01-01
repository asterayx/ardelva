import { defaultConfig, defaultModelsFromEnv, defaultSearchMCPEnabled, DEFAULT_SEARCH_MCP, isDefaultSearchMCP } from "../defaults";
import { serverDefaults } from "../serverDefaults";
import { serviceCategory, type Provider, type ServiceConfig } from "../protocol";
import type { Env } from "../types";
import { communityRoles, type CommunityModes, type CommunityRole, type OrgConfig } from "./model";
import { teamServices } from "./teamServices";
import { orgAllows } from "./libraryPolicy";

export const inheritedID = (id: string) => id.toLowerCase().startsWith("community-server-");

export function initialModes(stored: OrgConfig): CommunityModes {
  // Existing installations keep their explicit destinations, including blocked ones.
  const modes: CommunityModes = {chat:"server",speech:"server",embedding:"server",rerank:"server",search:"server",extract:"server"};
  if (stored.providers.length) modes.chat="custom";
  for (const service of stored.services) {
    const role = serviceCategory[service.kind];
    if (role in modes) modes[role as CommunityRole]="custom";
  }
  return modes;
}

export function updateModes(current: CommunityModes, patch: unknown): CommunityModes | undefined {
  if (!patch || typeof patch!=="object" || Array.isArray(patch)) return;
  for (const [role, mode] of Object.entries(patch)) {
    if (!communityRoles.includes(role as CommunityRole) || !["server","custom","off"].includes(mode)) return;
  }
  return {...current,...patch};
}

type Identity = Partial<Record<CommunityRole,{id:string; signature:string}>>;
type Status = Partial<Record<CommunityRole,string>>;

// Persist only routing identity, never deployment keys. Stable IDs keep vector
// indexes valid across restarts. A new endpoint cannot reuse an in-flight ID.
export function communityDefaults(env: Env, previous?: string) {
  const plan = serverDefaults(env);
  const legacy = plan ? undefined : defaultConfig(defaultSearchMCPEnabled(env),defaultModelsFromEnv(env));
  const old: Identity = JSON.parse(previous ?? "{}");
  const identity: Identity = {};
  const keys = new Map<string,{role:CommunityRole; value:string}>();
  const names: Status = {};
  const blocked: CommunityRole[] = [];
  const bind = <T extends Provider | ServiceConfig>(role: CommunityRole, item: T): T => {
    const signature=JSON.stringify("kind" in item
      ? [item.kind,item.baseURL,item.model,item.dimensions,item.qwenTemplate,item.language,item.realtime]
      : [item.format,item.baseURL,item.model]);
    const prior=old[role];
    const id=prior?.signature===signature ? prior.id : "community-server-"+crypto.randomUUID();
    identity[role]={id,signature};
    names[role]=item.name || item.model || role;
    keys.set((role==="chat"?"provider.":"service.")+id, {role,value:plan?.keys[role] ?? ""});
    return {...item,id,serverDefault:true};
  };
  const provider=plan?.provider ?? legacy?.providers[0];
  let chat: Provider | undefined;
  if (provider) {
    if (orgAllows(env,"providers",provider)) chat=bind("chat",provider);
    else blocked.push("chat");
  }
  const services: ServiceConfig[]=[];
  for (const role of communityRoles) {
    if (role==="chat") continue;
    const item=(plan?.services ?? legacy?.services ?? []).find(s=>serviceCategory[s.kind]===role);
    if (!item) continue;
    if (orgAllows(env,"services",item)) services.push(bind(role,item));
    else blocked.push(role);
  }
  const free = plan ? plan.free : !!legacy?.mcpServers.some(isDefaultSearchMCP);
  if (free) names.search="Parallel / Exa";
  const stamp=JSON.stringify({...identity,free,blocked});
  function resolve(stored: OrgConfig, modes: CommunityModes): OrgConfig {
    const providers=modes.chat==="custom" ? stored.providers : modes.chat==="server" && chat ? [chat] : [];
    const activeServiceIDs={...stored.activeServiceIDs};
    const selected=stored.services.filter(s=>{
      const role=serviceCategory[s.kind];
      return !(role in modes) || modes[role as CommunityRole]==="custom";
    });
    for (const role of communityRoles) if (modes[role]!=="custom") delete activeServiceIDs[role];
    for (const s of services) {
      const role=serviceCategory[s.kind] as CommunityRole;
      if (modes[role]==="server") {selected.push(s);activeServiceIDs[role]=s.id;}
    }
    const mcpServers=stored.mcpServers.filter(s=>!isDefaultSearchMCP(s));
    if (modes.search==="server" && free) mcpServers.push(...DEFAULT_SEARCH_MCP.map(s=>({...s})));
    return {...stored,providers,selectedProviderID:modes.chat==="custom" ? stored.selectedProviderID : providers[0]?.id ?? null,
      services:selected,activeServiceIDs,mcpServers};
  }
  function credential(key: string, modes: CommunityModes) {
    const entry=keys.get(key);
    return entry && modes[entry.role]==="server" ? entry.value : undefined;
  }
  return {stamp,credential,names,blocked,resolve};
}

export function customServiceNames(config: OrgConfig) {
  const routes=teamServices({config});
  const names: Status={};
  for (const role of communityRoles) {
    const item=role==="chat" ? routes.llm?.item : routes.service(role)?.item;
    if (item) names[role]=item.name || item.model || role;
  }
  return names;
}
