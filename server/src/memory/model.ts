// 记忆系统的数据类型，字段名与 iOS 端 Codable 类型一致，时间为毫秒时间戳

export const MEMORY_CATEGORIES = ["个人信息", "偏好", "工作", "人际关系", "计划日程", "健康", "习惯", "其他"];

export interface MemoryItem {
  id: string;
  content: string;
  category: string;
  /// 核心资料：每次对话都带上
  core: boolean;
  sourceConv: string | null;
  created: number;
  updated: number;
}

export type ChunkSource = "conversation" | "document" | "note";

export interface KnowledgeChunk {
  id: string;
  source: ChunkSource;
  /// 对话为对话 id；文档为附件 id；笔记为笔记 id
  sourceID: string;
  convID: string | null;
  title: string;
  content: string;
  /// 入库时由模型写的「这一段在全文里讲什么」，参与向量化
  context: string;
  ord: number;
  created: number;
}

export const embedText = (c: KnowledgeChunk): string =>
  c.context ? `${c.title}\n${c.context}\n${c.content}` : `${c.title}\n${c.content}`;

/// 模型提出的记忆修改
export interface MemoryOp {
  op: string; // add / update / delete
  id?: string | null;
  content?: string | null;
  category?: string | null;
  core?: boolean | null;
  reason?: string | null;
}

export interface PendingOp {
  id: string;
  batch: string;
  ts: number;
  op: MemoryOp;
  convID: string | null;
  /// 服务端新增：给用户看的说明（update / delete 显示原内容）
  detail?: string;
}

export interface MemoryLogEntry {
  seq: number;
  id: number;
  ts: number;
  batch: string;
  action: string;
  memoryID: string;
  before: MemoryItem | null;
  after: MemoryItem | null;
  note: string;
  undone: boolean;
}

export interface DocumentSummary {
  id: string; // sourceID（附件 id）
  title: string;
  chunks: number;
  created: number;
}

export interface SearchHit {
  id: string; // "m:<记忆 id>" 或 "c:<片段 id>"
  kind: "memory" | "chunk";
  memory?: MemoryItem;
  chunk?: KnowledgeChunk;
  text: string;
  /// 余弦相似度，没有向量时为 -1
  vector: number;
  keyword: number;
  fused: number;
  rerank: number | null;
  /// rerank ?? fused
  score: number;
}

export type SearchScope = "all" | "memories" | "conversations" | "documents" | "knowledge";

/// 一次检索的结果，放进系统提示词
export interface Recall {
  core: MemoryItem[];
  memories: { item: MemoryItem; score: number }[];
  chunks: { chunk: KnowledgeChunk; score: number }[];
  /// 检索服务出问题时的说明（例如退回了关键词检索）
  degraded: string | null;
}

export const emptyRecall = (): Recall => ({ core: [], memories: [], chunks: [], degraded: null });
