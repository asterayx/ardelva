// 客户端与服务端共用的数据结构（iOS Codable 模型、网页 web/ 都按这里），字段名用 camelCase，时间用毫秒时间戳。
// 这个文件不能依赖 Workers 运行时类型：网页端直接 import 它

export type APIFormat = "openai" | "anthropic";

export interface Provider {
  serverDefault?: boolean;
  credentialOwner?: string | null;
  id: string;
  name: string;
  format: APIFormat;
  baseURL: string;
  model: string;
  maxTokens: number;
  /// 模型总上下文窗口，含输入和输出。与 settings.contextTokens 的历史压缩阈值分开。
  contextWindow?: number | null;
  stream: boolean;
  extraHeaders: string;
  anthropicVersion: string;
  authStyle: "xApiKey" | "bearer";
  thinkingSummary: boolean;
  /// 思考强度：low / medium / high / xhigh / max；auto = 按问题自动选择（见 llm/effort.ts）；空 = 不传（模型默认）
  effort: string;
  refusalFallback: boolean;
  serverWebSearch: boolean;
  /// Anthropic 格式的中转 / 网关也加提示缓存标记（cache_control）。官方地址总是加；别的地址默认不加，
  /// 因为有的兼容服务不认这个字段会报 400
  promptCache?: boolean | null;
  visionInput?: boolean | null;
  /// 由组织管理的条目（服务端叠加进来，只读，见 src/org/overlay.ts）：组织 ID 和名称。个人的条目没有这个字段
  managedBy?: { id: string; name: string } | null;
}

export type ServiceCategory = "speech" | "search" | "extract" | "maps" | "embedding" | "rerank" | "tts" | "rtc";
export type ServiceKind =
  | "appleSpeech" | "openaiTranscription" | "deepgram"
  | "parallelSearch" | "keenable" | "tavily" | "brave" | "serper" | "exa" | "searxng"
  | "parallelExtract" | "localExtract" | "jinaReader" | "firecrawl" | "tavilyExtract"
  | "appleMaps" | "amap" | "googleMaps"
  | "openaiEmbedding" | "rerankAPI"
  | "appleTTS" | "openaiTTS"
  | "livekit";

export interface ServiceConfig {
  serverDefault?: boolean;
  credentialOwner?: string | null;
  id: string;
  name: string;
  kind: ServiceKind;
  baseURL: string;
  model: string;
  language: string;
  extraHeaders: string;
  /// 非密钥标识（如 LiveKit API Key；对应 API Secret 加密存于 secrets 表的 service.<id>）
  apiKey?: string | null;
  dimensions?: number | null;
  qwenTemplate?: boolean | null;
  /// 朗读（OpenAI 兼容）：声音名称
  voice?: string | null;
  /// 语音识别（OpenAI 兼容转写）：听写时用不用实时接口出灰字。false 是关掉（灰字改用整段识别回显），不写是开
  realtime?: boolean | null;
  /// 实时接口多少秒出一段灰字（2–5）；不写用服务器的默认（SPEECH_REALTIME_CHUNK_MS，2 秒）
  realtimeChunkSec?: number | null;
  /// 由组织管理的条目（服务端叠加进来，只读，见 src/org/overlay.ts）：组织 ID 和名称。个人的条目没有这个字段
  managedBy?: { id: string; name: string } | null;
}

export const serviceCategory: Record<ServiceKind, ServiceCategory> = {
  appleSpeech: "speech", openaiTranscription: "speech", deepgram: "speech",
  parallelSearch: "search", keenable: "search", tavily: "search", brave: "search", serper: "search", exa: "search", searxng: "search",
  parallelExtract: "extract", localExtract: "extract", jinaReader: "extract", firecrawl: "extract", tavilyExtract: "extract",
  appleMaps: "maps", amap: "maps", googleMaps: "maps",
  openaiEmbedding: "embedding", rerankAPI: "rerank",
  appleTTS: "tts", openaiTTS: "tts",
  livekit: "rtc",
};

// Resolve only known service categories in embedded settings.
export function settingsServiceCategory(section: string): ServiceCategory | undefined {
  return Object.values(serviceCategory).find(category => section === "services/" + category);
}

