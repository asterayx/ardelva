import Foundation

// MARK: - 服务商

enum APIFormat: String, Codable, CaseIterable, Identifiable {
    case openai, anthropic
    var id: String { rawValue }
    var label: String { self == .openai ? String(localized: "OpenAI 格式 (Chat Completions)") : String(localized: "Anthropic 格式 (Messages)") }
    var shortLabel: String { self == .openai ? "OpenAI" : "Anthropic" }
}

enum AnthropicAuthStyle: String, Codable, CaseIterable, Identifiable {
    case xApiKey, bearer
    var id: String { rawValue }
}

struct Provider: Codable, Identifiable, Hashable {
    var id = UUID()
    var name: String
    var format: APIFormat
    /// 例：https://api.openai.com/v1 、 https://api.anthropic.com/v1
    /// 也可以直接填完整的 .../chat/completions 或 .../messages 地址
    var baseURL: String
    var model: String
    var maxTokens: Int = 16000
    var contextWindow: Int?
    var stream: Bool = true
    /// 每行一个 "Header-Name: value"
    var extraHeaders: String = ""

    // Anthropic 专属
    var anthropicVersion: String = "2026-10-21"
    var authStyle: AnthropicAuthStyle = .xApiKey
    var thinkingSummary: Bool = false
    var effort: String = ""
    var refusalFallback: Bool = false
    var serverWebSearch: Bool = false
    /// 模型是否支持图片输入。可选类型以兼容旧数据，nil 视为支持
    var visionInput: Bool?

    var credentialOwner: String?
    var supportsVision: Bool { visionInput ?? true }

    /// 是否支持思考强度：设了 effort（含 auto），或者是 Inkling（不指定时按 high 思考）。
    /// 与服务器 llm/effort.ts 的 effortSelectable 一致；支持时输入框旁显示思考强度选择
    var supportsEffort: Bool { !effort.isEmpty || model.localizedCaseInsensitiveContains("inkling") }

    /// 输入框旁可选的档位（「自动」之外）。与服务器 llm/effort.ts 的 effortChoices 一致：
    /// Inkling 只接受 low / high / max（medium 会返回 400），其他是 low / medium / high
    var effortChoices: [EffortChoice] {
        model.localizedCaseInsensitiveContains("inkling") ? [.low, .high, .max] : [.low, .medium, .high]
    }

    var keychainKey: String { "provider.\(id.uuidString)" }

    static var presets: [Provider] {
        [
            // 默认服务：第一次启动时自动添加这一项。模型 ID 可用「从服务器获取模型列表」核对
            Provider(name: "Inkling 2 Small", format: .openai,
                     baseURL: CloudAccount.modelGateway,
                     model: "inkling-2-small",
                     // 0：不发送 max_tokens，输出长度由模型服务决定
                     maxTokens: 0),
            // Inkling 2 Small 也由其他服务商托管，都是 OpenAI 兼容接口；模型 ID 以服务商控制台为准
            Provider(name: "Inkling 2 Small · Fireworks", format: .openai,
                     baseURL: "https://api.fireworks.ai/inference/v1",
                     model: "accounts/fireworks/models/inkling-2-small"),
            Provider(name: "Inkling 2 Small · AI/ML API", format: .openai,
                     baseURL: "https://api.aimlapi.com/v1",
                     model: "thinkingmachines/inkling-2-small"),
            Provider(name: "Anthropic Claude", format: .anthropic,
                     baseURL: "https://api.anthropic.com/v1", model: "claude-opus-5-5",
                     maxTokens: 32000, thinkingSummary: true, refusalFallback: true),
            Provider(name: "OpenAI", format: .openai,
                     baseURL: "https://api.openai.com/v1", model: ""),
            Provider(name: "DeepSeek", format: .openai,
                     baseURL: "https://api.deepseek.com/v1", model: "deepseek-chat", maxTokens: 8000),
            Provider(name: "OpenRouter", format: .openai,
                     baseURL: "https://openrouter.ai/api/v1", model: ""),
            Provider(name: String(localized: "自定义 OpenAI 兼容"), format: .openai,
                     baseURL: "https://", model: ""),
            Provider(name: String(localized: "自定义 Anthropic 兼容"), format: .anthropic,
                     baseURL: "https://", model: "", anthropicVersion: "2023-06-01"),
        ]
    }
}

