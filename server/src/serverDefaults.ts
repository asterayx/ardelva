import { defaultProvider, DEFAULT_SEARCH_MCP } from "./defaults";
import { serverEndpoint, type LocalAI } from "./localModels";
import { serviceCategory, type Provider, type ServiceConfig, type ServiceKind, type UserConfig } from "./protocol";
import type { Env } from "./types";

export const roles = ["chat","speech","embedding","rerank","search","extract","tts"] as const;
export type Role = typeof roles[number];
export type Plan = {
  provider?: Provider;
  services: ServiceConfig[];
  free: boolean;
  locked: Role[];
  keys: Partial<Record<Role,string>>;
};

const kinds: Record<Exclude<Role,"chat">, ServiceKind[]> = {
  speech:["openaiTranscription","deepgram"], embedding:["openaiEmbedding"], rerank:["rerankAPI"],
  search:["parallelSearch","exa","tavily","brave","serper","searxng"],
  extract:["localExtract","parallelExtract","jinaReader","firecrawl","tavilyExtract"],
  tts:["openaiTTS","appleTTS"],
};
const fields: Record<Role,string[]> = {
  chat:["format"], speech:["language","realtime"], embedding:["dimensions","qwenTemplate"],
  rerank:["qwenTemplate"], search:[], extract:[], tts:["voice"],
};
const keyNames = {
  chat:"SERVER_CHAT_API_KEY", speech:"SERVER_SPEECH_API_KEY", embedding:"SERVER_EMBEDDING_API_KEY",
  rerank:"SERVER_RERANK_API_KEY", search:"SERVER_SEARCH_API_KEY", extract:"SERVER_EXTRACT_API_KEY", tts:"SERVER_TTS_API_KEY",
} as const;

// Only deployment configuration can choose the URL and secret slot. Never serialize
// the plan (it contains keys), and never interpolate configuration values into errors.
export function serverDefaults(env: Partial<Env>): Plan | undefined {
  if (env.SERVER_DEFAULTS == null) return;
  let input;
  try { input = JSON.parse(env.SERVER_DEFAULTS); } catch { throw Error("Invalid SERVER_DEFAULTS JSON"); }
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k=>!roles.includes(k as Role)))
    throw Error("Unknown SERVER_DEFAULTS role");
  const plan:Plan = {services:[],free:false,locked:[],keys:{}};
  for (const role of roles) {
    const cfg = input[role];
    if (cfg == null) continue;
    const fail = (field:string): never => { throw Error("Invalid SERVER_DEFAULTS."+role+" ("+field+")"); };
    if (typeof cfg !== "object" || Array.isArray(cfg)) fail("object");
    const valid = ["name","baseURL","model","allowPersonal",...fields[role]];
    if (role !== "chat") valid.push("kind");
    if (Object.keys(cfg).some(k=>!valid.includes(k))) fail("unexpected field");
    for (const k of ["allowPersonal","realtime","qwenTemplate"])
      if (k in cfg && typeof cfg[k] !== "boolean") fail(k);
    for (const k of ["name","baseURL","model","language","voice","format","kind"])
      if (k in cfg && (typeof cfg[k] !== "string" || !cfg[k].trim() || cfg[k].length>512)) fail(k);
    if (cfg.allowPersonal === false) plan.locked.push(role);
    if (role === "search" && cfg.kind === "free") {
      if (Object.keys(cfg).some(k=>!["kind","allowPersonal"].includes(k))) fail("free");
      plan.free = true;
      continue;
    }
    const kind = role==="chat" ? "chat" : cfg.kind ?? kinds[role][0];
    if (role!=="chat" && !kinds[role].includes(kind)) fail("kind");
    const model = cfg.model?.trim() ?? "";
    const requiresModel = ["chat","speech","tts","embedding","rerank"].includes(role) && kind!=="appleTTS";
    if (requiresModel !== !!model) fail("model");
    const baseURL = cfg.baseURL?.trim().replace(/\/+$/,"") ?? "";
    if ((requiresModel && kind!=="deepgram" || kind==="searxng") && !baseURL) fail("baseURL");
    if (baseURL) {
      if (["localExtract","appleTTS","parallelSearch","parallelExtract","deepgram"].includes(kind)) fail("fixed endpoint");
      try {
        const u = new URL(baseURL);
        if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.hash || u.search) fail("baseURL");
      } catch { fail("baseURL"); }
    }
    const key = env[keyNames[role]]?.trim();
    if (key && !["localExtract","appleTTS"].includes(kind)) plan.keys[role] = key;
    if (!key && ["exa","tavily","brave","serper","firecrawl","tavilyExtract","deepgram"].includes(kind)) fail(keyNames[role]);
    if (role === "chat") {
      if (cfg.format && !["openai","anthropic"].includes(cfg.format)) fail("format");
      const provider = defaultProvider(baseURL,model);
      plan.provider = {...provider,name:cfg.name?.trim() ?? provider.name,format:cfg.format ?? "openai",serverDefault:true};
    } else {
      if ("dimensions" in cfg && (!Number.isSafeInteger(cfg.dimensions) || cfg.dimensions < 1 || cfg.dimensions > 65536)) fail("dimensions");
      const options = Object.fromEntries(fields[role].filter(k=>k in cfg).map(k=>[k,cfg[k]]));
      const name = cfg.name?.trim() ?? (model || (kind==="localExtract" ? "本机提取" : kind==="appleTTS" ? "Apple 系统朗读" : kind));
      plan.services.push({id:crypto.randomUUID().toUpperCase(), name, model, baseURL, kind, language:"",extraHeaders:"",...options,serverDefault:true});
    }
  }
  return plan;
}