export interface CustomToolParam { id: string; name: string; type: string; description: string; required: boolean }
export interface CustomToolDef {
  id: string; name: string; description: string; method: string; urlTemplate: string;
  headers: string; bodyTemplate: string; params: CustomToolParam[]; requiresApproval: boolean; enabled: boolean;
  /// 由组织管理的条目（服务端叠加进来，只读，见 src/org/overlay.ts）：组织 ID 和名称。个人的条目没有这个字段
  managedBy?: { id: string; name: string } | null;
}

export interface MCPServer {
  id: string; name: string; url: string; headers: string; enabled: boolean; requiresApproval: boolean;
  /// 预置的免费搜索（Exa / Parallel 的免 Key MCP）：只在账号没有配置搜索服务时使用，只提供其中的搜索工具
  defaultSearch?: boolean | null;
  /// 由组织管理的条目（服务端叠加进来，只读，见 src/org/overlay.ts）：组织 ID 和名称。个人的条目没有这个字段
  managedBy?: { id: string; name: string } | null;
}

export interface AppSettings {
  systemPrompt: string;
  maxSteps: number;
  confirmAllTools: boolean;
  disabledBuiltins: string[];
  translateTarget?: string | null;
  translateProviderID?: string | null;
  memoryAuto?: boolean | null;
  memoryConfirm?: boolean | null;
  /// 云端新增：对话后提取出的页面修改建议直接写进页面（true），还是先进待确认列表（默认 false）
  memoryPageEditsDirect?: boolean | null;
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
  /// 笔记：模板文件夹（默认「模板」）、日记文件夹（默认「日记」，空字符串为根目录）、日记文件名格式（默认 YYYY-MM-DD）、日记用的模板名（默认「日记」）
  notesTemplateFolder?: string | null;
  notesDailyFolder?: string | null;
  notesDailyFormat?: string | null;
  notesDailyTemplate?: string | null;
  /// 会议笔记：文件夹（默认「会议」），录音保留天数（0 = 转写完就删（默认），7、30，-1 = 永久）
  notesMeetingFolder?: string | null;
  meetingAudioRetention?: number | null;
  /// 会议录音时显示实时字幕（用实时识别，默认开；转写稿照旧以逐段识别为准）
  meetingLiveCaptions?: boolean | null;
  /// 整理会议纪要时标出转写稿时间并链接到转写稿（默认开；false：纪要里不要时间和链接）
  meetingCitations?: boolean | null;
  /// 删除的笔记在回收站里保留几天（7、30（默认）、90，-1 = 一直保留）
  notesTrashDays?: number | null;
  /// 界面和助理的语言：zh（默认）/ en。界面、模板、默认文件夹名、系统提示跟着它
  language?: "zh" | "en" | null;
  /// 公司品牌：导出 PDF 的颜色、字体、Logo、页眉页脚，品牌技能也用（见 notes/brand.ts）。整个对象一起提交，服务器整理后保存
  defaultBrand?: string;
  brand?: import("./notes/brand").BrandConfig | null;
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
  /// 服务端填写：哪些设备能执行（最近活跃的在前）。设备上报时不用填
  devices?: DeviceRef[] | null;
}

/// 一台登录过的设备（设备会话）
export interface DeviceRef { id: string; name: string; platform: string }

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
  /// R2 key：原文件（旧版客户端上传的附件可能缺失）
  fileKey?: string | null;
  /// R2 key：提取出的文字预览，长文档通过 read_attachment 读完整内容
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