// MARK: - 对话

enum Role: String, Codable { case user, assistant, tool }

struct ToolCall: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    /// JSON 字符串
    var arguments: String
}

struct ChatMessage: Codable, Identifiable, Hashable {
    var id = UUID()
    var role: Role
    var text: String = ""
    var reasoning: String?
    var toolCalls: [ToolCall] = []
    /// role == .tool 时对应的调用 id
    var toolCallId: String?
    var toolName: String?
    var noteKind: String?
    var noteEditFor: UUID?
    var createdTable: MessageContext.TableRef?
    var isError: Bool = false
    /// 仅用于界面展示的提示（错误信息等），不会发送给模型
    var isNote: Bool = false
    /// Anthropic 原始 content blocks（含 thinking 签名、服务端工具结果），回传时原样使用
    var anthropicContent: JSONValue?
    var sourceFormat: APIFormat?
    var createdAt = Date()
    /// 用户消息的附件（图片、PDF、文本文件）。可选类型，兼容旧数据。
    var attachments: [Attachment]?
    /// 工具生成的文件（Word、Excel、PPT、PDF 等），显示为可预览、可分享的卡片
    var files: [OutputFile]?
    /// 消息来源（云端）："scheduled" 表示定时任务自动发出的。可选类型，兼容旧数据
    var origin: String?
    /// 用户消息：手动指定的思考强度（low / medium / high），nil = 自动
    var effort: String?
    /// 用户消息：本轮执行模式（plan / confirm），nil = 默认
    var executionMode: String?
    /// 用户消息带的页面上下文（在哪篇笔记旁边发的、选中的文字、结果放哪）。云端由服务器读笔记生成给模型的说明
    var context: MessageContext?
}

/// 随消息带上的上下文（和服务器 src/protocol.ts 的 MessageContext 一致）
struct MessageContext: Codable, Hashable {
    struct NoteRef: Codable, Hashable { var id: String; var path: String }
    var note: NoteRef?
    var revisions: [String: Int]?
    var selection: String?
    /// answer = 只回答；note = 写进当前笔记；new_note = 存成新笔记
    var output: String?
    /// 一起交给助理的笔记附件 id
    var files: [String]?
    /// home = 在首页（今日手帐）发的，消息已经记进了「随心聊」
    var source: String?
    /// 写到哪里（点 ✨ 时的选区或光标）：有它且 output = note 时，回答本身就是要放在那里的内容，用户确认后由客户端写进笔记
    struct Anchor: Codable, Hashable { var selected: Bool; var before: String; var after: String }
    var anchor: Anchor?
    /// 在表格页的助理面板里发的：哪张表、哪个视图、勾选的行（服务器附上表结构和数据，见 server/src/tables/index.ts 的 contextFor）
    struct TableRef: Codable, Hashable { var id: String; var name: String; var view: String?; var rows: [String]?; var seq: Int? }
    var table: TableRef?
    /// 手帐里随心聊的一条交给助理时用户挑的素材：首页那几句话（用户消息的 id）。给了（哪怕是空的）服务器就只附这些问答
    var chats: [String]?
    /// 问的是本机知识库里的内容（内容只在设备上，服务器没有）
    var local: Bool?

    /// 这条提问出错后不能原样重跑，要带着最新的内容重新发送（绑定了文档版本、表格选区、本机内容）。
    /// 和服务器 src/retry.ts 的 retryPlan 是同一条规则，服务器也会拒绝
    var needsResend: Bool { revisions != nil || table != nil || local == true }
}

/// 对话关联的笔记（在笔记旁边或首页开始的对话）
struct ConversationSubject: Codable, Hashable {
    var kind: String = "note"
    var id: String
    var path: String
    /// 从哪里开始的：home = 首页（今日手帐）的对话；note = 在笔记的助理面板里开始的。首页只接着 home 的对话
    var via: String?
}

