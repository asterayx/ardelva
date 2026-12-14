// 记忆系统的数据类型，字段名与 iOS 端 Codable 类型一致，时间为毫秒时间戳

/// 个人记忆的类别（知识缓存的 category 是来源页面的类型，例如「人」「组织」）。
/// 「对助理的要求」「近期状态」是后加的（见 docs/memory-cache.md），旧客户端认不出时按「其他」显示
export const MEMORY_CATEGORIES = ["个人信息", "偏好", "对助理的要求", "工作", "人际关系", "计划日程", "近期状态", "健康", "习惯", "其他"];

/// personal：关于用户本人的个人记忆；knowledge：知识库实体页的热缓存（只读，跟着页面变）
export type MemoryKind = "personal" | "knowledge";

/// 知识缓存的来源：笔记 id（改名、移动不受影响）+ 小节
export interface MemorySource {
  noteId: string;
  /// 提炼时的路径（显示用；页面改名后在下一次保存时更新）
  path: string;
  /// 小节：标题文字或 ^块ID；空串 = 整篇
  anchor: string;
  /// 提炼时那一节原文的哈希（规范化空白后 sha256 前 16 位）
  hash: string;
  /// 提炼时笔记的版本号
  rev: number;
}

export interface MemoryItem {
  id: string;
  content: string;
  category: string;
  /// 核心资料：每次对话都带上
  core: boolean;
  sourceConv: string | null;
  created: number;
  updated: number;
  /// 没有时按 personal（旧数据、旧客户端）
  kind?: MemoryKind;
  /// 近期状态的到期时间（毫秒）；空 = 不过期
  expires?: number | null;
  /// 只有知识缓存有
  source?: MemorySource | null;
  /// 知识缓存：来源变了，等待重新提炼，期间不交给模型
  stale?: boolean;
  /// 被召回交给模型的次数和最近一次的时间
  hits?: number;
  lastUsed?: number | null;
}

export const kindOf = (m: MemoryItem): MemoryKind => m.kind ?? "personal";
export const isKnowledge = (m: MemoryItem): boolean => m.kind === "knowledge";
/// 已到期的近期状态（每日整理时删除；到期后不再召回）
export const isExpired = (m: MemoryItem, now = Date.now()): boolean => m.expires != null && m.expires <= now;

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

/// 模型提出的记忆修改（只改个人记忆）
export interface MemoryOp {
  op: string; // add / update / delete；待确认列表里的页面修改建议为 "page"（占位，内容在 PendingOp.page）
  id?: string | null;
  content?: string | null;
  category?: string | null;
  core?: boolean | null;
  reason?: string | null;
  /// 近期状态的到期时间（毫秒）；update 时 null = 清除，undefined = 不变
  expires?: number | null;
}

/// 页面修改建议：关于人、组织、项目的客观事实写进知识库页面
export interface PageSuggestion {
  /// 目标页面：路径或 [[名字]]
  page: string;
  /// 小节：标题文字或 ^块ID；空串 = 页面末尾
  anchor: string;
  /// append：追加到这一节末尾；replace：替换这一节的正文（标题保留）
  action: "append" | "replace";
  text: string;
  /// 页面不存在时按这个类型和标题新建
  newPage?: { type: string; title: string } | null;
  reason?: string | null;
  /// 来源对话的标题（写进页面时注明）
  from?: string | null;
  /// 迁移：这条建议来自哪些个人记忆，确认写进页面后删除它们
  sourceIds?: string[];
  /// 由服务器在生成迁移建议时绑定，旧建议缺少版本时不删除个人事实。
  sourceRevisions?: [string, number][];
}

/// 页面修改建议的差异预览（按页面当前内容现算）
export interface PagePreview {
  /// 解析到的页面路径；要新建时是新页面的路径
  path: string | null;
  noteId: string | null;
  anchor: string;
  /// 这一节现在的内容（新页面、新小节为空串）
  before: string;
  /// 应用后的这一节
  after: string;
  newPage: boolean;
  /// 无法应用的原因（页面不存在又没有 newPage 等）
  error: string | null;
  /// 页面在、但 anchor 指的小节（或块）已经不在了：接受后在页面末尾新建这一节（块 ID 时追加到末尾）。
  /// 页面上把这条建议显示在最上面，并说明原因
  anchorMissing?: boolean;
  /// 预览按哪个版本的页面算的（页面不存在时为 null）
  rev?: number | null;
}