export const EXECUTION_MODES = ["default", "plan", "confirm"] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export interface ChatMessage {
  appRun?: { id:string; version:number; run:string; filename?:string };
  id: string;
  role: Role;
  text: string;
  reasoning?: string | null;
  toolCalls: ToolCall[];
  toolCallId?: string | null;
  toolRequestId?: string;
  toolName?: string | null;
  companyEvidence?: boolean;
  isError: boolean;
  isNote: boolean;
  fromShare?: boolean;
  /// max_steps：到了步数上限，可以回复「继续」；error：任务出错结束；cancelled：已停止生成，均可重试（POST /conversations/:id/retry）
  noteKind?: "max_steps" | "error" | "cancelled";
  providerSetup?: boolean;
  /// 只有可写回编辑器的完整回答才携带原始用户消息 id。
  noteEditFor?: string;
  createdTable?: { id: string; name: string };
  anthropicContent?: unknown;
  sourceFormat?: APIFormat | null;
  createdAt: number;
  attachments?: Attachment[] | null;
  files?: OutputFile[] | null;
  /// 消息来源：scheduled = 定时任务自动发出的
  origin?: "scheduled" | null;
  /// 用户消息：从哪台设备发出（设备会话 id，服务端填写）。设备工具默认交给这台设备执行
  deviceId?: string | null;
  /// 用户消息：用户手动指定的思考强度（输入框旁的选择）。不填 = 按问题自动（见 llm/effort.ts）
  effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  /// 用户消息：本轮执行模式（default = 默认；plan = 只读规划；confirm = 写前逐项确认）
  executionMode?: ExecutionMode | null;
  /// 仅服务端使用：发送时附在这条用户消息前面的动态上下文（当时的时间、召回的记忆）。
  /// 固定保存在消息里，之后每次请求原样发送，保证请求前缀不变、模型服务的前缀缓存能命中
  contextBlock?: string | null;
  /// 用户消息：在哪个页面发出的（Agent 侧栏自动带上的当前内容和输出位置），服务端据此附上内容
  context?: MessageContext | null;
}

/// 对话关联的对象（在笔记的 Agent 侧栏里开始的对话）
export interface ConversationSubject {
  /// note = 笔记；table = 表格（path 是表格名）；folder = 文件夹（稳定目录 ID，包含子文件夹）
  kind: "note" | "table" | "folder"; id: string; path: string;
  /// 从哪里开始的：home = 首页（今日手帐）的对话；note = 在笔记的助理面板里开始的。首页只接着 home 的对话
  via?: "home" | "note" | null;
}

/// Agent 侧栏随消息带上的上下文
export interface MessageContext {
  revisions?: Record<string,number>;
  /// Current device supplied a transient snapshot. Never look this ID up in the remote vault.
  local?: boolean;

  /// 工作文件夹（含子文件夹）；按稳定 ID 读取当前位置。
  folder?: { id: string; path: string } | null;
  /// 当前打开的笔记（服务端读最新内容附上，列出它引用的附件）
  note?: { id: string; path: string } | null;
  /// 用户选中的文字
  selection?: string | null;
  /// 结果放哪：answer = 只回答；note = 写进当前笔记；new_note = 存成新笔记；cell = 按锚点写回表格草稿单元
  output?: "answer" | "note" | "new_note" | "cell" | null;
  /// 写到哪里（点 ✨ 时的选区或光标）：有它且 output = note/cell 时，回答本身就是要放在那里的内容，
  /// 由客户端显示改动、用户确认后写进笔记或表格草稿（不用 note_edit/table_update）。before / after 是光标前后的原文（各几百字）
  anchor?: { selected: boolean; before: string; after: string } | null;
  /// 一起交给助理的笔记附件（笔记库里附件的 id）：服务器解析后作为这条消息的附件发给模型
  files?: string[] | null;
  /// 从哪里发的：home = 首页（今日手帐），消息已经作为随手记记进了 note
  source?: "home" | null;
  /// 手帐里随心聊的一条交给助理（写成博客、转成页面、并入）时，用户挑的素材：首页那几句话（用户消息的 id）。
  /// 服务端附上每一问和助理对它的回答；给了（哪怕是空的）就只用这些，不再按选中的文字去找整次对话
  chats?: string[] | null;
  /// 在表格页的助理面板里发的：哪张表、哪个视图、选中了哪些行、当前精修的草稿单元格，以及可选的外部回信不可信参考资料
  table?: {
    id: string;
    name: string;
    seq?: number;
    view?: string | null;
    rows?: string[] | null;
    cell?: { rowId: string; column: string } | null;
    untrustedReply?: string | null;
  } | null;
}