/// 输入框旁的思考强度选择（与网页版一致）
enum EffortChoice: String, CaseIterable, Identifiable {
    case auto, low, medium, high, max
    var id: String { rawValue }
    var label: String {
        switch self {
        case .auto: String(localized: "自动")
        case .low: String(localized: "快速")
        case .medium: String(localized: "均衡")
        case .high: String(localized: "深度思考")
        case .max: String(localized: "最深思考")
        }
    }
    var hint: String {
        switch self {
        case .auto: String(localized: "按问题自动选择，简单的少想、复杂的多想")
        case .low: String(localized: "少思考，回答最快")
        case .medium: String(localized: "适度思考")
        case .high: String(localized: "复杂任务，想得更久更周全")
        case .max: String(localized: "最难的任务，想得最久")
        }
    }
    var symbol: String {
        switch self {
        case .auto: "sparkles"
        case .low: "bolt"
        case .medium: "gauge.with.dots.needle.50percent"
        case .high: "brain"
        case .max: "brain.head.profile"
        }
    }
    /// 随消息发送的值：自动时不带
    var messageValue: String? { self == .auto ? nil : rawValue }
    /// 换成 choices 里有的一档：同档优先，没有就往高找一档（Inkling 上的「均衡」按「深度思考」），与 llm/effort.ts 的 nearestEffort 一致
    func nearest(in choices: [EffortChoice]) -> EffortChoice {
        if self == .auto || choices.contains(self) { return self }
        let ladder: [EffortChoice] = [.low, .medium, .high, .max]
        let i = ladder.firstIndex(of: self) ?? 0
        return ladder[i...].first(where: choices.contains) ?? ladder[..<i].last(where: choices.contains) ?? self
    }
    static func label(for value: String?) -> String? { value.flatMap { EffortChoice(rawValue: $0) }?.label }
}

/// 输入框旁的执行模式选择（与网页版 ExecutionMode.tsx 一致）
enum ExecutionModeChoice: String, CaseIterable, Identifiable {
    case `default`, plan, confirm
    var id: String { rawValue }
    var label: String {
        switch self {
        case .default: String(localized: "默认")
        case .plan: String(localized: "只读规划")
        case .confirm: String(localized: "写前确认")
        }
    }
    var hint: String {
        switch self {
        case .default: String(localized: "可逆笔记与表格自动保存，删除与外部操作需确认")
        case .plan: String(localized: "只调研与出方案，禁止写入与有副作用的工具")
        case .confirm: String(localized: "所有修改操作执行前逐项确认")
        }
    }
    var symbol: String {
        switch self {
        case .default: "slider.horizontal.3"
        case .plan: "map"
        case .confirm: "checkmark.shield"
        }
    }
    /// 随消息发送的值：默认模式不带
    var messageValue: String? { self == .default ? nil : rawValue }
    static func label(for value: String?) -> String? {
        guard let value, let mode = ExecutionModeChoice(rawValue: value), mode != .default else { return nil }
        return mode.label
    }
}

/// App 生成的文件，保存在 Documents/导出/ 下，在「文件」App 里也能看到
struct OutputFile: Codable, Identifiable, Hashable {
    var id = UUID()
    var filename: String
    var size: Int = 0
    /// 云端模式：服务端生成的文件在 R2 里的 key（用 GET /api/blobs/<key> 下载）。可选类型，兼容旧数据
    var remoteKey: String?

    /// 本机生成的文件在「导出」下；云端文件下载到「导出/云端/<id>/」，避免和本机文件重名
    var url: URL {
        remoteKey == nil ? ExportStore.dir.appendingPathComponent(filename)
                         : ExportStore.remoteURL(id: id, filename: filename)
    }
    var fileExtension: String { (filename as NSString).pathExtension.lowercased() }
}

// MARK: - 附件

struct Attachment: Codable, Identifiable, Hashable {
    enum Kind: String, Codable { case image, pdf, text, office }
    var id = UUID()
    var kind: Kind
    var filename: String
    var mimeType: String
    /// 原文件，保存在共享容器 attachments/ 下的文件名
    var storedName: String
    /// 提取出的文字（PDF 文字层 + OCR、Office 转 Markdown、图片 OCR）
    var textStoredName: String?
    /// 派生图片（PDF 扫描页渲染图、Office 内嵌图片）
    var imageStoredNames: [String]?
    /// 例如「PDF · 12 页 · 3 页扫描件已 OCR」
    var summary: String?
    // 云端模式：上传到服务端后得到的 R2 key。只在云端的附件 storedName 为空字符串
    var fileKey: String?
    var textKey: String?
    var imageKeys: [String]?

