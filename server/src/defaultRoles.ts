import type { ServiceKind } from "./protocol";

export const roles = ["chat","speech","embedding","rerank","search","extract","tts"] as const;
export type Role = typeof roles[number];
export const defaultKinds: Record<Exclude<Role,"chat">, (ServiceKind|"free")[]> = {
  speech:["openaiTranscription","deepgram"], embedding:["openaiEmbedding"], rerank:["rerankAPI"],
  search:["parallelSearch","free","keenable","exa","tavily","brave","serper","searxng"],
  extract:["localExtract","parallelExtract","jinaReader","firecrawl","tavilyExtract"],
  tts:["openaiTTS","appleTTS"],
};