export interface PendingOp {
  id: string;
  batch: string;
  ts: number;
  /// kind = page 时为 { op: "page", content: 建议的文字 }（旧客户端照常能解码）
  op: MemoryOp;
  convID: string | null;
  /// 服务端新增：给用户看的说明（update / delete 显示原内容）
  detail?: string;
  /// memory：个人记忆的修改；page：页面修改建议；speech：语音识别纠错（op 写成 { op: "speech", content: "错 → 对" }，旧客户端照常能显示）。没有时按 memory
  kind?: "memory" | "page" | "speech";
  speech?: SpeechFix;
  page?: PageSuggestion;
  preview?: PagePreview;
  /// kind = page：建议的目标笔记 id（创建时解析，读的时候重新核对；页面改名、移动不受影响）。找不到页面（包括要新建的）为 null
  noteId?: string | null;
}

/// 语音识别纠错：识别常把 right 听成 wrong。助理从对话里记下（用户说「转写里的 X → Y」），先待确认：
/// 待确认时 right 已经放进识别热词、交给整理纪要的模型参考；确认后转写时直接把 wrong 换成 right
export interface SpeechFix {
  wrong: string;
  right: string;
  /// 确认的时间（待确认的没有）
  at?: number;
}

/// 某篇笔记上的页面修改建议（GET /api/memory/suggestions/:noteId；页面上就地显示）
export interface NoteSuggestions {
  noteId: string;
  /// 页面现在的路径和版本（预览按这个版本算）；页面不存在为 null
  path: string | null;
  rev: number | null;
  /// 按时间正序；都是 kind = page 的 PendingOp，preview 按页面当前内容现算
  suggestions: PendingOp[];
}

/// 各页面上待确认的页面修改建议（GET /api/memory/suggestions；笔记列表上显示小圆点，知识库首页显示「建议新建页面」）
export interface SuggestionSummary {
  /// 笔记 id → 条数（只有页面存在的）
  counts: Record<string, number>;
  /// 要新建页面的建议（页面还不存在、带 newPage）
  newPages: PendingOp[];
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
  /// 本来会召回、但来源正在更新的知识缓存：换成一行「用 note_read 读 [[页面#小节]]」
  pointers: { title: string; link: string }[];
  /// 检索服务出问题时的说明（例如退回了关键词检索）
  degraded: string | null;
}

export const emptyRecall = (): Recall => ({ core: [], memories: [], chunks: [], pointers: [], degraded: null });

/// 手机镜像（GET /api/memory/mirror）：full = 全量（客户端用 upserts 替换整个镜像），否则是 since 之后的增量
export interface MemoryMirror {
  /// 下一次请求带上的游标（"<库标识>:<序号>"，客户端不用解析）
  cursor: string;
  full: boolean;
  upserts: MemoryItem[];
  /// 删除了的记忆 id（全量时为空）
  deletes: string[];
}

/// 手机在本机模式下排队的个人记忆修改（POST /api/memory/ops）
export interface ClientOp {
  /// 客户端生成的唯一 id：重发同一条时服务端原样返回上次的结果，不重复执行
  clientOpId: string;
  /// page：本机模式提取出的页面修改建议（字段同 PageSuggestion），服务端变成待确认的建议（或按设置直接写）
  op: "add" | "update" | "delete" | "page";
  /// add：客户端生成的记忆 id（服务端没有这个 id 时沿用，镜像里对得上）；update / delete：目标 id
  id?: string | null;
  content?: string | null;
  category?: string | null;
  core?: boolean | null;
  /// 毫秒、"YYYY-MM-DD" 或 null（清除）；update 时没有这个键 = 不变
  expires?: number | string | null;
  /// 客户端记录的时间（毫秒；目前只用于排序和排查，按到达顺序执行）
  ts?: number;
  /// op = page：页面修改建议
  page?: string | null;
  anchor?: string | null;
  action?: "append" | "replace" | null;
  text?: string | null;
  newPage?: { type: string; title: string } | null;
  reason?: string | null;
  /// 来源对话的标题（写进页面时注明）
  from?: string | null;
  /// 这一轮读过网页等外部内容：总是先确认，不直接写
  untrusted?: boolean;
}

/// applied：已执行；unchanged：update 没有变化；duplicate：add 和已有记忆重复，没有保存（客户端删掉本机那条）；
/// missing：目标不存在（已被删）；rejected：不能执行（目标是工作知识、内容为空、op 不认识）；
/// pending：op = page 的建议进了待确认列表（id 是待确认条目的 id）。op = page 直接写进页面时为 applied（id 是笔记 id）
export type ClientOpStatus = "applied" | "unchanged" | "duplicate" | "missing" | "rejected" | "pending";

export interface ClientOpResult {
  clientOpId: string;
  status: ClientOpStatus;
  /// 执行后的记忆 id（add 成功时是实际的 id）
  id: string | null;
  error?: string;
}