    /// 本机有原文件（云端同步下来的附件没有）
    var isLocal: Bool { !storedName.isEmpty }

    var fileExtension: String { (filename as NSString).pathExtension.lowercased() }
}

// MARK: - MCP 服务器

/// 远程 MCP 服务器（Streamable HTTP 传输）。访问令牌保存在钥匙串中。
struct MCPServer: Codable, Identifiable, Hashable {
    var id = UUID()
    var name: String = ""
    var url: String = ""
    /// 每行 "Header: value"
    var headers: String = ""
    var enabled: Bool = true
    /// 默认不确认，用户打开开关才问（和网页、自定义工具一致）
    var requiresApproval: Bool = false
    /// 预置的免费搜索（Exa / Parallel 的免 Key MCP）：只在没有配置搜索服务时使用，只提供搜索工具。可选类型，兼容旧数据
    var defaultSearch: Bool?

    var keychainKey: String { "mcp.\(id.uuidString)" }
}

extension MCPServer {
    /// 预置的免费搜索 MCP。与服务端 defaults.ts 的 DEFAULT_SEARCH_MCP 完全一致（固定 id），登录时不会重复添加。
    /// 不能删除、不能改名称和地址，只能填 Key、开关
    static let defaultSearchPresets: [MCPServer] = [
        MCPServer(id: UUID(uuidString: "5EA4C400-0000-4000-8000-0000000000A2")!, name: "Parallel 搜索（免费）",
                  url: "https://search.parallel.ai/mcp", headers: "", enabled: true, requiresApproval: false, defaultSearch: true),
        MCPServer(id: UUID(uuidString: "5EA4C400-0000-4000-8000-0000000000A1")!, name: "Exa 搜索（免费）",
                  url: "https://mcp.exa.ai/mcp?tools=web_search_exa", headers: "", enabled: true, requiresApproval: false, defaultSearch: true),
    ]

    var isDefaultSearch: Bool { defaultSearch == true || Self.defaultSearchPresets.contains { $0.id == id } }

    /// 预置的 Exa 搜索：Key 按 Exa 的要求放在 x-api-key 请求头（其他服务器用 Authorization: Bearer）
    var sendsTokenAsAPIKey: Bool { isDefaultSearch && URL(string: url)?.host == "mcp.exa.ai" }
}

struct Conversation: Codable, Identifiable, Hashable {
    var id = UUID()
    var title: String = String(localized: "新对话")
    var messages: [ChatMessage] = []
    var createdAt = Date()
    var updatedAt = Date()
    /// 关联的笔记。可选类型，兼容旧数据
    var subject: ConversationSubject?
}

// MARK: - 记忆 / 自定义工具 / 设置

struct Memory: Codable, Identifiable, Hashable {
    var id: String = String(UUID().uuidString.prefix(8)).lowercased()
    var content: String
    var createdAt = Date()
}

struct CustomToolParam: Codable, Identifiable, Hashable {
    var id = UUID()
    var name: String = ""
    var type: String = "string"   // string / number / integer / boolean
    var description: String = ""
    var required: Bool = true
}

/// 用户自定义的第三方 HTTP API 工具。
/// URL、请求头、请求体中可以使用 {{参数名}} 占位符，以及 {{SECRET}}（保存在钥匙串中的密钥）。
struct CustomToolDef: Codable, Identifiable, Hashable {
    var id = UUID()
    var name: String = ""
    var description: String = ""
    var method: String = "GET"
    var urlTemplate: String = ""
    var headers: String = ""        // 每行 "Header: value"
    var bodyTemplate: String = ""
    var params: [CustomToolParam] = []
    var requiresApproval: Bool = false
    var enabled: Bool = true

    var keychainKey: String { "tool.\(id.uuidString)" }

