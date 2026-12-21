import type { UserConfig } from "./protocol";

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
  if (!target?.credentialOwner || target.managedBy) return;
  const owner = items.find(x=>x.id===target.credentialOwner);
  if (!owner || owner.managedBy || owner.credentialOwner || owner.baseURL!==target.baseURL) return;
  if (!partners.some(([url,from,to])=>url===owner.baseURL && owner.model===from && target.model===to)) return;
  if ("kind" in target && "kind" in owner) {
    if (target.kind==="openaiTTS" ? owner.kind!=="openaiTranscription" :
      target.kind!=="rerankAPI" || owner.kind!=="openaiEmbedding") return;
  } else if (!("format" in target && "format" in owner && target.format==="openai" && owner.format==="openai")) return;
  return prefix+"."+owner.id;
}