export function roleOf(item: Provider | ServiceConfig) {
  return "kind" in item ? serviceCategory[item.kind] : "chat";
}

// Match only deployment-owned records and the previous installer's built-ins.
// A personal provider using the same public vendor is still a separate record.
export function reconcileDefaults(c:UserConfig, plan:Plan, legacy?:LocalAI): UserConfig {
  const previous = (x:Provider | ServiceConfig) => x.serverDefault || serverEndpoint(legacy,x.baseURL);
  const old = c.providers.filter(previous);
  const personal = c.providers.filter(p=>!previous(p));
  const provider = plan.provider && {...plan.provider,id:old[0]?.id ?? plan.provider.id};
  const remap = (id?:string|null) => old.some(p=>p.id===id) ? provider?.id ?? null : id;
  const settings={...c.settings};
  if (settings.memoryProviderID) settings.memoryProviderID=remap(settings.memoryProviderID);
  if (settings.translateProviderID) settings.translateProviderID=remap(settings.translateProviderID);
  const activeServiceIDs={...c.activeServiceIDs};
  const oldServices=c.services.filter(previous);
  const own=c.services.filter(s=>!previous(s));
  const pinned = plan.services.map(s=>{
    const existing = oldServices.find(x=>roleOf(x)===roleOf(s));
    // Adopt only the stock, keyless reader/voice, never an edited personal API.
    const i = own.findIndex(x=>x.kind===s.kind && ["localExtract","appleTTS"].includes(x.kind) &&
      !x.baseURL && !x.extraHeaders && !x.model && x.name===s.name);
    const stock = !existing && i>=0 ? own.splice(i,1)[0] : undefined;
    return {...s,id:existing?.id ?? stock?.id ?? s.id};
  });
  for (const role of roles) {
    if (role==="chat") continue;
    const id = activeServiceIDs[role];
    const replacement = pinned.find(s=>roleOf(s)===role);
    const wasFree = role==="search" && id===DEFAULT_SEARCH_MCP[0].id;
    if (id && !wasFree && own.some(s=>s.id===id && roleOf(s)===role)) continue;
    // A previously implicit personal choice stays selected when an admin adds a default.
    const prior = c.services.find(s=>roleOf(s)===role);
    const keep = !id && prior && own.includes(prior);
    const next = keep ? prior.id : replacement?.id ?? (role==="search" && plan.free ? DEFAULT_SEARCH_MCP[0].id : undefined);
    if (next) activeServiceIDs[role]=next; else delete activeServiceIDs[role];
  }
  return {...c,settings, providers:provider ? [provider,...personal] : personal,
    selectedProviderID:remap(c.selectedProviderID) ?? provider?.id ?? personal[0]?.id ?? null,
    services:[...pinned,...own],activeServiceIDs};
}

// Keep personal rows and selections in storage when an administrator temporarily
// disables overrides. All request paths, including tasks, see the filtered view.
export function effectiveDefaults(c:UserConfig, plan?:Plan):UserConfig {
  if (!plan?.locked.length) return c;
  const out={...c,activeServiceIDs:{...c.activeServiceIDs}};
  for (const role of plan.locked) {
    if (role==="chat") {
      out.providers=c.providers.filter(p=>p.serverDefault);
      out.selectedProviderID=out.providers[0]?.id ?? null;
    } else {
      out.services=out.services.filter(s=>roleOf(s)!==role || s.serverDefault);
      const id=out.services.find(s=>roleOf(s)===role)?.id;
      if (id) out.activeServiceIDs[role]=id;
      else if (role==="search" && plan.free) out.activeServiceIDs.search=DEFAULT_SEARCH_MCP[0].id;
      else delete out.activeServiceIDs[role];
    }
  }
  return out;
}

export function restorePersonal(c:UserConfig, raw:UserConfig, plan:Plan) {
  if (!plan.locked.length) return c;
  const out={...c,activeServiceIDs:{...c.activeServiceIDs}};
  for (const role of plan.locked) {
    if (role==="chat") {
      out.providers=raw.providers;
      out.selectedProviderID=raw.selectedProviderID;
    } else {
      out.services=[...out.services.filter(s=>roleOf(s)!==role),...raw.services.filter(s=>roleOf(s)===role)];
      if (raw.activeServiceIDs[role]) out.activeServiceIDs[role]=raw.activeServiceIDs[role];
      else delete out.activeServiceIDs[role];
    }
  }
  return out;
}