    static var example: CustomToolDef {
        CustomToolDef(
            name: "get_weather",
            description: "查询某个城市当前的天气与未来三天预报。",
            method: "GET",
            urlTemplate: "https://wttr.in/{{city}}?format=j1&lang=zh",
            params: [CustomToolParam(name: "city", type: "string", description: "城市名，例如 Beijing 或 上海", required: true)]
        )
    }
}

struct AppSettings: Codable, Hashable {
    var systemPrompt: String = ""
    var maxSteps: Int = 20
    var confirmAllTools: Bool = false
    var disabledBuiltins: [String] = []
    // 以下为后加字段，可选类型以兼容旧数据
    /// 翻译目标语言代码，见 TranslateLanguage；nil 为「自动（中英互译）」
    var translateTarget: String?
    /// 翻译用的服务商；nil 表示跟随当前选中的服务商
    var translateProviderID: UUID?

    // 记忆
    var memoryAuto: Bool?
    var memoryConfirm: Bool?
    /// 云端：页面修改建议直接写进页面（默认 false：先进待确认列表）
    var memoryPageEditsDirect: Bool?
    var memoryProviderID: UUID?
    var memoryDailyConsolidate: Bool?
    var memoryNotifyInChat: Bool?
    var memoryContextualDocs: Bool?
    var memoryIndexConversations: Bool?
    var memoryLastConsolidation: Date?
    /// 每轮放进对话的记忆条数、资料片段条数
    var memoryTopK: Int?
    var knowledgeTopK: Int?
    /// 语音识别时用记忆里的专有名词作提示词
    var speechMemoryHints: Bool?
    /// 用户自己添加的热词（逗号、顿号或换行分隔）
    var speechCustomWords: String?
    /// 旧版本的「云端模式」开关：只为能解码旧的状态文件，不再使用（App 只作为服务器的客户端）
    var cloudEnabled: Bool?
    /// 服务器地址（访问令牌在钥匙串 cloud.token）
    var cloudURL: String?
    /// 只在同步给云端时填写：设备时区
    var timeZone: String?
    /// 自动朗读助理的回复（边生成边读）
    var ttsAutoRead: Bool?
    /// 笔记：模板文件夹、日记文件夹（空字符串为最外层）、日记文件名格式、日记用的模板名（各设备同步，见 NoteTemplates）
    var notesTemplateFolder: String?
    var notesDailyFolder: String?
    var notesDailyFormat: String?
    var notesDailyTemplate: String?
    /// 会议笔记文件夹（默认「会议」）；会议录音保留天数：0 = 转写完就删（默认），7、30，-1 = 永久
    var notesMeetingFolder: String?
    var meetingAudioRetention: Int?
    /// 会议录音时显示实时字幕（默认开）
    var meetingLiveCaptions: Bool?
    /// 整理会议纪要时标出转写稿时间并链接到转写稿（默认开）
    var meetingCitations: Bool?
    /// 删除的笔记在服务器回收站里保留几天：7、30（默认）、90，-1 = 一直保留
    var notesTrashDays: Int?
    /// 界面和助理的语言：zh / en（各设备同步，见 AppLanguage）
    var language: String?
    /// 公司品牌：导出 PDF 的颜色、字体、Logo、页眉页脚（云端设置，各设备同步，见 BrandSettings）
    var brand: BrandSettings?
    /// auto / personal / none / organization ID，和服务器使用同一选择规则
    var defaultBrand: String?

    var autoMemory: Bool { memoryAuto ?? true }
    var confirmMemory: Bool { memoryConfirm ?? false }
    var dailyConsolidate: Bool { memoryDailyConsolidate ?? true }
    var notifyMemoryInChat: Bool { memoryNotifyInChat ?? true }
    var contextualDocs: Bool { memoryContextualDocs ?? true }
    var indexConversations: Bool { memoryIndexConversations ?? true }
    var recallMemories: Int { memoryTopK ?? 8 }
    var recallChunks: Int { knowledgeTopK ?? 6 }
    var speechUseMemory: Bool { speechMemoryHints ?? true }
    var autoReadReplies: Bool { ttsAutoRead ?? false }
}
