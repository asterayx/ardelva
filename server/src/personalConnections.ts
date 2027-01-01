import type { ServiceConfig, UserConfig } from "./protocol";

// Links are deliberately narrow. A custom URL, a managed item or another
// account must never be able to inherit a key from a personal connection.
const partners = [
  ["https://api.mistral.ai/v1","mistral-5-flash","mistral-5-nano"],
  ["https://api.voyageai.com/v1","voyage-4-large","rerank-3-lite"],
  ["https://api.jina.ai/v1","jina-embeddings-v4","jina-reranker-v3"],
  ["https://api.elevenlabs.io/v1","scribe_v3","eleven_v4_turbo"],
];

export function linkedCredential(c: UserConfig, key: string): string | undefined {
  const [prefix,id] = key.split(".");
  if (!id || (prefix !== "provider" && prefix !== "service")) return;
  const items = prefix === "provider" ? c.providers : c.services;
  const target = items.find(x=>x.id===id);
  if (!target?.credentialOwner || target.managedBy || target.serverDefault) return;
  const owner = items.find(x=>x.id===target.credentialOwner);
  if (!owner || owner.serverDefault || owner.managedBy || owner.credentialOwner || owner.baseURL!==target.baseURL) return;
  if (!partners.some(([url,from,to])=>url===owner.baseURL && owner.model===from && target.model===to)) return;
  if ("kind" in target && "kind" in owner) {
    if (target.kind==="openaiTTS" ? owner.kind!=="openaiTranscription" :
      target.kind!=="rerankAPI" || owner.kind!=="openaiEmbedding") return;
  } else if (!("format" in target && "format" in owner && target.format==="openai" && owner.format==="openai")) return;
  return prefix+"."+owner.id;
}

/// 识别、朗读和记忆服务可以借用同一来源、同一管理范围内的模型密钥。设置页与调用端共用。
export function credentialProviders(cfg: ServiceConfig, config: UserConfig) {
  if (cfg.serverDefault || cfg.credentialOwner || ["https://api.voyageai.com/v1","https://api.jina.ai/v1","https://api.elevenlabs.io/v1"].includes(cfg.baseURL)) return [];
  const host = originOf(cfg.baseURL);
  if (!host) return [];
  return (config.providers ?? []).filter(p => !p.serverDefault && cfg.managedBy?.id === p.managedBy?.id && originOf(rootBase(p.baseURL)) === host);
}

function originOf(u: string): string | null {
  try {
    const url = new URL((u ?? "").trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/// 与 Provider.rootBase 一致：去掉结尾的 / 和 /chat/completions、/messages
function rootBase(baseURL: string): string {
  let b = (baseURL ?? "").trim();
  while (b.endsWith("/")) b = b.slice(0, -1);
  for (const s of ["/chat/completions", "/messages"]) if (b.endsWith(s)) b = b.slice(0, -s.length);
  return b;
}