export interface Conversation {
  /// 来自分享链接的副本。每轮都把已有上下文视作外部输入。
  imported?: boolean;
  id: string; title: string; createdAt: number; updatedAt: number; subject?: ConversationSubject | null;
  /// 放进回收站的时间（自动清理的笔记助理对话）；不在回收站时没有
  trashedAt?: number | null;
}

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
  /// weekdays：1 = 周一 … 7 = 周日；不填为每天；until：可选结束日期（YYYY-MM-DD，含当天）
  | { type: "daily"; time: string; weekdays?: number[] | null; until?: string | null }
  | { type: "monthly"; day: number; time: string; until?: string | null }
  /// 每隔多少分钟（最少 30）
  | { type: "interval"; minutes: number; until?: string | null };

export interface ScheduledTask {
  /** Monotonic task snapshot, absent on legacy rows. */
  revision?: number;
  id: string;
  title: string;
  /// 每次触发时发给助理的内容
  prompt: string;
  schedule: Schedule;
  /// 任务创建/修改时绑定的执行时区（IANA 名称）；缺省沿用账号时区
  timeZone?: string | null;
  enabled: boolean;
  /// 任务专用的对话，每次运行的结果都追加在这里
  convId: string;
  /// 完成后推送通知
  notify: boolean;
  createdAt: number;
  nextRunAt: number | null;
  lastRunAt?: number | null;
  /// ok / error / cancelled / skipped（未能启动）
  lastStatus?: string | null;
}

// MARK: 运行记录（可观测性）

export interface RunToolLog { name: string; where: "server" | "client"; durationMs: number; isError: boolean }
export interface RunStepLog {
  providerID?: string;
  orgId?: string;
  index: number;
  startedAt: number;
  firstTokenMs: number | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  stopReason: string | null;
  tools: RunToolLog[];
  /// 这一步请求模型时的思考强度（low / medium / high…；没有指定时不记）
  effort?: string;
  /// 这一步出错时的原文（模型服务的报错、连接中断的原因），最多 300 字。出错后重试的步也记
  error?: string;
}
/// 一轮里的一段耗时（src/profile.ts）。at：相对这一轮开始（RunLog.startedAt）的毫秒数；depth：嵌套层级；
/// api：一次外部请求（挂在发出它的那一段下面）
export interface RunPhase { name: string; at: number; ms: number; depth: number; note?: string; error?: boolean; api?: boolean }
/// 客户端量的时间（毫秒，从用户点发送算起）：服务器确认收到、第一个字显示出来
export interface RunClientTiming { platform: string; ackMs: number | null; firstTextMs: number | null }
export interface RunLog {
  id: string;
  convId: string;
  trigger: "user" | "scheduled" | "manual";
  model: string;
  startedAt: number;
  endedAt: number | null;
  status: "running" | "ok" | "error" | "cancelled" | "max_steps" | "refused";
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /// 服务商在用量里返回过缓存命中数（没返回时 cacheReadTokens 恒为 0，不代表没命中）
  cacheReported?: boolean;
  firstTokenMs: number | null;
  llmMs: number;
  toolMs: number;
  error: string | null;
  stepDetails?: RunStepLog[];
  phases?: RunPhase[];
  client?: RunClientTiming;
}

// MARK: 运行状态

export type RunState = "running" | "waiting_client" | "waiting_approval";

/// 等待客户端处理的事项：执行手机端工具，或者用户确认
export interface PendingCall {
  /** 服务器生成的请求标识，模型 callId 只在当前步骤中唯一。 */
  requestId?: string;
  callId: string;
  name: string;
  arguments: string;
  kind: "client_tool" | "approval";
  /// client_tool：执行前需要用户确认
  confirm?: boolean;
  /// 发给用户看的说明
  detail?: string;
  /// client_tool：服务器选定由哪台设备执行（设备会话 id）。为空时任何能执行的设备都可以（旧版访问令牌）
  deviceId?: string | null;
  deviceName?: string | null;
}

// MARK: WebSocket 消息与回传（iOS 的对应结构在 Ardelva/Cloud/CloudModels.swift，test/protocol.test.ts 检查两边一致）

