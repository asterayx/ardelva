import type { Env } from "../types";
import type { OrgConfig } from "./model";

type Policy = Pick<Env, "ORG_INTERNAL_AI_URLS">;

function valid(base: string) {
  if (!/^https?:\/\/[^?#\\\s]+$/.test(base)) return false;
  try {
    const url = new URL(base);
    return !url.username && !url.password && url.origin + url.pathname.replace(/\/+$/, "") === base;
  } catch { return false; }
}

const clean = (s: string) => s.trim().replace(/\/+$/, "");

// Optional deployment restriction, independent of the organization's routing policy.
export function internalBases(env: Policy) {
  return env.ORG_INTERNAL_AI_URLS === undefined ? undefined :
    [...new Set(env.ORG_INTERNAL_AI_URLS.split(",").map(clean).filter(valid))];
}

function internal(env: Policy, base: string): boolean {
  return internalBases(env)?.includes(base.replace(/\/+$/, "")) ?? true;
}

// Only the managed personal settings overlay can include organization-provided TTS.
export function orgAllows(env: Policy, collection: string, item: object, managedPersonal = false): boolean {
  if (!item || typeof item !== "object") return false;
  const base = "baseURL" in item && typeof item.baseURL === "string" ? item.baseURL : "";
  if (collection === "providers") return "format" in item && (item.format === "openai" || item.format === "anthropic") && internal(env, base);
  if (collection !== "services") return true;
  switch ("kind" in item ? item.kind : undefined) {
    case "appleTTS": case "openaiTTS": return managedPersonal;
    case "deepgram": return internal(env, "https://api.deepgram.com/v1");
    case "openaiTranscription": case "openaiEmbedding": case "rerankAPI":
      return internal(env, base);
    case "appleSpeech": case "parallelSearch": case "parallelExtract":
    case "keenable": case "tavily": case "brave": case "serper": case "exa": case "searxng":
    case "localExtract": case "jinaReader": case "firecrawl": case "tavilyExtract":
    case "appleMaps": case "amap": case "googleMaps":
    case "livekit": return true;
    default: return false;
  }
}

export function orgRuntimeConfig(env: Policy, raw: OrgConfig, managedPersonal = false): OrgConfig {
  const providers = raw.providers.filter(p => orgAllows(env,"providers",p));
  const services = raw.services.filter(s => orgAllows(env,"services",s,managedPersonal));
  return { ...raw, providers, services };
}
