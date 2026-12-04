// 与 iOS 端 Codable 模型保持一致的数据结构（字段名用 camelCase，时间用毫秒时间戳）

export type APIFormat = "openai" | "anthropic";

export interface Provider {
  id: string;
  name: string;
  format: APIFormat;
  baseURL: string;
  model: string;
  maxTokens: number;
  stream: boolean;
  extraHeaders: string;
  anthropicVersion: string;
  authStyle: "xApiKey" | "bearer";
  thinkingSummary: boolean;
  effort: string;
  refusalFallback: boolean;
  serverWebSearch: boolean;
  visionInput?: boolean | null;
}

export type ServiceCategory = "speech" | "search" | "extract" | "maps" | "embedding" | "rerank";
export type ServiceKind =
  | "appleSpeech" | "openaiTranscription" | "deepgram"
  | "tavily" | "brave" | "serper" | "exa" | "searxng"
  | "localExtract" | "jinaReader" | "firecrawl" | "tavilyExtract"
  | "appleMaps" | "amap" | "googleMaps"
  | "openaiEmbedding" | "rerankAPI";

export interface ServiceConfig {
  id: string;
  name: string;
  kind: ServiceKind;
  baseURL: string;
  model: string;
  language: string;
  extraHeaders: string;
  dimensions?: number | null;
  qwenTemplate?: boolean | null;
}

export const serviceCategory: Record<ServiceKind, ServiceCategory> = {
  appleSpeech: "speech", openaiTranscription: "speech", deepgram: "speech",
  tavily: "search", brave: "search", serper: "search", exa: "search", searxng: "search",
  localExtract: "extract", jinaReader: "extract", firecrawl: "extract", tavilyExtract: "extract",
  appleMaps: "maps", amap: "maps", googleMaps: "maps",
  openaiEmbedding: "embedding", rerankAPI: "rerank",
};

export interface CustomToolParam { id: string; name: string; type: string; description: string; required: boolean }
export interface CustomToolDef {
  id: string; name: string; description: string; method: string; urlTemplate: string;
  headers: string; bodyTemplate: string; params: CustomToolParam[]; requiresApproval: boolean; enabled: boolean;
}

export interface MCPServer { id: string; name: string; url: string; headers: string; enabled: boolean; requiresApproval: boolean }

export interface AppSettings {
  systemPrompt: string;
  maxSteps: number;
  confirmAllTools: boolean;
  disabledBuiltins: string[];
  translateTarget?: string | null;
  translateProviderID?: string | null;
  memoryAuto?: boolean | null;
  memoryConfirm?: boolean | null;
  memoryProviderID?: string | null;
  memoryDailyConsolidate?: boolean | null;
  memoryNotifyInChat?: boolean | null;
  memoryContextualDocs?: boolean | null;
  memoryIndexConversations?: boolean | null;
  memoryLastConsolidation?: number | null;
  memoryTopK?: number | null;
  knowledgeTopK?: number | null;
  speechMemoryHints?: boolean | null;
  speechCustomWords?: string | null;
  /// 云端新增：用户所在时区（IANA），由客户端同步
  timeZone?: string | null;
  /// 云端新增：发给模型的历史上限（估算 token），超出时把较早部分压缩成摘要。默认 60000
  contextTokens?: number | null;
}

/// 客户端同步上来的全部配置（不含密钥）
export interface UserConfig {
  providers: Provider[];
  selectedProviderID?: string | null;
  settings: AppSettings;
  services: ServiceConfig[];
  activeServiceIDs: Record<string, string>;
  customTools: CustomToolDef[];
  mcpServers: MCPServer[];
  /// 手机端工具定义（由 iOS 上报），调用时转交手机执行
  clientTools?: ClientToolSpec[];
}

export interface ClientToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  sideEffect?: boolean;
  requiresApproval?: boolean;
}

export const emptyConfig = (): UserConfig => ({
  providers: [],
  selectedProviderID: null,
  settings: { systemPrompt: "", maxSteps: 20, confirmAllTools: false, disabledBuiltins: [] },
  services: [],
  activeServiceIDs: {},
  customTools: [],
  mcpServers: [],
});

// MARK: 对话

export type Role = "user" | "assistant" | "tool";

export interface ToolCall { id: string; name: string; arguments: string }

/// 附件：原文件和提取的文字、派生图片都在 R2 里
export interface Attachment {
  id: string;
  kind: "image" | "pdf" | "text" | "office";
  filename: string;
  mimeType: string;
  summary?: string | null;
  /// R2 key：原文件（图片、PDF 才需要）
  fileKey?: string | null;
  /// R2 key：提取出的文字
  textKey?: string | null;
  /// R2 key：派生图片（JPEG）
  imageKeys?: string[] | null;
}

