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

    var supportsVision: Bool { visionInput ?? true }

    /// 是否支持思考强度：设了 effort（含 auto），或者是 Inkling（不指定时按 high 思考）。
    /// 与服务器 llm/effort.ts 的 effortSelectable 一致；支持时输入框旁显示思考强度选择
    var supportsEffort: Bool { !effort.isEmpty || model.localizedCaseInsensitiveContains("inkling") }

    var keychainKey: String { "provider.\(id.uuidString)" }

    static var presets: [Provider] {
        [
            // 默认服务：第一次启动时自动添加这一项。模型 ID 可用「从服务器获取模型列表」核对
            Provider(name: "Inkling 2 Small", format: .openai,
                     baseURL: "https://tg.asteraix.com/v1",
                     model: "inkling-2-small"),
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
    /// 用户消息带的页面上下文（在哪篇笔记旁边发的、选中的文字、结果放哪）。云端由服务器读笔记生成给模型的说明
    var context: MessageContext?
}

/// 随消息带上的上下文（和服务器 src/protocol.ts 的 MessageContext 一致）
struct MessageContext: Codable, Hashable {
    struct NoteRef: Codable, Hashable { var id: String; var path: String }
    var note: NoteRef?
    var selection: String?
    /// answer = 只回答；note = 写进当前笔记；new_note = 存成新笔记
    var output: String?
    /// 一起交给助理的笔记附件 id
    var files: [String]?
    /// home = 在首页（今日手帐）发的，消息已经记进了「随心聊」
    var source: String?
    /// 只在本机模式用：这类页面给助理的规矩（云端由服务器按页面类型加）
    var localRules: String?
    /// 写到哪里（点 ✨ 时的选区或光标）：有它且 output = note 时，回答本身就是要放在那里的内容，用户确认后由客户端写进笔记
    struct Anchor: Codable, Hashable { var selected: Bool; var before: String; var after: String }
    var anchor: Anchor?
    /// 在表格页的助理面板里发的：哪张表、哪个视图、勾选的行（服务器附上表结构和数据，见 server/src/tables/index.ts 的 contextFor）
    struct TableRef: Codable, Hashable { var id: String; var name: String; var view: String?; var rows: [String]? }
    var table: TableRef?

    /// 写到这里时给模型的要求（服务器 src/notes/index.ts 同样的说法）
    var anchorInstruction: String? {
        guard let anchor, output == "note" else { return nil }
        if AppLanguage.current == .en {
            // 英文账号（和服务器 contextForEn 同样的说法）
            let around = String(anchor.before.suffix(800)) + "⟨here⟩" + String(anchor.after.prefix(800))
            return [
                anchor.selected ? "The user selected the text above and wants the result written there (replacing the selection)." : "The user put the cursor somewhere in the note and wants the result written there (inserted at the cursor).",
                "The text around the cursor (⟨here⟩ marks the \(anchor.selected ? "selection" : "cursor")):\n<around>\n\(around)\n</around>",
                "Your answer this time is exactly the content to put there: \(anchor.selected ? "output the whole replaced passage (copy the parts that don't need changing)" : "output only the content to insert"), in Markdown, flowing with the surrounding text; no preamble, explanation or summary, and don't wrap the whole answer in a code block. The user will see a diff and confirm before it's written into the note.",
            ].joined(separator: "\n")
        }
        let around = String(anchor.before.suffix(800)) + "⟨这里⟩" + String(anchor.after.prefix(800))
        return [
            anchor.selected ? "用户选中了上面那段文字，要把结果写在那里（替换选中的文字）。" : "用户把光标放在了笔记里的某个位置，要把结果写在那里（插入到光标处）。",
            "光标前后的原文（⟨这里⟩ 是\(anchor.selected ? "选中的文字" : "光标")的位置）：\n<around>\n\(around)\n</around>",
            "这次的回答就是要放在那里的内容本身：\(anchor.selected ? "输出替换后的整段文字（不需要改的部分照抄）" : "只输出要插入的内容")，用 Markdown，和前后文衔接；不要加开场白、解释或总结，不要用代码块把整个回答包起来。用户会看到改动对比，确认后才写进笔记。",
        ].joined(separator: "\n")
    }

    /// 本机模式：没有服务器读笔记，只给模型一段说明（笔记本身作为附件随消息发送）
    var localInstruction: String? {
        // 界面语言就是账号语言（切换后重新打开 App 生效）
        if AppLanguage.current == .en { return localInstructionEn }
        if source == "home" {
            return "（用户是在首页发的这条消息。首页就是今天的手帐\(note.map { "「\($0.path)」" } ?? "")，这句话已经带上时间记进了它的「随心聊」，不要再用 note_jot 记一遍。是问题或请求就直接回答、去做；只是记下一件事、一个想法时，用一句话确认就好。）"
        }
        guard let note else { return nil }
        var out = "（用户正在看笔记「\(note.path)」，这条消息是在它旁边的助理面板里发的，附件里的同名文件就是这篇笔记现在的内容。说「这篇」「这里」时指的就是它。只在这里回答，不会改动笔记。）"
        if let r = localRules, !r.isEmpty { out += "\n这类页面的规矩：\n\(r)" }
        if let sel = selection?.trimmingCharacters(in: .whitespacesAndNewlines), !sel.isEmpty {
            out += "\n用户选中了下面这段文字，问题多半是针对它的：\n<selection>\n\(sel.prefix(8000))\n</selection>"
        }
        if let a = anchorInstruction { out += "\n" + a }
        return out
    }
}

extension MessageContext {
    /// localInstruction 的英文版
    var localInstructionEn: String? {
        if source == "home" {
            let q = "\""
            let where_ = note.map { " " + q + $0.path + q } ?? ""
            return "(The user sent this message from the home page. The home page is today's journal\(where_); this message has already been recorded with the time in its \"Quick chat\" section, so don't record it again with note_jot. If it's a question or request, answer it or do it directly; if the user is just noting something down or a thought, confirm in one sentence.)"
        }
        guard let note else { return nil }
        var out = "(The user is looking at the note \"\(note.path)\"; this message was sent from the assistant panel next to it, and the attached file with the same name is the note's current content. \"This page\" and \"here\" refer to it. Only answer here; the note won't be changed.)"
        if let r = localRules, !r.isEmpty { out += "\nRules for this kind of page:\n\(r)" }
        if let sel = selection?.trimmingCharacters(in: .whitespacesAndNewlines), !sel.isEmpty {
            out += "\nThe user selected the text below; the question is most likely about it:\n<selection>\n\(sel.prefix(8000))\n</selection>"
        }
        if let a = anchorInstruction { out += "\n" + a }
        return out
    }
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
    case auto, low, medium, high
    var id: String { rawValue }
    var label: String {
        switch self {
        case .auto: String(localized: "自动")
        case .low: String(localized: "快速")
        case .medium: String(localized: "均衡")
        case .high: String(localized: "深度思考")
        }
    }
    var hint: String {
        switch self {
        case .auto: String(localized: "按问题自动选择，简单的少想、复杂的多想")
        case .low: String(localized: "少思考，回答最快")
        case .medium: String(localized: "适度思考")
        case .high: String(localized: "复杂任务，想得更久更周全")
        }
    }
    var symbol: String {
        switch self {
        case .auto: "sparkles"
        case .low: "bolt"
        case .medium: "gauge.with.dots.needle.50percent"
        case .high: "brain"
        }
    }
    /// 随消息发送的值：自动时不带
    var messageValue: String? { self == .auto ? nil : rawValue }
    static func label(for value: String?) -> String? { value.flatMap { EffortChoice(rawValue: $0) }?.label }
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
    var requiresApproval: Bool = true
    /// 预置的免费搜索（Exa / Parallel 的免 Key MCP）：只在没有配置搜索服务时使用，只提供搜索工具。可选类型，兼容旧数据
    var defaultSearch: Bool?

    var keychainKey: String { "mcp.\(id.uuidString)" }
}

extension MCPServer {
    /// 预置的免费搜索 MCP。与服务端 defaults.ts 的 DEFAULT_SEARCH_MCP 完全一致（固定 id），登录时不会重复添加。
    /// 不能删除、不能改名称和地址，只能填 Key、开关
    static let defaultSearchPresets: [MCPServer] = [
        MCPServer(id: UUID(uuidString: "5EA4C400-0000-4000-8000-0000000000A1")!, name: "Exa 搜索（免费）",
                  url: "https://mcp.exa.ai/mcp?tools=web_search_exa", headers: "", enabled: true, requiresApproval: false, defaultSearch: true),
        MCPServer(id: UUID(uuidString: "5EA4C400-0000-4000-8000-0000000000A2")!, name: "Parallel 搜索（免费）",
                  url: "https://search.parallel.ai/mcp", headers: "", enabled: true, requiresApproval: false, defaultSearch: true),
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
    /// 云端模式：开关与服务器地址（访问令牌在钥匙串 cloud.token）
    var cloudEnabled: Bool?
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
    /// 删除的笔记在服务器回收站里保留几天：7、30（默认）、90，-1 = 一直保留
    var notesTrashDays: Int?
    /// 界面和助理的语言：zh / en（各设备同步，见 AppLanguage）
    var language: String?
    /// 公司品牌：导出 PDF 的颜色、字体、Logo、页眉页脚（云端设置，各设备同步，见 BrandSettings）
    var brand: BrandSettings?

    var autoMemory: Bool { memoryAuto ?? true }
    var confirmMemory: Bool { memoryConfirm ?? false }
    var dailyConsolidate: Bool { memoryDailyConsolidate ?? true }
    var notifyMemoryInChat: Bool { memoryNotifyInChat ?? true }
    var contextualDocs: Bool { memoryContextualDocs ?? true }
    var indexConversations: Bool { memoryIndexConversations ?? true }
    var recallMemories: Int { memoryTopK ?? 8 }
    var recallChunks: Int { knowledgeTopK ?? 6 }
    var speechUseMemory: Bool { speechMemoryHints ?? true }
    var cloudMode: Bool { cloudEnabled ?? false }
    var autoReadReplies: Bool { ttsAutoRead ?? false }
    var speechCustomTerms: [String] {
        (speechCustomWords ?? "")
            .components(separatedBy: CharacterSet(charactersIn: ",，、;；\n"))
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }
}