/// 设备报告：能执行的工具（名字遵循 devicetools.ts 的标准）和时区
export interface DeviceInfo { tools?: ClientToolSpec[]; timeZone?: string; capabilities?: string[] }
/// 客户端 → 服务器：连接后的第一条
export interface HelloMessage { type: "hello"; lastSeq: number; device?: DeviceInfo | null }
/// 服务器 → 客户端
export interface HelloAck {
  type: "hello_ack";
  seq: number;
  runs: RunRecord[];
  /// true：客户端的 lastSeq 太旧或无效，需要重新拉取对话列表
  resync: boolean;
  /// 这条连接所属的设备会话 id；PendingCall.deviceId 等于它时才由这台设备执行
  sessionId: string | null;
}
export interface ClientCallEvent { type: "client_call"; convId: string; call: PendingCall }
export interface RunEvent { type: "run"; convId: string; run: RunRecord | null }
/// POST /conversations/:id/tool-results
export interface ToolResultBody { requestId?: string; callId: string; text: string; isError?: boolean; files?: OutputFile[] | null }
/// POST /conversations/:id/approvals
export interface ApprovalBody { requestId?: string; callId: string; approved: boolean }

export interface ToolResultRecord { companyEvidence?:boolean; requestId?: string; createdTable?: ChatMessage["createdTable"]; text: string; isError: boolean; files?: OutputFile[] | null;
  /// 工具读到的图片（fetch_webpage 打开的网上图片），随结果一起发给模型看
  attachments?: Attachment[] | null }

export interface RunRecord {
  // Resume only with the same provider identity. Do not persist headers or keys.
  modelRoute?: string;
  // Retain the initiating source even after unrelated follow-ups are drained.
  sourceMessageId?: string;
  /// 本轮在来源表上已提交的行变更，不修改原始用户消息和选区。
  sourceTableSeq?: number;
  /// 仅由服务端记录的本轮起点、自动召回在 contextBlock 中的 UTF-16 区间。
  budgetTurn?: { id: string; recall?: [number, number] };
  convId: string;
  state: RunState;
  step: number;
  /// 本轮执行模式（默认 default；plan = 只读规划；confirm = 写前逐项确认）
  executionMode?: ExecutionMode;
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
  /// 本机笔记写入只交给发起任务的浏览器。
  localLibraryId?: string;
  /// 触发方式
  trigger?: "user" | "scheduled" | "manual";
  /// 本轮用户已明确允许访问的外部域名，避免同一域名反复弹窗确认
  approvedHosts?: string[];
  /// 当前这一步模型发出的全部工具调用，以及已经拿到的结果（全部到齐后按顺序写入对话）
  calls: ToolCall[];
  results: Record<string, ToolResultRecord>;
  /// 分几次调用写的长内容（create_file 的 more），还没生成文件的部分
  drafts?: Record<string, string>;
  /** Server-generated versions awaiting a successful final reply. */
  stagedOutputs?: { tool: string; file: OutputFile }[];
  updatedAt: number;
}

// MARK: 外部 API 调用统计（见 apilog.ts）

export type ApiKind = "llm" | "embedding" | "rerank" | "speech" | "search" | "extract" | "maps" | "mcp" | "custom" | "http" | "push" | "auth" | "sandbox" | "other";

/// 一次外部 HTTP 请求
export interface ApiCall {
  ts: number;
  kind: ApiKind;
  service: string;
  model: string | null;
  method: string;
  host: string;
  path: string;
  status: number;          // 0：网络错误 / 超时
  ok: boolean;
  ttfbMs: number;          // 拿到响应头的时间
  durationMs: number;      // 读完响应体的时间
  bytesIn: number;         // 响应体字节数
  bytesOut: number;        // 请求体字节数（能算出来时）
  error: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  note: string | null;     // 用途，例如「对话」「记忆整理」
}

/// 代码沙盒（run_python）的次数和时长（GET /api/sandbox-stats）
export interface SandboxStats {
  runs: number; errors: number; coldStarts: number;
  /// 累计时长：每次调用从准备容器到取回文件的总和
  totalMs: number; avgMs: number; maxMs: number;
  /// 冷启动时平均等容器准备好的时间
  avgColdStartMs: number;
  days: { date: string; runs: number; totalMs: number }[];
  /// 最近的运行（最新在前，最多 50 条）
  /// purpose：run_python（对话里的代码）或 attachment（附件处理：扫描页渲染、OCR、图片转换）
  recent: { ts: number; durationMs: number; prepMs: number; cold: boolean | null; ok: boolean; status: number; error: string | null; purpose?: "run_python" | "attachment" }[];
}

