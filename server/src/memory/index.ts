// 长期记忆系统（从 iOS 端 Memory/ 移植）：记忆库、对话与文档知识库、混合检索、提取与整理、语音热词

export { MemoryService, memorySettings, recallQuery } from "./service";
export type { MemoryDeps, MemorySettings, SearchOptions } from "./service";
export type {
  ChunkSource, DocumentSummary, KnowledgeChunk, MemoryItem, MemoryLogEntry, MemoryOp, PendingOp, Recall, SearchHit, SearchScope,
} from "./model";
export { MEMORY_CATEGORIES, emptyRecall } from "./model";
export { EmbeddingClient, RerankClient, KeywordScorer, VectorMath, activeService } from "./retrieval";
export { parseOps, parseTerms, chunkText } from "./prompts";
