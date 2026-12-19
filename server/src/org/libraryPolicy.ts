// Only the deployment may designate internal inference endpoints. Never use
// an address, managedBy flag or library type supplied by an org administrator
// as evidence of trust. Match the complete base path, not just the host.
import type { Env } from "../types";
import type { OrgConfig } from "./model";

type Policy = Pick<Env, "ORG_INTERNAL_AI_URLS">;
function internal(env: Policy, base: string): boolean {
  if (typeof base !== "string" || !/^https?:\/\/[^?#\\\s]+$/.test(base)) return false;
  try {
    const url = new URL(base);
    if (url.username || url.password) return false;
    return !!env.ORG_INTERNAL_AI_URLS?.split(",").some(entry =>
      entry.trim().replace(/\/+$/, "") === base.replace(/\/+$/, ""));
  } catch { return false; }
}

export function orgAllows(env: Policy, collection: string, item: object): boolean {
  if (!item || typeof item !== "object") return false;
  const base = "baseURL" in item && typeof item.baseURL === "string" ? item.baseURL : "";
  if (collection === "providers") return "format" in item && item.format === "openai" && internal(env, base);
  if (collection !== "services") return true;
  switch ("kind" in item ? item.kind : undefined) {
    case "appleTTS": case "openaiTTS": case "deepgram": return false;
    case "openaiTranscription": case "openaiEmbedding": case "rerankAPI":
      return internal(env, base);
    case "appleSpeech": case "parallelSearch": case "parallelExtract":
    case "tavily": case "brave": case "serper": case "exa": case "searxng":
    case "localExtract": case "jinaReader": case "firecrawl": case "tavilyExtract":
    case "appleMaps": case "amap": case "googleMaps": return true;
    default: return false;
  }
}

export function orgRuntimeConfig(env: Policy, raw: OrgConfig): OrgConfig {
  const providers = raw.providers.filter(p => orgAllows(env,"providers",p));
  const services = raw.services.filter(s => orgAllows(env,"services",s));
  return { ...raw, providers, services };
}