/// 生成的文件
export interface OutputFile {
  id: string;
  filename: string;
  size: number;
  /// R2 key；客户端生成的文件（例如 PDF）没有
  remoteKey?: string | null;
}

export interface ChatMessage {
  id: string;
  role: Role;
  text: string;
  reasoning?: string | null;
  toolCalls: ToolCall[];
  toolCallId?: string | null;
  toolName?: string | null;
  isError: boolean;
  isNote: boolean;
  anthropicContent?: unknown;
  sourceFormat?: APIFormat | null;
  createdAt: number;
  attachments?: Attachment[] | null;
  files?: OutputFile[] | null;
  /// 消息来源：scheduled = 定时任务自动发出的
  origin?: "scheduled" | null;
  /// 仅服务端使用：发送时附在这条用户消息前面的动态上下文（当时的时间、召回的记忆）。
  /// 固定保存在消息里，之后每次请求原样发送，保证请求前缀不变、模型服务的前缀缓存能命中
  contextBlock?: string | null;
}

export interface Conversation { id: string; title: string; createdAt: number; updatedAt: number }

export const newMessage = (role: Role, init: Partial<ChatMessage> = {}): ChatMessage => ({
  id: crypto.randomUUID().toUpperCase(),
  role,
  text: "",
  toolCalls: [],
  isError: false,
  isNote: false,
  createdAt: Date.now(),
  ...init,
});

// MARK: 定时任务

export type Schedule =
  | { type: "once"; at: number }
  /// weekdays：1 = 周一 … 7 = 周日；不填为每天
  | { type: "daily"; time: string; weekdays?: number[] | null }
  | { type: "monthly"; day: number; time: string }
  /// 每隔多少分钟（最少 30）
  | { type: "interval"; minutes: number };

export interface ScheduledTask {
  id: string;
  title: string;
  /// 每次触发时发给助理的内容
  prompt: string;
  schedule: Schedule;
  enabled: boolean;
  /// 任务专用的对话，每次运行的结果都追加在这里
  convId: string;
  /// 完成后推送通知
  notify: boolean;
  createdAt: number;
  nextRunAt: number | null;
  lastRunAt?: number | null;
  /// ok / error / skipped（上一次还没跑完）
  lastStatus?: string | null;
}

// MARK: 运行记录（可观测性）

export interface RunToolLog { name: string; where: "server" | "client"; durationMs: number; isError: boolean }
export interface RunStepLog {
  index: number;
  startedAt: number;
  firstTokenMs: number | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  stopReason: string | null;
  tools: RunToolLog[];
}
export interface RunLog {
  id: string;
  convId: string;
  trigger: "user" | "scheduled";
  model: string;
  startedAt: number;
  endedAt: number | null;
  status: "running" | "ok" | "error" | "cancelled" | "max_steps" | "refused";
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  firstTokenMs: number | null;
  llmMs: number;
  toolMs: number;
  error: string | null;
  stepDetails?: RunStepLog[];
}

// MARK: 运行状态

export type RunState = "running" | "waiting_client" | "waiting_approval";

/// 等待客户端处理的事项：执行手机端工具，或者用户确认
export interface PendingCall {
  callId: string;
  name: string;
  arguments: string;
  kind: "client_tool" | "approval";
  /// client_tool：执行前需要用户确认
  confirm?: boolean;
  /// 发给用户看的说明
  detail?: string;
}

export interface ToolResultRecord { text: string; isError: boolean; files?: OutputFile[] | null }

export interface RunRecord {
  convId: string;
  state: RunState;
  step: number;
  /// 本轮已经读过不可信内容（网页、MCP、分享内容），之后有副作用的工具需要确认
  tainted: boolean;
  /// 给用户看的状态，例如「思考中…」
  status: string;
  /// 等手机处理的调用
  pending: PendingCall[];
  /// 任务进行中用户追加的消息，在下一步开始前插入对话
  queued?: ChatMessage[];
  /// 运行记录 id（run_log 表）
  logId?: string;
  /// 触发方式
  trigger?: "user" | "scheduled";
  /// 当前这一步模型发出的全部工具调用，以及已经拿到的结果（全部到齐后按顺序写入对话）
  calls: ToolCall[];
  results: Record<string, ToolResultRecord>;
  updatedAt: number;
}

export interface Env {
  USER: DurableObjectNamespace;
  FILES: R2Bucket;
  /// JSON：{"令牌": "用户ID"}，用 wrangler secret put AUTH_TOKENS 设置
  AUTH_TOKENS: string;
  /// 可选：加密保存 API Key 的主密钥（任意长字符串）
  MASTER_KEY?: string;
  /// 可选：APNs 推送
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_TOPIC?: string;
  /// 可选：run_python 的代码沙箱（Cloudflare Containers）。没配置时不提供这个工具
  SANDBOX?: DurableObjectNamespace<import("./tools/sandbox-do").Sandbox>;
}