/// 按服务汇总（GET /api/api-calls/summary）
export interface ApiServiceStats {
  kind: ApiKind; service: string; model: string | null; note: string | null; calls: number; errors: number;
  avgMs: number; p95Ms: number; avgTtfbMs: number; bytesIn: number; bytesOut: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; lastAt: number;
}

/// 翻译的目标语言（与 iOS TranslateLanguage.all 一致）。auto：中文译成英文，其他语言译成简体中文
export const TRANSLATE_LANGUAGES: { code: string; name: string }[] = [
  { code: "auto", name: "自动（中↔英）" },
  { code: "zh-Hans", name: "简体中文" }, { code: "zh-Hant", name: "繁體中文" }, { code: "en", name: "English" },
  { code: "ja", name: "日本語" }, { code: "ko", name: "한국어" }, { code: "fr", name: "Français" },
  { code: "de", name: "Deutsch" }, { code: "es", name: "Español" }, { code: "pt", name: "Português" },
  { code: "ru", name: "Русский" }, { code: "ar", name: "العربية" }, { code: "it", name: "Italiano" },
  { code: "vi", name: "Tiếng Việt" }, { code: "th", name: "ไทย" },
];

// MARK: 笔记库（/api/notes，见 src/notes）

export type NoteKind = "md" | "file" | "dir";

/// 同步清单里的一项（不含内容）
export interface NoteMeta {
  id: string;
  path: string;
  kind: NoteKind;
  rev: number;
  seq: number;
  hash: string;
  size: number;
  mtime: number;
  deleted: boolean;
  title: string;
  tags: string[];
  /// frontmatter 里的别名（快速切换、[[ 补全时也按别名找）；没有时省略
  aliases?: string[];
  /// frontmatter 的 icon：emoji 或内置图标名（src/notes/icons.ts）；没有时省略
  icon?: string;
}

/// 保存一篇 Markdown 的结果
export interface NoteSaveResult {
  note: NoteMeta;
  /// 最终内容和提交的不一样时返回（自动合并了别处的修改，或发生冲突时服务器上的版本）
  content?: string;
  merged?: boolean;
  /// 冲突：提交的内容存成了这个副本
  conflict?: NoteMeta;
}

/// GET /api/notes?since=<seq>：seq 之后的全部变化（含删除的墓碑）
export interface NoteChanges {
  seq: number;
  changes: NoteMeta[];
}

/// PUT /api/notes/file
export interface NoteSaveBody {
  /// 笔记 id；新建时可以由客户端生成（大写 UUID），便于离线新建后跟踪
  id?: string | null;
  path: string;
  /// 客户端改之前的版本（新建为 0）。和服务器不一致时服务器做三方合并
  baseRev: number;
  content: string;
  mtime?: number;
}

// MARK: 最近打开（/api/recent，见 src/recent.ts）

/// 最近打开的一项（GET /api/recent 返回 {items}，最新在前；已删除的笔记和对话不列出）
export interface RecentItem {
  kind: "note" | "conv";
  /// 笔记 id 或对话 id
  id: string;
  /// 最后打开的时间（毫秒）
  ts: number;
  /// 笔记的当前路径（对话没有）
  path?: string;
}

/// POST /api/recent：记一次打开。笔记给 id 或 path（服务器换成 id），对话给 id
export interface RecentTouchBody {
  kind: "note" | "conv";
  id?: string | null;
  path?: string | null;
}

/// WebSocket 事件：最近打开有变化（不持久化）
export interface RecentChangedEvent { type: "recent_changed"; items: RecentItem[] }

/// POST /api/pins：置顶（pinned 省略或 true）或取消置顶（false）。GET /api/pins 返回 {items}（RecentItem，ts 是置顶时间，先置顶的在前）
export interface PinBody extends RecentTouchBody {
  pinned?: boolean;
}

/// WebSocket 事件：置顶有变化（不持久化），带完整列表
export interface PinsChangedEvent { type: "pins_changed"; items: RecentItem[] }
