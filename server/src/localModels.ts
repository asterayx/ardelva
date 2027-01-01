import type { Provider, ServiceConfig } from "./protocol";

export type LocalService = Pick<ServiceConfig,"name"|"kind"|"baseURL"|"model"|"dimensions"|"qwenTemplate"|"language"|"realtime"|"voice">;
export interface LocalCatalog {
  chat: {name:string;model:string;baseURL:string}[];
  services: LocalService[];
}

export interface ChatModel { id: string; name: string; aliases?: string[] }
export interface LocalAI { baseURL: string; chat: ChatModel[] }
type Deployment = { SELFHOSTED?: string; DEFAULT_LLM_BASE_URL?: string; LOCAL_CHAT_MODELS?: string };

// Opt-in, keyless inference gateway. Never derive a trust decision from a user's provider URL.
export function localAI(env: Deployment): LocalAI | undefined {
  if (env.SELFHOSTED !== "1" || !env.DEFAULT_LLM_BASE_URL || !env.LOCAL_CHAT_MODELS) return;
  try {
    const baseURL = env.DEFAULT_LLM_BASE_URL.trim().replace(/\/+$/, "");
    const url = new URL(baseURL);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return;
    const entries = JSON.parse(env.LOCAL_CHAT_MODELS);
    if (!Array.isArray(entries) || !entries.length || entries.length > 64) return;
    const ids = new Set<string>();
    const chat: ChatModel[] = [];
    for (const {id, name, aliases = []} of entries) {
      if (typeof name !== "string" || !name.trim() || name.length > 128 || !Array.isArray(aliases) || aliases.length > 16) return;
      for (const token of [id, ...aliases]) {
        if (typeof token !== "string" || !/^[\w.\-:/+@]{1,200}$/.test(token) || ids.has(token)) return;
        ids.add(token);
      }
      chat.push({id, name: name.trim(), aliases});
    }
    return {baseURL, chat};
  } catch { return; }
}

export function localChat(ai: LocalAI | undefined, provider?: Provider) {
  if (!ai || !provider || provider.format !== "openai" || provider.baseURL.trim().replace(/\/+$/, "") !== ai.baseURL) return;
  return ai.chat.find(m => m.id === provider.model || m.aliases?.includes(provider.model));
}

// Display metadata for configured services only. Never use this for gateway
// reservation, keyless chat selection or network access decisions.
export function isLoopbackService(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return /^https?:$/.test(url.protocol) && /^(?:127(?:\.\d+){3}|localhost|\[::1\])$/.test(url.hostname);
  } catch { return false; }
}

// Reserve the entire gateway, including alternate OpenAI paths, for the deployment.
// URL parsing canonicalizes numeric IPv4 forms and default ports.
export function serverEndpoint(ai: LocalAI | undefined, value: unknown): boolean {
  if (!ai || typeof value !== "string") return false;
  try {
    const target = new URL(value);
    const gateway = new URL(ai.baseURL);
    return target.hostname.replace(/\.$/, "") === gateway.hostname.replace(/\.$/, "") &&
      (target.port || (target.protocol === "https:" ? "443" : "80")) ===
      (gateway.port || (gateway.protocol === "https:" ? "443" : "80"));
  } catch { return false; }
}
