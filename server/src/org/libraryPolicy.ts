// Only the deployment may designate internal inference endpoints. Never use
// an address, managedBy flag or library type supplied by an org administrator
// as evidence of trust. Match the complete base path, not just the host.
import type { Env } from "../types";
import type { OrgConfig } from "./model";

import { intrinsicHostReason } from "../netguard";

type Policy = Pick<Env, "ORG_INTERNAL_AI_URLS" | "SELFHOSTED" | "DEFAULT_LLM_BASE_URL" | "ALLOW_PRIVATE_HOSTS">;

function valid(base: string) {
  if (!/^https?:\/\/[^?#\\\s]+$/.test(base)) return false;
  try {
    const url = new URL(base);
    return !url.username && !url.password && url.origin + url.pathname.replace(/\/+$/, "") === base;
  } catch { return false; }
}

const clean = (s: string) => s.trim().replace(/\/+$/, "");

// On upgrade pin only the exact existing private AI paths explicitly allowed
// by host. Never promote wildcards, arbitrary public defaults or new paths.
export function legacyBases(env: Policy, raw: OrgConfig): string[] {
  if (env.SELFHOSTED !== "1" || env.ORG_INTERNAL_AI_URLS !== undefined) return [];
  const hosts = env.ALLOW_PRIVATE_HOSTS?.split(/[\s,]+/).map(s => s.toLowerCase()) ?? [];
  const items = [...raw.providers, ...raw.services.filter(s =>
    ["openaiTranscription","openaiEmbedding","rerankAPI"].includes(s.kind))];
  return [...new Set(items.map(p => clean(p.baseURL || "")).filter(base => {
    if (!valid(base)) return false;
    const host = new URL(base).hostname;
    return hosts.includes(host) && intrinsicHostReason(host) === "内网或本机地址";
  }))];
}

export function internalBases(env: Policy, legacy: string[] = []): string[] {
  if (env.ORG_INTERNAL_AI_URLS !== undefined)
    return [...new Set(env.ORG_INTERNAL_AI_URLS.split(",").map(clean).filter(valid))];
  if (env.SELFHOSTED !== "1") return [];
  const base = clean(env.DEFAULT_LLM_BASE_URL ?? "");
  const urls = legacy.filter(valid);
  if (valid(base) && (base === "https://tg.ardelva.ai/v1" ||
      intrinsicHostReason(new URL(base).hostname) === "内网或本机地址")) urls.push(base);
  return [...new Set(urls)];
}

function internal(env: Policy, base: string): boolean {
  return internalBases(env).includes(base.replace(/\/+$/, ""));
}

export function orgAllows(env: Policy, collection: string, item: object): boolean {
  if (!item || typeof item !== "object") return false;
  const base = "baseURL" in item && typeof item.baseURL === "string" ? item.baseURL : "";
  if (collection === "providers") return "format" in item && (item.format === "openai" || item.format === "anthropic") && internal(env, base);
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
